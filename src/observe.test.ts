import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvents, type CrowdEvent } from "./events.ts";
import { createObserver, type Seen } from "./observe.ts";
import type { State, ViewAgent } from "./types.ts";

const desk = (id: string, state: State, since: number, detail = ""): ViewAgent => ({
  id, source: "live", title: id.toUpperCase(), project: id, cwd: `~/${id}`, state, since, detail, helpers: [],
  tier: "quiet", activity: "idle", label: "", detailLabel: "",
});

// Runs fn with an observer over a throwaway log, and a clock the test moves. Returns what got logged,
// without seq and at, which only count.
async function watch(fn: (o: ReturnType<typeof createObserver>, setNow: (n: number) => void, dir: string) => Promise<void> | void) {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-observe-"));
  let now = 0;
  const log = await createEvents(dir, () => now);
  try {
    await fn(createObserver(log, () => now), (n) => { now = n; }, dir);
    await log.written();
    return log.query({ limit: 100 }).events.map(({ seq: _s, at: _a, ...e }: CrowdEvent) => e);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const none = () => undefined;

test("a session's arrival, its state changes with how long each lasted, and its departure", async () => {
  const got = await watch((o, setNow) => {
    o.observe([desk("a", "working", 0)], none);
    setNow(5_000);
    o.observe([desk("a", "review", 5_000, "Done.")], none);
    o.observe([desk("a", "review", 5_000, "Done.")], none);
    o.observe([], none);
  });
  assert.deepEqual(got, [
    { type: "session", op: "start", agent: "a", title: "A", cwd: "~/a" },
    { type: "state", agent: "a", from: "working", to: "review", msInFrom: 5_000, detail: "Done." },
    { type: "session", op: "end", agent: "a", title: "A", cwd: "~/a" },
  ]);
});

test("a dialog's open and close, with a best guess at who answered", async () => {
  const closes = await watch((o, setNow) => {
    // Clicked through from the page while it asked.
    o.observe([desk("a", "working", 0), desk("b", "working", 0), desk("c", "working", 0)], none);
    setNow(1_000);
    const asking = [desk("a", "question", 1_000, "JSON or table?"), desk("b", "permission", 1_000, "Push?"), desk("c", "permission", 1_000, "Merge?")];
    // b's terminal is cmux's active one at the last look before its answer.
    o.observe(asking, (id) => (id === "b" ? { active: true } : undefined));
    o.clicked("a");
    setNow(61_000);
    o.observe([desk("a", "working", 61_000), desk("b", "working", 61_000), desk("c", "working", 61_000)], none);
  });
  assert.deepEqual(closes.flatMap((e) => (e.type === "dialog.close" ? [[e.agent, e.ms, e.answeredBy]] : e.type === "dialog.open" ? [[e.type, e.agent, e.ask]] : [])), [
    ["dialog.open", "a", "JSON or table?"], ["dialog.open", "b", "Push?"], ["dialog.open", "c", "Merge?"],
    ["a", 60_000, "crowd-click"], ["b", 60_000, "focused"], ["c", 60_000, "unknown"],
  ]);
});

test("a session that leaves mid-dialog closes it as ended", async () => {
  const got = await watch((o) => {
    o.observe([desk("a", "permission", 0, "Push?")], none);
    o.observe([], none);
  });
  assert.deepEqual(got.find((e) => e.type === "dialog.close"), { type: "dialog.close", agent: "a", kind: "permission", ms: 0, to: "ended", answeredBy: "unknown" });
});

test("a message joining the queue is logged with the depth, and whether the session was blocked on you", async () => {
  const got = await watch((o) => {
    o.observe([desk("a", "permission", 0)], () => ({ queued: 0 }));
    o.observe([desk("a", "permission", 0)], () => ({ queued: 1 }));
    o.observe([desk("a", "permission", 0)], () => ({ queued: 1 }));
    o.observe([desk("a", "working", 0)], () => ({ queued: 0 }));
    o.observe([desk("a", "working", 0)], () => ({ queued: 1 }));
  });
  assert.deepEqual(got.filter((e) => e.type === "queue"), [
    { type: "queue", agent: "a", depth: 1, state: "permission", blocked: true },
    { type: "queue", agent: "a", depth: 1, state: "working", blocked: false },
  ]);
});

const seen = (uuid: string): (() => Seen) => () => ({ promptUuid: uuid, promptText: "ship it" });
test("your prompt in a session is logged once, even across a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-observe-"));
  try {
    const log1 = await createEvents(dir);
    const first = createObserver(log1);
    first.observe([desk("a", "working", 0)], seen("u1"));
    first.observe([desk("a", "working", 0)], seen("u1"));
    await log1.written();
    const log2 = await createEvents(dir);
    const second = createObserver(log2);
    second.observe([desk("a", "working", 0)], seen("u1"));
    second.observe([desk("a", "working", 0)], seen("u2"));
    await log2.written();
    const turns = (await createEvents(dir)).query({ types: new Set(["human-turn"]), limit: 10 }).events;
    assert.deepEqual(turns.map((e) => "uuid" in e && e.uuid), ["u1", "u2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("after a restart the log picks up where it left off: no second start or dialog.open, and the real wait", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-observe-"));
  try {
    let now = 0;
    const log1 = await createEvents(dir, () => now);
    const first = createObserver(log1, () => now);
    first.observe([desk("a", "working", 0), desk("b", "working", 0)], () => ({ queued: 0 }));
    now = 1_000;
    first.observe([desk("a", "question", 1_000, "JSON or table?"), desk("b", "working", 0)], () => ({ queued: 0 }));
    await log1.written();
    // The server stops for a minute. b ends meanwhile, and a has a message waiting when the server is back.
    now = 61_000;
    const log2 = await createEvents(dir, () => now);
    const second = createObserver(log2, () => now);
    second.observe([desk("a", "question", 1_000, "JSON or table?")], () => ({ queued: 1 }));
    now = 91_000;
    second.observe([desk("a", "working", 91_000)], () => ({ queued: 1 }));
    await log2.written();
    const after = log2.query({ limit: 100 }).events.filter((e) => e.at >= 61_000).map(({ seq: _s, at: _a, ...e }: CrowdEvent) => e);
    assert.deepEqual(after, [
      { type: "session", op: "end", agent: "b", title: "B", cwd: "~/b" },
      { type: "state", agent: "a", from: "question", to: "working", msInFrom: 90_000, detail: "" },
      { type: "dialog.close", agent: "a", kind: "question", ms: 90_000, to: "working", answeredBy: "unknown" },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
