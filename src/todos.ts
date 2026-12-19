// The to-do list a manager session keeps for you: what you, in person, must do, in order.
// A todo linked to a session is that session's flag (flagOf), so one ask is one record and the page
// shows its text once, in the list. It's saved to a JSON file after every change, so it survives a restart.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Flag, ListedTodo, Todo, TodoKind } from "./types.ts";

const TEXT_MAX = 160, ORDER_MAX = 999, DETAIL_MAX = 16 * 1024, WHO_MAX = 100;
// The page's Done group holds the todos ticked in the last day, closed unless you open it. Older ones leave
// the page. The record stays: the API lists it, and it can be reopened.
export const DONE_SHOWN_MS = 24 * 60 * 60_000;
// A todo's text is the action: a verb of up to three words, a colon, then what to act on.
// "Answer: JSON or table?", "Set: SEG-657 story points", "Allow or deny: Bash gh pr merge 737".
const ACTION = /^\p{Lu}[\p{L}'-]*(?: [\p{L}'-]+){0,2}: \S/u;
const KINDS = new Set(["ask", "dialog", "external"]);
const ONE_LINE = (s: string, max: number) => s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);

// A change from POST /api/todos or POST /api/todos/<id>. Only the fields given change.
// waitingOn.since is filled in with the time of the change when it's left out.
export type TodoChange = {
  text?: string; agentId?: string | null; order?: number; done?: boolean;
  kind?: TodoKind; detail?: string | null; waitingOn?: { who: string; since?: number } | null;
};
const FIELDS = new Set(["text", "agentId", "order", "done", "kind", "detail", "waitingOn"]);

// The mistakes that left a todo useless: no session to jump to, no action you could see at a glance, and
// a wait on someone with no one named. A new todo must have each, and so must a saved one (see revive).
const NEEDS_AGENT = `A new todo needs agentId, so a click on it jumps to the session it's about: a session's id, its name, ` +
  `or the first 4 or more characters of its id (see GET /api/agents). For an action no session can take, such as a Jira field, send "agentId": null.`;
const NEEDS_ACTION = `text is the action, "Verb: object", such as "Answer: JSON or table?" or "Set: SEG-657 story points": ` +
  `a verb of up to 3 words, a colon, then what to act on. One line, ${TEXT_MAX} characters at most.`;
const NEEDS_WHO = `An external todo needs waitingOn: {"who": "..."}, the person or team you wait on. since is when the wait began, in epoch ms, and defaults to now.`;

// Checks a request body against the todo it changes (none for a new one). Whether agentId names a real
// session is the server's to check.
export function parseTodo(body: unknown, old?: Todo): TodoChange | { error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: `Send a JSON object, such as {"text": "Answer: JSON or table?", "agentId": "...", "order": 1}.` };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).find((k) => !FIELDS.has(k));
  if (unknown) return { error: `Unknown field "${unknown}". A todo takes ${[...FIELDS].join(", ")}.` };
  const out: TodoChange = {};
  if ("text" in b) {
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!ONE_LINE(text, TEXT_MAX) || !ACTION.test(text)) return { error: NEEDS_ACTION };
    out.text = text;
  } else if (!old) return { error: NEEDS_ACTION };
  if ("agentId" in b) {
    if (b.agentId !== null && (typeof b.agentId !== "string" || !b.agentId)) return { error: NEEDS_AGENT };
    out.agentId = b.agentId;
  } else if (!old) return { error: NEEDS_AGENT };
  if ("order" in b) {
    const order = b.order;
    if (typeof order !== "number" || !Number.isInteger(order) || order < 0 || order > ORDER_MAX) return { error: `order is a whole number from 1 (first) to ${ORDER_MAX}. 0 means first too.` };
    out.order = order;
  }
  if ("done" in b) {
    if (typeof b.done !== "boolean") return { error: "done is true or false." };
    out.done = b.done;
  }
  if ("kind" in b) {
    if (typeof b.kind !== "string" || !KINDS.has(b.kind)) return { error: "kind is ask (the default), dialog, or external." };
    out.kind = b.kind as TodoKind;
  }
  if ("detail" in b) {
    if (b.detail !== null && (typeof b.detail !== "string" || b.detail.length > DETAIL_MAX)) return { error: `detail is markdown, up to ${DETAIL_MAX / 1024} KB, or null for none.` };
    out.detail = typeof b.detail === "string" && b.detail.trim() ? b.detail : null;
  }
  if ("waitingOn" in b) {
    const w = b.waitingOn as Record<string, unknown> | null;
    if (w !== null) {
      const who = typeof w === "object" && typeof w.who === "string" ? w.who.trim() : "";
      if (!ONE_LINE(who, WHO_MAX)) return { error: NEEDS_WHO };
      if (w.since !== undefined && (typeof w.since !== "number" || !Number.isFinite(w.since))) return { error: NEEDS_WHO };
      out.waitingOn = { who, ...(typeof w.since === "number" && { since: w.since }) };
    } else out.waitingOn = null;
  }
  const external = (out.kind ?? old?.kind) === "external";
  const waitingOn = out.waitingOn === undefined ? old?.waitingOn : out.waitingOn;
  if (external && !waitingOn) return { error: NEEDS_WHO };
  if (old && Object.keys(out).length === 0) return { error: `Send at least one of ${[...FIELDS].join(", ")}.` };
  return out;
}

// Where the next-todo key goes. here is the session you're in when you press it, or null when you're in
// none (another app, or a terminal that isn't a session). In a session with an open todo, it's the todo
// after that one. Anywhere else, it's back to the active todo. An active todo you can't be in, one with no
// session or whose session ended (reachable says), is passed on from wherever you are: pressing the key
// doesn't move you, so from its neighbour's session you'd get it again. The list goes round to the first
// after the last, so a todo you skip stays open and comes back. A wait on someone else (external) isn't
// yours to act on, so the key passes it by. With no active todo, it starts at the first.
export function nextTodo(list: ListedTodo[], here: string | null = null, reachable: (agent: string) => boolean = () => false):
  { todo: ListedTodo; place: number; of: number } | undefined {
  const mine = list.filter((t) => t.order !== null && t.kind !== "external");
  const active = mine.findIndex((t) => t.activeAt !== null);
  const on = mine[active];
  const passOn = on !== undefined && !(on.agentId && reachable(on.agentId));
  // A session with several todos counts as the active one's, when it has it.
  const at = passOn ? active : here === null ? -1 : on?.agentId === here ? active : mine.findIndex((t) => t.agentId === here);
  const place = at >= 0 ? (at + 1) % mine.length : Math.max(active, 0);
  const todo = mine[place];
  return todo && { todo, place: place + 1, of: mine.length };
}

// A saved todo from the file, or undefined if it doesn't meet the rules a new todo must meet. There is no
// older format: the server drops such a todo when it starts, and the manager that keeps it adds it again.
function revive(x: unknown): Todo | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const t = x as Record<string, unknown>;
  if (typeof t.id !== "string" || typeof t.done !== "boolean" || typeof t.createdAt !== "number" || typeof t.updatedAt !== "number") return undefined;
  if (t.activeAt !== null && typeof t.activeAt !== "number") return undefined;
  const f = parseTodo({ text: t.text, agentId: t.agentId, kind: t.kind, detail: t.detail, waitingOn: t.waitingOn });
  if ("error" in f || f.text === undefined || f.agentId === undefined || f.kind === undefined) return undefined;
  return {
    id: t.id, text: f.text, agentId: f.agentId, kind: f.kind, detail: f.detail ?? null,
    waitingOn: f.waitingOn ? { who: f.waitingOn.who, since: f.waitingOn.since ?? t.createdAt } : null,
    done: t.done, createdAt: t.createdAt, updatedAt: t.updatedAt, doneAt: typeof t.doneAt === "number" ? t.doneAt : null,
    activeAt: t.activeAt,
  };
}

export function createTodos(path: string, clock: () => number = Date.now) {
  let saved: unknown[] = [];
  try {
    const file: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(file)) saved = file;
  } catch { /* no file yet, or one that isn't JSON: start empty */ }
  let todos = saved.flatMap((x) => revive(x) ?? []);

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

  // A todo that fails the rules leaves the list, and the file with the next change. The server's log
  // keeps each in full, for its manager to add again. Loading never writes: a second server that won't
  // get the port loads the list too.
  const dropped = saved.filter((x) => !revive(x));
  if (dropped.length) console.error(`Dropped ${dropped.length} saved todos that don't meet the rules for a new one:\n${dropped.map((x) => JSON.stringify(x)).join("\n")}`);

  // The open todos in list order: yours first, then the waits on other people (external), so a todo's #n
  // reads top to bottom on the page, where the waits have their own group.
  function openInOrder(): Todo[] {
    const open = todos.filter((t) => !t.done);
    return [...open.filter((t) => t.kind !== "external"), ...open.filter((t) => t.kind === "external")];
  }

  // Open todos in list order, then done ones, the latest first.
  function list(): ListedTodo[] {
    const open = openInOrder().map((t, i) => ({ ...t, order: i + 1 }));
    const done = todos.filter((t) => t.done).toSorted((x, y) => (y.doneAt ?? 0) - (x.doneAt ?? 0)).map((t) => ({ ...t, order: null }));
    return [...open, ...done];
  }
  const listed = (id: string) => list().find((t) => t.id === id);

  // Moves a todo to place `order` among the open todos, 0 and 1 both first. A wait still lists after your own
  // todos. Done todos keep their spot in the array, so reopening one puts it back about where it was.
  function moveTo(t: Todo, order: number) {
    todos = todos.filter((x) => x !== t);
    const before = openInOrder()[Math.max(order, 1) - 1];
    todos.splice(before ? todos.indexOf(before) : todos.length, 0, t);
  }

  function apply(t: Todo, c: TodoChange) {
    const now = clock();
    if (c.text !== undefined) t.text = c.text;
    if (c.agentId !== undefined) t.agentId = c.agentId;
    if (c.kind !== undefined) t.kind = c.kind;
    if (c.detail !== undefined) t.detail = c.detail;
    if (c.waitingOn !== undefined) t.waitingOn = c.waitingOn && { who: c.waitingOn.who, since: c.waitingOn.since ?? now };
    if (c.done !== undefined && c.done !== t.done) { t.done = c.done; t.doneAt = c.done ? now : null; t.activeAt = null; }
    if (c.order !== undefined && !t.done) moveTo(t, c.order);
    t.updatedAt = now;
  }

  // A new todo goes last, unless the change gives it an order.
  function add(c: TodoChange): ListedTodo | undefined {
    const now = clock();
    const t: Todo = { id: randomUUID(), text: c.text ?? "", agentId: null, kind: "ask", detail: null, waitingOn: null, done: false, createdAt: now, updatedAt: now, doneAt: null, activeAt: null };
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

  // Makes one open todo the one you're on, and no other.
  function activate(id: string): ListedTodo | undefined {
    const t = todos.find((x) => x.id === id && !x.done);
    if (!t) return undefined;
    const now = clock();
    for (const x of todos) x.activeAt = x === t ? now : null;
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

  return { list, get: listed, add, update, activate, remove, flagOf, saved: () => writing };
}
