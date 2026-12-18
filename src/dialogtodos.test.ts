import { test } from "node:test";
import assert from "node:assert/strict";
import { dialogTodo, dueDialogs } from "./dialogtodos.ts";
import type { Dialog } from "./observe.ts";
import type { ListedTodo, ViewAgent } from "./types.ts";

const agent = (id: string, over: Partial<ViewAgent> = {}) => ({ id, title: id, state: "question", ...over }) as ViewAgent;
const ask = (at: number, over: Partial<Dialog> = {}): Dialog => ({ kind: "question", at, ask: "JSON or table?", clicked: false, ...over });
const linked = (agentId: string, order: number | null = 1) => ({ agentId, order }) as ListedTodo;
const GRACE = 20_000;
// e had a todo for its ask at 0 already.
const made = (id: string, at: number) => id === "e" && at === 0;

test("an ask becomes due after the grace period, once, and not for a manager or a session that has a todo", () => {
  const dialogs = new Map([["a", ask(0)], ["b", ask(15_000)], ["mgr", ask(0)], ["c", ask(0)], ["d", ask(0)], ["e", ask(0)]]);
  const view = [agent("a"), agent("b"), agent("mgr", { manager: true }), agent("c"), agent("d"), agent("e")];
  const todos = [linked("c"), linked("d", null)];
  assert.deepEqual(dueDialogs(GRACE, GRACE, dialogs, view, todos, made).map((d) => d.agent.id), ["a", "d"],
    "b asks for 5 s only, c has an open todo, a done one doesn't count for d, and e had its todo for this ask already");
});

test("the todo's text is the action and its detail the whole ask", () => {
  assert.deepEqual(dialogTodo({ id: "s", title: "Backports" }, ask(0, { ask: "Store it as\n JSON or table?" })),
    { text: "Answer: Store it as JSON or table?", agentId: "s", kind: "dialog", detail: "Backports asks:\n\nStore it as\n JSON or table?" });
  assert.equal(dialogTodo({ id: "s", title: "t" }, ask(0, { kind: "permission", ask: "Bash gh pr merge 737" })).text, "Allow or deny: Bash gh pr merge 737");
  assert.equal(dialogTodo({ id: "s", title: "t" }, ask(0, { ask: "x".repeat(300) })).text.length, 160);
  assert.equal(dialogTodo({ id: "s", title: "t" }, ask(0, { ask: "Ring\u0007 the \u001b[1mbell?" })).text, "Answer: Ring the [1mbell?", "no control characters, which the list's rules refuse");
});
