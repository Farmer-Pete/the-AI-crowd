// The to-do list a manager session keeps for you: what you, in person, must do, in order.
// A todo linked to a session is that session's flag (flagOf), so one ask is one record and the page
// shows its text once, in the list. It's saved to a JSON file after every change, so it survives a restart.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Flag, ListedTodo, Todo } from "./types.ts";

const TEXT_MAX = 160, ORDER_MAX = 999;
// The page shows a done todo, ticked, for this long after it's ticked, long enough to see it and catch a
// mistaken tick, then stops showing it. The record stays: the API lists it, and it can be reopened.
export const DONE_SHOWN_MS = 5 * 60_000;

// A change from POST /api/todos or POST /api/todos/<id>. Only the fields given change.
export type TodoChange = { text?: string; agentId?: string | null; order?: number; done?: boolean };
const FIELDS = new Set(["text", "agentId", "order", "done"]);

// Checks a request body. A new todo needs text; an update needs at least one field.
// Whether agentId names a real session is the server's to check.
export function parseTodo(body: unknown, isNew: boolean): TodoChange | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: `Send a JSON object, such as {"text": "...", "agentId": "...", "order": 1}.` };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).find((k) => !FIELDS.has(k));
  if (unknown) return { error: `Unknown field "${unknown}". A todo takes text, agentId, order, and done.` };
  const out: TodoChange = {};
  if ("text" in b) {
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text || text.length > TEXT_MAX || /[\u0000-\u001f\u007f]/.test(text)) return { error: `text is 1 to ${TEXT_MAX} characters on one line.` };
    out.text = text;
  } else if (isNew) return { error: "A new todo needs text: one line on what you must do." };
  if ("agentId" in b) {
    if (b.agentId !== null && (typeof b.agentId !== "string" || !b.agentId)) return { error: "agentId is a session id from GET /api/agents, or null for none." };
    out.agentId = b.agentId;
  }
  if ("order" in b) {
    const order = b.order;
    if (typeof order !== "number" || !Number.isInteger(order) || order < 0 || order > ORDER_MAX) return { error: `order is a whole number from 1 (first) to ${ORDER_MAX}. 0 means first too.` };
    out.order = order;
  }
  if ("done" in b) {
    if (typeof b.done !== "boolean") return { error: "done is true or false." };
    out.done = b.done;
  }
  if (!isNew && Object.keys(out).length === 0) return { error: "Send at least one of text, agentId, order, and done." };
  return out;
}

const num = (v: unknown) => (typeof v === "number" ? v : 0);

// A saved todo from the file, or undefined if it isn't one.
function revive(x: unknown): Todo | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const t = x as Record<string, unknown>;
  if (typeof t.id !== "string" || typeof t.text !== "string") return undefined;
  return {
    id: t.id, text: t.text, agentId: typeof t.agentId === "string" ? t.agentId : null, done: t.done === true,
    createdAt: num(t.createdAt), updatedAt: num(t.updatedAt), doneAt: typeof t.doneAt === "number" ? t.doneAt : null,
  };
}

export function createTodos(path: string, clock: () => number = Date.now) {
  let todos: Todo[] = [];
  try {
    const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
    todos = (Array.isArray(saved) ? saved : []).flatMap((x) => revive(x) ?? []);
  } catch { /* no file yet, or one that isn't JSON: start empty */ }

  // Writes go one after another, each to a temporary file renamed over the old one, so a crash never
  // leaves half a file. saved() resolves once everything changed so far is on disk.
  let writing = Promise.resolve();
  function save() {
    const text = JSON.stringify(todos, null, 2) + "\n";
    writing = writing.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, text);
      await rename(`${path}.tmp`, path);
    }).catch((e: unknown) => { console.error(`Couldn't save the to-do list to ${path}:`, e); });
  }

  // Open todos in list order, then done ones, the latest first.
  function list(): ListedTodo[] {
    const open = todos.filter((t) => !t.done).map((t, i) => ({ ...t, order: i + 1 }));
    const done = todos.filter((t) => t.done).toSorted((x, y) => (y.doneAt ?? 0) - (x.doneAt ?? 0)).map((t) => ({ ...t, order: null }));
    return [...open, ...done];
  }
  const listed = (id: string) => list().find((t) => t.id === id);

  // Moves a todo to place `order` among the open todos, 0 and 1 both first. Done todos keep their spot in
  // the array, so reopening one puts it back about where it was.
  function moveTo(t: Todo, order: number) {
    todos = todos.filter((x) => x !== t);
    const before = todos.filter((x) => !x.done)[Math.max(order, 1) - 1];
    todos.splice(before ? todos.indexOf(before) : todos.length, 0, t);
  }

  function apply(t: Todo, c: TodoChange) {
    const now = clock();
    if (c.text !== undefined) t.text = c.text;
    if (c.agentId !== undefined) t.agentId = c.agentId;
    if (c.done !== undefined && c.done !== t.done) { t.done = c.done; t.doneAt = c.done ? now : null; }
    if (c.order !== undefined && !t.done) moveTo(t, c.order);
    t.updatedAt = now;
  }

  // A new todo goes last, unless the change gives it an order.
  function add(c: TodoChange): ListedTodo | undefined {
    const now = clock();
    const t: Todo = { id: randomUUID(), text: c.text ?? "", agentId: null, done: false, createdAt: now, updatedAt: now, doneAt: null };
    todos.push(t);
    apply(t, c);
    save();
    return listed(t.id);
  }

  function update(id: string, c: TodoChange): ListedTodo | undefined {
    const t = todos.find((x) => x.id === id);
    if (!t) return undefined;
    apply(t, c);
    save();
    return listed(id);
  }

  function remove(id: string): ListedTodo | undefined {
    const gone = listed(id);
    if (!gone) return undefined;
    todos = todos.filter((x) => x.id !== id);
    save();
    return gone;
  }

  // A session's flag: the first open todo linked to it.
  function flagOf(agentId: string): Flag | undefined {
    const t = list().find((x) => x.order !== null && x.agentId === agentId);
    return t?.order ? { todo: t.id, rank: t.order, reason: t.text } : undefined;
  }

  return { list, get: listed, add, update, remove, flagOf, saved: () => writing };
}
