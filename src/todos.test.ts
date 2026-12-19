import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTodos, nextTodo, parseTodo } from "./todos.ts";
import type { Todo } from "./types.ts";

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
  const a = todos.add({ text: "Answer: A", agentId: "s1" });
  todos.add({ text: "Set: B", agentId: null, kind: "external", waitingOn: { who: "Legal" }, detail: "**why**" });
  todos.remove(a?.id ?? "");
  todos.add({ text: "Set: C", agentId: "s2", order: 1 });
  await todos.saved();
  const back = open().list();
  assert.deepEqual(texts(back), ["1 Set: C", "2 Set: B"]);
  assert.deepEqual(back[1] && [back[1].kind, back[1].waitingOn, back[1].detail], ["external", { who: "Legal", since: 1000 }, "**why**"], "every field comes back");
  assert.ok(!(await readFile(path, "utf8")).includes("Answer: A"));
  await writeFile(path, "not json");
  assert.deepEqual(open().list(), [], "a broken file starts an empty list");
  await cleanup(todos);
});

// The error parseTodo gives, or "" when it accepts the body. old: the todo a change is for; none for a new one.
function error(body: unknown, old?: Todo): string {
  const r = parseTodo(body, old);
  return "error" in r ? r.error : "";
}
const OLD: Todo = { id: "t", text: "approve the deploy", agentId: null, kind: "ask", detail: null, waitingOn: null, done: false, createdAt: 0, updatedAt: 0, doneAt: null, activeAt: null };

test("a change is checked before it reaches the list", () => {
  assert.deepEqual(parseTodo({ text: "  Approve: it  ", agentId: "s1", order: 2, done: false }), { text: "Approve: it", agentId: "s1", order: 2, done: false });
  assert.deepEqual(parseTodo({ agentId: null }, OLD), { agentId: null }, "null unlinks");
  assert.match(error({}, OLD), /at least one/);
  assert.match(error({ text: `Do: ${"x".repeat(160)}`, agentId: null }), /One line/);
  assert.match(error({ text: "Do: a\nb", agentId: null }), /One line/);
  const ok = { text: "Do: x", agentId: null };
  assert.match(error({ ...ok, order: -1 }), /order is a whole number/);
  assert.match(error({ ...ok, order: 1.5 }), /order is a whole number/);
  assert.match(error({ ...ok, agentId: 5 }), /needs agentId/);
  assert.match(error({ ...ok, done: "yes" }), /done is true or false/);
  assert.match(error({ ...ok, rank: 1 }), /Unknown field "rank"/);
  assert.match(error({ ...ok, kind: "chore" }), /kind is ask/);
  assert.match(error({ ...ok, detail: "x".repeat(16 * 1024 + 1) }), /up to 16 KB/);
  assert.match(error([]), /JSON object/);
});

test("a new todo must name its session or say it has none, and its text is the action", () => {
  assert.match(error({ text: "Set: SEG-657 story points" }), /needs agentId.*"agentId": null/s, "the error names the fix");
  assert.equal(error({ text: "Set: SEG-657 story points", agentId: null }), "", "null is a choice you state");
  for (const text of ["Answer: JSON or table?", "Allow or deny: Bash gh pr merge 737", "Hear back: legal on the wording", "Review: PR #737"]) {
    assert.equal(error({ text, agentId: "s1" }), "", text);
  }
  for (const text of ["Approve the deploy", "approve: the deploy", "Look at this now please: it", "Answer:", "Answer:  "]) {
    assert.match(error({ text, agentId: "s1" }), /"Verb: object"/, text);
  }
  assert.equal(error({ order: 2 }, OLD), "", "an older todo keeps its text until a change to it");
  assert.match(error({ text: "approve it" }, OLD), /"Verb: object"/, "a new text must be an action");
});

test("an external todo names who you wait on", () => {
  const base = { text: "Hear back: legal", agentId: null, kind: "external" };
  assert.match(error(base), /needs waitingOn/);
  assert.match(error({ ...base, waitingOn: { who: " " } }), /needs waitingOn/);
  assert.match(error({ ...base, waitingOn: { who: "Legal", since: "today" } }), /needs waitingOn/);
  assert.deepEqual(parseTodo({ ...base, waitingOn: { who: " Legal ", since: 5 } }), { ...base, waitingOn: { who: "Legal", since: 5 } });
  assert.match(error({ kind: "external" }, OLD), /needs waitingOn/, "turning a todo external needs a who");
  assert.match(error({ waitingOn: null }, { ...OLD, kind: "external", waitingOn: { who: "Legal", since: 0 } }), /needs waitingOn/, "an external todo can't drop its who");
});

test("waitingOn.since defaults to the time of the change", async () => {
  const { open, cleanup } = await setup();
  const todos = open();
  const t = todos.add({ text: "Hear back: legal", agentId: null, kind: "external", waitingOn: { who: "Legal" } });
  assert.deepEqual([t?.kind, t?.waitingOn], ["external", { who: "Legal", since: 1000 }]);
  await cleanup(todos);
});

test("a saved todo that fails the rules for a new one leaves the list when it loads, and the file with the next change", async () => {
  const { path, open, cleanup } = await setup();
  const good = { id: "good", text: "Set: SEG-657 story points", agentId: "s1", kind: "ask", detail: null, waitingOn: null, done: false, createdAt: 1, updatedAt: 1, doneAt: null, activeAt: null };
  const fails = [
    { ...good, id: "no-kind", kind: undefined },
    { ...good, id: "no-agent", agentId: undefined },
    { ...good, id: "not-an-action", text: "approve the deploy" },
    { ...good, id: "wait-on-no-one", kind: "external" },
    { ...good, id: "no-active-at", activeAt: undefined },
  ];
  await writeFile(path, JSON.stringify([good, ...fails]));
  const todos = open();
  assert.deepEqual(todos.list().map((x) => x.id), ["good"]);
  const ids = async () => JSON.parse(await readFile(path, "utf8")).map((x: Todo) => x.id);
  await todos.saved();
  assert.equal((await ids()).length, fails.length + 1, "loading never writes");
  const added = todos.add({ text: "Answer: B", agentId: "s2" });
  await todos.saved();
  assert.deepEqual(await ids(), ["good", added?.id], "the next change rewrites the file without them");
  await cleanup(todos);
});

test("one todo is active at a time, a tick ends it, and the next-todo key goes round the open todos that are yours", async () => {
  const { open, cleanup, tick } = await setup();
  const todos = open();
  const a = todos.add({ text: "Answer: A", agentId: null });
  const w = todos.add({ text: "Hear back: W", agentId: null, kind: "external", waitingOn: { who: "Legal" } });
  const b = todos.add({ text: "Set: B", agentId: null });
  const press = () => {
    const n = nextTodo(todos.list());
    if (n) todos.activate(n.todo.id);
    tick();
    return n && `${n.place}/${n.of} ${n.todo.text}`;
  };
  assert.deepEqual([press(), press(), press()], ["1/2 Answer: A", "2/2 Set: B", "1/2 Answer: A"], "a todo you skip stays open and comes back; the wait on Legal is passed by");
  assert.deepEqual(todos.list().filter((t) => t.activeAt !== null).map((t) => t.text), ["Answer: A"], "one at a time");
  todos.update(a?.id ?? "", { done: true });
  assert.equal(todos.get(a?.id ?? "")?.activeAt, null, "a ticked todo isn't active");
  assert.equal(todos.activate(a?.id ?? ""), undefined, "nor can it become so");
  assert.equal(press(), "1/1 Set: B", "with none active, the key starts at the top");
  assert.ok(todos.activate(w?.id ?? "")?.activeAt, "a click can still start you on a wait");
  assert.equal(press(), "1/1 Set: B");
  todos.update(b?.id ?? "", { done: true });
  assert.equal(nextTodo(todos.list()), undefined, "only a wait on someone else is left: nothing for the key");
  await cleanup(todos);
});

// Every session is live but sd's, which ended.
const live = (agent: string) => agent !== "sd";
test("the next-todo key goes on from the todo of the session you're in, and from anywhere else back to the active one", async () => {
  const { open, cleanup, tick } = await setup();
  const todos = open();
  const a = todos.add({ text: "Answer: A", agentId: "sa" });
  todos.add({ text: "Answer: B", agentId: "sb" });
  todos.add({ text: "Set: C", agentId: null });
  const d = todos.add({ text: "Answer: D", agentId: "sd" });
  const next = (here: string | null) => nextTodo(todos.list(), here, live)?.todo.text;
  const start = (id = "") => { todos.activate(id); tick(); };

  assert.equal(next(null), "Answer: A", "nothing active: the first");
  start(a?.id);
  assert.equal(next("sa"), "Answer: B", "in the active todo's session: the next");
  assert.equal(next(null), "Answer: A", "anywhere else: back to the active one");
  assert.equal(next("elsewhere"), "Answer: A", "a session with no todo counts as anywhere else");
  assert.equal(next("sb"), "Set: C", "in another todo's session: the one after it");
  start(todos.list().find((t) => t.text === "Set: C")?.id);
  assert.equal(next(null), "Answer: D", "a todo with no session can't be resumed, so the key moves on");
  assert.equal(next("sb"), "Answer: D", "from anywhere: the key didn't move you, so B's session would give C again");
  start(d?.id);
  assert.equal(next(null), "Answer: A", "nor can one whose session ended; after the last comes the first");
  await cleanup(todos);
});

test("a wait on someone else lists after your own todos, so #n reads top to bottom on the page", async () => {
  const { open, cleanup } = await setup();
  const todos = open();
  const legal = todos.add({ text: "Hear back: legal", agentId: null, kind: "external", waitingOn: { who: "Legal" } });
  todos.add({ text: "Set: points", agentId: null });
  todos.add({ text: "Answer: A", agentId: null, order: 1 });
  assert.deepEqual(texts(todos.list()), ["1 Answer: A", "2 Set: points", "3 Hear back: legal"]);
  todos.update(legal?.id ?? "", { order: 1 });
  assert.deepEqual(texts(todos.list()), ["1 Answer: A", "2 Set: points", "3 Hear back: legal"], "even when moved to the top");
  todos.update(legal?.id ?? "", { kind: "ask" });
  assert.deepEqual(texts(todos.list()), ["1 Hear back: legal", "2 Answer: A", "3 Set: points"], "an ask again, it takes the place it was given");
  await cleanup(todos);
});
