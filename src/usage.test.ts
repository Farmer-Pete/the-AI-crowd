import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUsage, replyCost } from "./usage.ts";

const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("a reply costs its tokens at the model's rates, with cache writes by TTL and fast mode doubled", () => {
  const usage = {
    input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 2_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  };
  // Claude Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 5-minute write, $8 1-hour write.
  near(replyCost("claude-opus-5-5", usage), 4 + 20 + 0.2 + 5 + 8);
  near(replyCost("claude-opus-5-5", { ...usage, speed: "fast" }), 2 * (4 + 20 + 0.2 + 5 + 8));
  near(replyCost("claude-opus-5-5", { output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 0.03);
  assert.equal(replyCost("claude-mystery-9", usage), undefined, "no price, no guess");
});

test("Claude Haiku 5.5 charges 5x for a prompt over 100K tokens", () => {
  near(replyCost("claude-haiku-5-5", { input_tokens: 100_000 }), 0.01);
  near(replyCost("claude-haiku-5-5", { input_tokens: 200_000 }), 0.1);
});

const reply = (at: Date, requestId: string, usage: object, model = "claude-opus-5-5", extra: object = {}) =>
  JSON.stringify({ type: "assistant", timestamp: at.toISOString(), requestId, message: { model, usage, content: [] }, ...extra }) + "\n";

test("today's cost counts each reply once, adds the subagents, and reads only what the file gained", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-usage-"));
  const path = join(dir, "s1.jsonl");
  const now = new Date();
  const yesterday = new Date(now.getTime() - 26 * 60 * 60_000);
  const million = { input_tokens: 1_000_000 }; // $4 on Claude Opus 5.5
  await writeFile(path, [
    reply(yesterday, "old", million),
    reply(now, "r1", { ...million, cache_read_input_tokens: 0 }),
    reply(now, "r1", { ...million, cache_read_input_tokens: 0 }), // the same reply's next content block
    reply(now, "r2", { input_tokens: 10, cache_read_input_tokens: 290_000, cache_creation_input_tokens: 5_000, output_tokens: 0 }),
  ].join(""));
  await mkdir(join(dir, "s1", "subagents"), { recursive: true });
  await writeFile(join(dir, "s1", "subagents", "agent-a1.jsonl"), reply(now, "sub", million, "claude-opus-5-5", { isSidechain: true }));
  const first = await readUsage(path, now.getTime());
  assert.equal(first.costTodayUsd, Math.round((4 + 4 + 290_000 * 0.2e-6 + 5_000 * 5e-6 + 10 * 4e-6) * 100) / 100);
  assert.equal(first.contextTokens, 295_010, "the main session's latest prompt, not the subagent's");
  await appendFile(path, reply(now, "r3", million));
  assert.equal((await readUsage(path, now.getTime())).costTodayUsd, Math.round((first.costTodayUsd ?? 0) * 100 + 400) / 100);
});

test("a day with a reply from a model that has no price has no cost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ai-crowd-usage-"));
  const path = join(dir, "s2.jsonl");
  await writeFile(path, reply(new Date(), "r1", { input_tokens: 5 }, "claude-mystery-9"));
  assert.equal((await readUsage(path)).costTodayUsd, null);
  assert.deepEqual(await readUsage(join(dir, "missing.jsonl")), { contextTokens: null, contextWindow: null, contextPercent: null, costTodayUsd: null });
});
