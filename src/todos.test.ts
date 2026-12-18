import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTodos, parseTodo } from "./todos.ts";

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-todos-"));
  let now = 1000;
  const path = join(dir, "todos.json");
  const open = () => createTodos(path, () => now);
  // Waits for the list's last save before removing its folder.
  const cleanup = async (todos: { saved: () => Promise<void> }) => { await todos.saved(); await rm(dir, { recursive: true }); };
  return { path, open, cleanup, tick: () => (now += 1000) };
}
const texts = (list: { text: string; order: number | null }[]) => list.map((t) => `${t.order ?? "✓"} ${t.text}`);

test("todos go last unless given a place, and move when given a new one", async () => {
  const { open, cleanup } = await setup();
  const todos = open();
  const a = todos.add({ text: "A" });
  todos.add({ text: "B" });
  todos.add({ text: "C", order: 1 });
  assert.deepEqual(texts(todos.list()), ["1 C", "2 A", "3 B"]);
  todos.update(a?.id ?? "", { order: 3 });
  assert.deepEqual(texts(todos.list()), ["1 C", "2 B", "3 A"]);
  todos.update(a?.id ?? "", { order: 99 });
  assert.deepEqual(texts(todos.list()), ["1 C", "2 B", "3 A"], "past the end means last");
  todos.update(a?.id ?? "", { order: 0 });
  assert.deepEqual(texts(todos.list()), ["1 A", "2 C", "3 B"], "0 means first, as 1 does");
  await cleanup(todos);
});

test("a done todo leaves the order, lists after the open ones, and comes back about where it was", async () => {
  const { open, cleanup, tick } = await setup();
  const todos = open();
  const [a, b] = [todos.add({ text: "A" }), todos.add({ text: "B" }), todos.add({ text: "C" })];
  tick();
  const done = todos.update(b?.id ?? "", { done: true });
  assert.deepEqual([done?.done, done?.doneAt, done?.order], [true, 2000, null]);
  tick();
  todos.update(a?.id ?? "", { done: true });
  assert.deepEqual(texts(todos.list()), ["1 C", "✓ A", "✓ B"], "the latest done first");
  todos.update(b?.id ?? "", { done: false });
  assert.deepEqual(texts(todos.list()), ["1 B", "2 C", "✓ A"]);
  await cleanup(todos);
});

test("a session's flag is its first open todo, at that todo's place", async () => {
  const { open, cleanup } = await setup();
  const todos = open();
  todos.add({ text: "Unlinked" });
  const first = todos.add({ text: "Approve the deploy", agentId: "s1" });
  todos.add({ text: "Then merge it", agentId: "s1" });
  assert.deepEqual(todos.flagOf("s1"), { todo: first?.id, rank: 2, reason: "Approve the deploy" });
  todos.update(first?.id ?? "", { done: true });
  assert.equal(todos.flagOf("s1")?.reason, "Then merge it");
  todos.update(first?.id ?? "", { agentId: null, done: false });
  assert.equal(todos.flagOf("s1")?.rank, 3, "unlinking hands the flag to the next one");
  assert.equal(todos.flagOf("s2"), undefined);
  await cleanup(todos);
});

test("the list is saved after every change and read back on the next start", async () => {
  const { path, open, cleanup } = await setup();
  const todos = open();
  const a = todos.add({ text: "A", agentId: "s1" });
  todos.add({ text: "B" });
  todos.remove(a?.id ?? "");
  todos.add({ text: "C", order: 1 });
  await todos.saved();
  assert.deepEqual(texts(open().list()), ["1 C", "2 B"]);
  assert.ok(!(await readFile(path, "utf8")).includes(`"A"`));
  await writeFile(path, "not json");
  assert.deepEqual(open().list(), [], "a broken file starts an empty list");
  await cleanup(todos);
});

// The error parseTodo gives, or "" when it accepts the body.
function error(body: unknown, isNew = true): string {
  const r = parseTodo(body, isNew);
  return "error" in r ? r.error : "";
}

test("a change is checked before it reaches the list", () => {
  assert.deepEqual(parseTodo({ text: "  Approve it  ", agentId: "s1", order: 2, done: false }, true), { text: "Approve it", agentId: "s1", order: 2, done: false });
  assert.deepEqual(parseTodo({ agentId: null }, false), { agentId: null }, "null unlinks");
  assert.match(error({}), /needs text/);
  assert.match(error({}, false), /at least one/);
  assert.match(error({ text: "x".repeat(161) }), /one line/);
  assert.match(error({ text: "a\nb" }), /one line/);
  assert.match(error({ text: "x", order: -1 }), /order is a whole number/);
  assert.match(error({ text: "x", order: 1.5 }), /order is a whole number/);
  assert.match(error({ text: "x", agentId: 5 }), /agentId/);
  assert.match(error({ text: "x", done: "yes" }), /done is true or false/);
  assert.match(error({ text: "x", rank: 1 }), /Unknown field "rank"/);
  assert.match(error([]), /JSON object/);
});
