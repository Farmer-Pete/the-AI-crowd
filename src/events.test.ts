import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvents } from "./events.ts";

const DAY = 24 * 60 * 60_000;

test("events go to one file per UTC day, one JSON line each, and come back after a restart with seq going on", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-events-"));
  try {
    let now = Date.parse("2026-12-18T23:59:59Z");
    const log = await createEvents(dir, () => now);
    log.record({ type: "server", op: "start", pid: 1 });
    now += 2000;
    log.record({ type: "view", op: "connect", client: "c1" });
    await log.written();
    assert.deepEqual((await readdir(dir)).toSorted(), ["2026-12-18.jsonl", "2026-12-19.jsonl"]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "2026-12-19.jsonl"), "utf8")), { seq: 2, at: now, type: "view", op: "connect", client: "c1" });
    // A crash can leave half a line; the restart skips it.
    await appendFile(join(dir, "2026-12-19.jsonl"), `{"seq": 3, "at"`);
    const again = await createEvents(dir, () => now);
    assert.deepEqual(again.query({ limit: 10 }).events.map((e) => e.seq), [1, 2]);
    assert.equal(again.record({ type: "server", op: "stop", pid: 1 }).seq, 3, "seq goes on from the files");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a query keeps the types, the session, and the time or seq asked for, newest last, up to the limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-events-"));
  try {
    let now = 1_000;
    const log = await createEvents(dir, () => now);
    log.record({ type: "session", op: "start", agent: "a", title: "A", cwd: "/a" });
    now = 2_000;
    log.record({ type: "state", agent: "a", from: "working", to: "question", msInFrom: 1000, detail: "Squash?" });
    log.record({ type: "state", agent: "b", from: "working", to: "review", msInFrom: 5, detail: "" });
    now = 3_000;
    log.record({ type: "view", op: "visible", client: "c" });
    const seqs = (q: Parameters<typeof log.query>[0]) => log.query(q).events.map((e) => e.seq);
    assert.deepEqual(seqs({ types: new Set(["state"]), limit: 10 }), [2, 3]);
    assert.deepEqual(seqs({ agent: "a", limit: 10 }), [1, 2], "a view has no session");
    assert.deepEqual(seqs({ since: 2_000, limit: 10 }), [4], "since is strictly after");
    assert.deepEqual(seqs({ after: 2, limit: 10 }), [3, 4]);
    assert.deepEqual(seqs({ limit: 2 }), [3, 4], "the limit keeps the newest");
    assert.deepEqual(seqs({ after: 1, limit: 2 }), [2, 3], "with after, the limit keeps the oldest, so pages don't skip");
    assert.deepEqual([log.query({ after: 1, limit: 2 }).more, log.query({ after: 1, limit: 3 }).more], [true, false]);
    assert.equal(log.last(), 4);
    await log.written();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the server reads back only the last 7 days, and forgets older events as it runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-events-"));
  try {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const log = await createEvents(dir, () => now);
    for (let d = 0; d < 9; d++) { log.record({ type: "server", op: "start", pid: d }); now += DAY; }
    assert.deepEqual(log.query({ limit: 100 }).events.map((e) => e.seq), [2, 3, 4, 5, 6, 7, 8, 9], "7 days back from the newest");
    await log.written();
    const again = await createEvents(dir, () => now);
    assert.deepEqual(again.query({ limit: 100 }).events.map((e) => e.seq), [3, 4, 5, 6, 7, 8, 9]);
    assert.equal((await readdir(dir)).length, 9, "the files keep everything");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
