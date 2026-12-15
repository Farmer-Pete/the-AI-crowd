import { test } from "node:test";
import assert from "node:assert/strict";
import { createDepartures, createSpawns, createWaiters, findTopic, parseFlag, parseStates, rosterEntry, topicPattern, type RosterAgent } from "./api.ts";
import type { State, ViewAgent } from "./types.ts";

const agent = (over: Partial<ViewAgent> = {}): ViewAgent => ({
  id: "s1", source: "live", title: "Retry backoff", project: "api", cwd: "~/api", state: "working",
  since: 0, detail: "", helpers: [], tier: "quiet", activity: "working", label: "Working", detailLabel: "Now", ...over,
});

test("a roster entry adds how to reach the session, its usage, and the other tabs in its workspace", () => {
  const surfaces = [
    { id: "SF", ref: "surface:7", type: "terminal", title: "claude", url: null },
    { id: "BR", ref: "surface:8", type: "browser", title: "PR #212", url: "https://github.com/dragos/api/pull/212" },
  ];
  const target = {
    window: "W", workspace: "WS", surface: "SF", tty: "ttys009", workspaceTitle: "", description: "", surfaceTitle: "",
    workspaceRef: "workspace:3", surfaceRef: "surface:7", surfaces,
  };
  const usage = { contextTokens: 250_000, contextWindow: 1_000_000, contextPercent: 25, costTodayUsd: 3.21 };
  const plumbing = { name: "api-1", pid: 4242, tty: "ttys009", socket: "/tmp/cc-socks/4242.sock", model: "claude-opus-5-5", branch: "main", usage };
  const e = rosterEntry(agent(), { pane: {}, target, plumbing, cwd: "/Users/p/api" });
  assert.equal(e.cwd, "/Users/p/api", "the absolute path, not ~/api");
  assert.deepEqual([e.name, e.pid, e.tty, e.socket, e.model, e.branch], ["api-1", 4242, "ttys009", "/tmp/cc-socks/4242.sock", "claude-opus-5-5", "main"]);
  assert.deepEqual([e.contextTokens, e.contextWindow, e.contextPercent, e.costTodayUsd], [250_000, 1_000_000, 25, 3.21]);
  assert.deepEqual(e.cmux, { window: "W", workspace: "WS", workspaceRef: "workspace:3", surface: "SF", surfaceRef: "surface:7", surfaces: [surfaces[1]] });
});

test("a roster entry falls back to the hook's cmux ids, and to nulls for a demo agent", () => {
  const hooked = rosterEntry(agent(), { pane: { surface: "SF", workspace: "WS" }, plumbing: {}, cwd: "/w" });
  assert.deepEqual(hooked.cmux, { window: null, workspace: "WS", workspaceRef: null, surface: "SF", surfaceRef: null, surfaces: [] });
  const demo = rosterEntry(agent({ source: "demo" }), undefined);
  assert.deepEqual([demo.cwd, demo.pid, demo.socket, demo.cmux, demo.contextPercent, demo.costTodayUsd], ["~/api", null, null, null, null, null]);
});

test("a session that leaves is listed as gone for 30 minutes, as it last looked", () => {
  let now = 1000;
  const departures = createDepartures(() => now, 30 * 60_000);
  const live = rosterEntry(agent({ id: "s1", detail: "Pushed the fix" }), undefined);
  departures.observe([live]);
  assert.deepEqual(departures.list(), []);
  now = 2000;
  departures.observe([]);
  assert.deepEqual([departures.get("s1")?.state, departures.get("s1")?.endedAt, departures.get("s1")?.detail], ["gone", 2000, "Pushed the fix"]);
  now = 2000 + 30 * 60_000 + 1;
  departures.observe([]);
  assert.equal(departures.get("s1"), undefined, "forgotten after 30 minutes");
  departures.observe([live]);
  now += 1;
  departures.observe([]);
  departures.observe([live]);
  assert.equal(departures.get("s1"), undefined, "a session that comes back is live again");
});

test("a spawn answers when the registry lists its session id, or a session in its new terminal", () => {
  const spawns = createSpawns();
  const got: string[] = [];
  const done = (a: RosterAgent) => got.push(a.id);
  spawns.add({ id: "picked", surface: "SURF-1", done });
  spawns.add({ id: "other", surface: "SURF-2", done });
  spawns.settle([entry("picked")]);
  assert.deepEqual(got, [], "a hook alone, with no registry entry yet, has no socket to give");
  spawns.settle([entry("picked", { pid: 7 }), entry("renamed", { pid: 8, cmux: { window: null, workspace: null, workspaceRef: null, surface: "surf-2", surfaceRef: null, surfaces: [] } })]);
  assert.deepEqual(got, ["picked", "renamed"]);
});

test("states parse from a list, urgent stands for every state that needs you, and a typo is an error", () => {
  const parsed = parseStates("review, idle");
  assert.ok("states" in parsed);
  assert.deepEqual([...parsed.states], ["review", "idle"]);
  const urgent = parseStates("urgent");
  assert.ok("states" in urgent);
  assert.deepEqual([...urgent.states].toSorted(), ["error", "permission", "question", "waiting"]);
  const empty = parseStates("");
  assert.ok("states" in empty && empty.states.size === 0);
  assert.deepEqual(parseStates("finished"), { error: `Unknown state "finished". Use working, background, permission, question, error, review, idle, waiting, ended, gone, or urgent.` });
});

test("flagged is a filter for the roster only, alongside states", () => {
  const both = parseStates("flagged,permission", true);
  assert.ok("states" in both);
  assert.deepEqual([[...both.states], both.flagged], [["permission"], true]);
  assert.deepEqual(parseStates("flagged"), { error: `Unknown state "flagged". Use working, background, permission, question, error, review, idle, waiting, ended, gone, or urgent.` }, "a wait can't wait for a flag");
  const typo = parseStates("done", true);
  assert.match("error" in typo ? typo.error : "", /gone, urgent, or flagged\.$/, "the roster's error names flagged");
});

test("a flag needs a whole-number rank from 1 and a one-line reason", () => {
  assert.deepEqual(parseFlag({ rank: 2, reason: "  Approve the prod deploy  " }), { rank: 2, reason: "Approve the prod deploy" });
  for (const rank of [0, 1.5, "1", null, 1000]) assert.ok("error" in parseFlag({ rank, reason: "x" }), `rank ${String(rank)}`);
  for (const reason of ["", "   ", "two\nlines", "x".repeat(121), 5]) assert.ok("error" in parseFlag({ rank: 1, reason }), `reason ${JSON.stringify(reason)}`);
  assert.ok("error" in parseFlag(null));
  assert.equal(rosterEntry(agent(), undefined).flag, null, "no flag reads as null in the roster");
});

const hits = (topic: string, text: string) => text.search(topicPattern(topic)) >= 0;

test("a topic matches whole tokens in any case, and its characters are literal", () => {
  assert.ok(hits("SEG-387", "working on seg-387 now"));
  assert.ok(hits("SEG-387", "branch SEG-387-retries"));
  assert.ok(!hits("SEG-38", "SEG-387"));
  assert.ok(!hits("SEG-387", "XSEG-387"));
  assert.ok(hits("#212", "dragos/api#212"));
  assert.ok(!hits("#21", "dragos/api#212"));
  assert.ok(!hits("a.c", "abc"), "a dot is a dot");
});

function entry(id: string, over: Partial<RosterAgent> = {}): RosterAgent {
  return { ...rosterEntry(agent({ id, title: id }), undefined), ...over };
}

test("a topic search puts the sessions named for it first, then the most mentions", async () => {
  const mentions: Record<string, number> = { chatty: 9, owner: 1, quiet: 0, late: 2, early: 2 };
  const lastAt: Record<string, number> = { late: 200, early: 100 };
  const list = [entry("chatty"), entry("quiet"), entry("early"), entry("late"), entry("owner", { branch: "SEG-387-retries" })];
  const found = await findTopic(list, "SEG-387", async (e) => ({ hits: mentions[e.id] ?? 0, lastAt: lastAt[e.id], snippet: "" }));
  assert.deepEqual(found.map((e) => e.id), ["owner", "chatty", "late", "early"]);
  assert.deepEqual(found[0]?.topic?.in, ["branch", "transcript"]);
  assert.deepEqual(found[1]?.topic?.in, ["transcript"]);
});

test("a wait answers when the session enters a wanted state after the given time", () => {
  const waiters = createWaiters();
  const answers: (State | "gone")[] = [];
  const from = agent({ state: "review", since: 100 });
  waiters.add({ id: "s1", until: new Set<State>(["review"]), after: 100, from, done: (a) => answers.push(a?.state ?? "gone") });
  waiters.settle([from]);
  assert.deepEqual(answers, [], "already Finished, but from before `after`");
  waiters.settle([agent({ state: "working", since: 150 })]);
  assert.deepEqual(answers, []);
  waiters.settle([agent({ state: "review", since: 200 })]);
  assert.deepEqual(answers, ["review"]);
  waiters.settle([agent({ state: "review", since: 300 })]);
  assert.deepEqual(answers, ["review"], "answered once");
});

test("a wait with no states answers on the next change, and when the session leaves", () => {
  const waiters = createWaiters();
  const answers: (State | "gone")[] = [];
  const from = agent({ state: "working", since: 100 });
  const done = (a: ViewAgent | undefined) => answers.push(a?.state ?? "gone");
  waiters.add({ id: "s1", until: new Set(), after: 0, from, done });
  waiters.settle([agent({ state: "working", since: 100, detail: "Reading a.ts" })]);
  assert.deepEqual(answers, [], "a new detail line isn't a new state");
  waiters.settle([agent({ state: "permission", since: 120 })]);
  assert.deepEqual(answers, ["permission"]);
  waiters.add({ id: "s1", until: new Set<State>(["review"]), after: 0, from, done });
  waiters.settle([]);
  assert.deepEqual(answers, ["permission", "gone"]);
});

test("a cancelled wait never answers", () => {
  const waiters = createWaiters();
  let answered = false;
  const cancel = waiters.add({ id: "s1", until: new Set<State>(["review"]), after: 0, from: agent(), done: () => { answered = true; } });
  cancel();
  waiters.settle([agent({ state: "review", since: 5 })]);
  assert.equal(answered, false);
});
