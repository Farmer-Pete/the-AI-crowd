import { test } from "node:test";
import assert from "node:assert/strict";
import type { CrowdEvent } from "./events.ts";
import { feedItems } from "./feed.ts";

let seq = 0;
const turn = (agent: string, min: number, text: string): CrowdEvent => ({ seq: ++seq, at: min * 60_000, type: "human-turn", agent, uuid: `u${seq}`, text });
const names = (id: string) => ({ a: "Backports", b: "code-c8", m: "Manager" })[id] ?? null;

test("prompts in one session fold while each comes within the window of the one before", () => {
  const items = feedItems([
    turn("a", 0, "merge 7 PRs"), turn("b", 1, "yes, ship 753 now"), turn("a", 9, "and tag them"), turn("a", 25, "start the next line"),
  ], names, 10 * 60_000, () => false);
  assert.deepEqual(items.map((i) => i.summary), [
    `Human prompt in code-c8: "yes, ship 753 now"`,
    `2 human prompts in Backports over 9 min, first "merge 7 PRs", last "and tag them"`,
    `Human prompt in Backports: "start the next line"`,
  ], "in the order of each item's last prompt; 16 minutes apart starts a new item");
  assert.deepEqual(items[1]?.turns?.uuids, ["u1", "u3"]);
  assert.equal(items[1]?.seq, 3, "an item's seq is its last prompt's, so a cursor past it has read it all");
});

test("a 140-prompt review is one item, and a manager's own prompts stay out", () => {
  const review = Array.from({ length: 140 }, (_, i) => turn("a", i * 2, `look at ${i}`));
  const items = feedItems([...review, turn("m", 1, "status?")], names, 10 * 60_000, (id) => id === "m");
  assert.deepEqual(items.map((i) => [i.type, i.turns?.count]), [["turns", 140]]);
});

test("other events get one line each, and ones the reader needs no word on are left out", () => {
  const at = 0;
  const items = feedItems([
    { seq: 1, at, type: "dialog.open", agent: "a", kind: "permission", ask: "Bash gh pr merge 737" },
    { seq: 2, at, type: "queue", agent: "a", depth: 1, state: "permission", blocked: true },
    { seq: 3, at, type: "queue", agent: "b", depth: 2, state: "working", blocked: false },
    { seq: 4, at: 95_000, type: "dialog.close", agent: "a", kind: "permission", ms: 95_000, to: "working", answeredBy: "focused" },
    { seq: 5, at, type: "push", reason: "dialog", agent: "a", todo: "t1", to: "Manager", ok: false, error: "No running session matches pushTo \"Manager\"." },
    { seq: 6, at, type: "server", op: "start", pid: 1 },
    { seq: 7, at, type: "session.scope", agent: "b", scope: "team-work", reason: "your first prompt names SEG-639" },
    { seq: 8, at, type: "session.scope", agent: "a", scope: "other", reason: "its folder isn't in a team repo" },
    { seq: 9, at, type: "push", reason: "clear", agent: null, todo: "t2", to: "Manager", ok: true, error: null },
    { seq: 10, at, type: "push", reason: "tick", agent: "a", todo: "t3", to: "Manager", ok: true, error: null },
    { seq: 11, at, type: "push", reason: "turn", agent: "a", todo: null, to: "Manager", ok: true, error: null },
  ], names, 600_000, () => false);
  assert.deepEqual(items.map((i) => i.summary), [
    "Backports asks to run: Bash gh pr merge 737",
    "A message waits behind Backports's permission (1 queued)",
    "Backports stopped asking after 2 min (answered: focused)",
    `Told Manager about a new dialog todo in Backports, but couldn't: No running session matches pushTo "Manager".`,
    "code-c8 is team work: your first prompt names SEG-639",
    "Told Manager your to-do list is clear",
    "Told Manager your prompt in Backports ticked a todo",
    "Told Manager about a human prompt in Backports",
  ]);
});
