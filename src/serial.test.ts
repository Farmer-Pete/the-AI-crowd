import { test } from "node:test";
import assert from "node:assert/strict";
import { serially } from "./serial.ts";

// A job whose runs end only when the test says so, and that notes when each starts and ends.
function gated() {
  const log: string[] = [];
  const gates: (() => void)[] = [];
  let n = 0;
  const job = () => {
    const i = ++n;
    log.push(`start ${i}`);
    return new Promise<void>((resolve) => gates.push(() => { log.push(`end ${i}`); resolve(); }));
  };
  const finish = async () => { gates.shift()?.(); await new Promise((r) => setTimeout(r, 0)); };
  return { log, job, finish };
}

test("runs never overlap, and calls made during a run share one more run after it", async () => {
  const { log, job, finish } = gated();
  const read = serially(job);
  const first = read();
  const second = read();
  const third = read();
  assert.equal(second, third, "the two calls made during run 1 share run 2");
  assert.deepEqual(log, ["start 1"], "no second run while the first is going");
  await finish();
  await first;
  assert.deepEqual(log, ["start 1", "end 1", "start 2"]);
  await finish();
  await second;
  assert.deepEqual(log, ["start 1", "end 1", "start 2", "end 2"], "three calls, two runs");
  const later = read();
  assert.deepEqual(log.at(-1), "start 3", "with nothing running, a call starts a run at once");
  await finish();
  await later;
});

test("a failed run passes its error to its own callers, and the run after it still happens", async () => {
  let n = 0;
  const read = serially(async () => { if (++n === 1) throw new Error("ps failed"); });
  const first = read();
  const second = read();
  await assert.rejects(first, /ps failed/);
  await second;
  assert.equal(n, 2);
});
