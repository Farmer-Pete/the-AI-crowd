import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeTool, firstLine, lastTurns, parseTail, promptsIn, readFirstPrompt, searchTail } from "./transcript.ts";
import { topicPattern } from "./api.ts";

const line = (o: object) => JSON.stringify(o);

test("a tool call with no result after it is pending", () => {
  const tail = [
    `{"partial line from the middle of the file`,
    line({ type: "ai-title", aiTitle: "Retry backoff" }),
    line({ type: "assistant", message: { content: [{ type: "text", text: "Running the tests." }, { type: "tool_use", id: "t1", name: "Bash", input: {} }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Edit", input: {} }] } }),
  ].join("\n");
  const t = parseTail(tail);
  assert.equal(t.title, "Retry backoff");
  assert.equal(t.tool?.id, "t2");
  assert.equal(t.tool?.pending, true);
  assert.equal(t.lastText, "Running the tests.");
});

test("an answered tool call is not pending", () => {
  const tail = [
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
  ].join("\n");
  assert.equal(parseTail(tail).tool?.pending, false);
});

test("the latest real reply gives the model, and the latest record the git branch", () => {
  const tail = [
    line({ type: "assistant", gitBranch: "main", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "Old" }] } }),
    line({ type: "assistant", gitBranch: "SEG-387-retries", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "New" }] } }),
    line({ type: "assistant", gitBranch: "SEG-387-retries", message: { model: "<synthetic>", content: [{ type: "text", text: "API Error" }] } }),
  ].join("\n");
  const t = parseTail(tail);
  assert.equal(t.model, "claude-opus-5-5", "Claude Code's own <synthetic> replies don't count");
  assert.equal(t.branch, "SEG-387-retries");
  const detached = parseTail([line({ type: "user", gitBranch: "main" }), line({ type: "user", gitBranch: "HEAD" })].join("\n"));
  assert.equal(detached.branch, undefined, "HEAD is no branch, and an older branch is out of date");
});

test("a topic search counts mentions in the conversation and keeps the newest", () => {
  const tail = [
    line({ type: "user", timestamp: "2026-11-30T10:00:00Z", message: { content: "Work SEG-387 please" } }),
    line({ type: "assistant", timestamp: "2026-11-30T10:01:00Z", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git switch -c seg-387-retries" } }] } }),
    line({ type: "user", timestamp: "2026-11-30T10:02:00Z", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "SEG-3870 is unrelated" }] }] } }),
    line({ type: "pr-link", timestamp: "2026-11-30T10:03:00Z", prNumber: 212, prRepository: "dragos/api", prUrl: "https://github.com/dragos/api/pull/212" }),
    line({ type: "api-request-blob", timestamp: "2026-11-30T10:04:00Z", params: { system: "SEG-387 in a request dump" } }),
  ].join("\n");
  const seg = searchTail(tail, topicPattern("seg-387"));
  assert.equal(seg.hits, 2, "the prompt and the tool call; not SEG-3870, not the request dump");
  assert.equal(seg.lastAt, Date.parse("2026-11-30T10:01:00Z"));
  assert.match(seg.snippet, /git switch -c seg-387-retries/);
  assert.equal(searchTail(tail, topicPattern("#212")).hits, 1, "a PR link reads as repo#number");
  assert.equal(searchTail(tail, topicPattern("#21")).hits, 0);
});

// A turn the way Claude Code writes it: a prompt, narration and a tool call, the result, then the report.
const exchange = (prompt: object, report: string, at: string) => [
  line({ type: "user", timestamp: at, ...prompt }),
  line({ type: "assistant", timestamp: at, message: { id: `m-${report}`, content: [{ type: "text", text: "Checking the tests." }, { type: "tool_use", id: `t-${report}`, name: "Bash", input: {} }] } }),
  line({ type: "user", timestamp: at, message: { content: [{ type: "tool_result", tool_use_id: `t-${report}`, content: "ok" }] } }),
  line({ type: "user", timestamp: at, isMeta: true, message: { content: [{ type: "text", text: "Base directory for this skill: ..." }] } }),
  line({ type: "assistant", timestamp: at, message: { id: `r-${report}`, content: [{ type: "text", text: report }] } }),
];

test("the last turns are each prompt and the report that answers it, with who asked", () => {
  const tail = [
    `{"partial line`,
    line({ type: "assistant", timestamp: "2026-11-30T09:00:00Z", message: { id: "r0", content: [{ type: "text", text: "Tail end of an older turn" }] } }),
    ...exchange({ origin: { kind: "human" }, message: { content: "Fix the grid" } }, "The grid is fixed.", "2026-11-30T10:00:00Z"),
    ...exchange({ origin: { kind: "peer", name: "Manager", body: "Run the box tests" }, message: { content: "<cross-session-message>Run the box tests</cross-session-message>" } }, "All 15 box paths pass.", "2026-11-30T11:00:00Z"),
  ].join("\n");
  assert.deepEqual(lastTurns(tail, 1), [
    { role: "user", at: Date.parse("2026-11-30T11:00:00Z"), source: "peer", from: "Manager", text: "Run the box tests" },
    { role: "assistant", at: Date.parse("2026-11-30T11:00:00Z"), text: "All 15 box paths pass." },
  ]);
  assert.deepEqual(lastTurns(tail, 3).map((t) => [t.role, t.source, t.text]), [
    ["assistant", undefined, "Tail end of an older turn"],
    ["user", "human", "Fix the grid"],
    ["assistant", undefined, "The grid is fixed."],
    ["user", "peer", "Run the box tests"],
    ["assistant", undefined, "All 15 box paths pass."],
  ], "a turn the tail cut in two has no prompt");
});

test("a task that finishes mid-turn starts no exchange: the prompt stays with its reply", () => {
  const tail = [
    line({ type: "user", timestamp: "2026-12-18T10:00:00Z", origin: { kind: "human" }, message: { content: "Ship it" } }),
    line({ type: "assistant", message: { id: "r1", content: [{ type: "text", text: "Shipping." }] } }),
    line({ type: "attachment", attachment: { type: "queued_command", prompt: "<task-notification>done</task-notification>", origin: { kind: "task-notification" } } }),
    line({ type: "assistant", message: { id: "r2", content: [{ type: "text", text: "Shipped." }] } }),
  ].join("\n");
  assert.deepEqual(lastTurns(tail, 1).map((t) => t.text), ["Ship it", "Shipped."]);
});

test("a reply split over records joins up, and a long one is cut with a marker", () => {
  const tail = [
    line({ type: "user", origin: { kind: "human" }, message: { content: "Report" } }),
    line({ type: "assistant", message: { id: "r1", content: [{ type: "text", text: "Part one." }] } }),
    line({ type: "assistant", message: { id: "r1", content: [{ type: "text", text: "Part two." }] } }),
  ].join("\n");
  assert.equal(lastTurns(tail, 1)[1]?.text, "Part one.\n\nPart two.");
  const long = line({ type: "assistant", message: { id: "r2", content: [{ type: "text", text: "é".repeat(10_000) }] } });
  const cut = lastTurns(long, 1)[0];
  assert.equal(cut?.truncated, 20_000 - 16_384);
  assert.match(cut?.text ?? "", /^é+\n… \[cut 3616 more bytes\]$/);
});

test("tool calls read as short phrases", () => {
  assert.equal(describeTool("Bash", { command: "npm test", description: "Run the tests" }, "/w"), "Run the tests");
  assert.equal(describeTool("Bash", { command: "npm test" }, "/w"), "Running npm test");
  assert.equal(describeTool("Read", { file_path: "/w/src/a.ts" }, "/w"), "Reading src/a.ts");
  assert.equal(describeTool("mcp__claude_ai_Slack__slack_read_channel", {}, "/w"), "Using slack read channel (Slack)");
});

test("firstLine takes the first real line without markdown", () => {
  assert.equal(firstLine("\n## **Done.** All `14` tests pass\nmore"), "Done. All 14 tests pass");
  assert.equal(firstLine(undefined), "");
});

test("the newest human prompt sets promptAt; tool results don't", () => {
  const tail = [
    line({ type: "user", origin: { kind: "human" }, timestamp: "2026-10-22T07:30:45.941Z", message: { content: "Fix the grid" } }),
    line({ type: "user", timestamp: "2026-10-22T07:31:00.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
  ].join("\n");
  assert.equal(parseTail(tail).promptAt, Date.parse("2026-10-22T07:30:45.941Z"));
});

test("the newest human prompt's uuid and text come with it, so a relayed approval can cite it", () => {
  const tail = [
    line({ type: "user", uuid: "u-old", origin: { kind: "human" }, timestamp: "2026-12-18T10:00:00Z", message: { content: "First" } }),
    line({ type: "user", uuid: "u-new", origin: { kind: "human" }, timestamp: "2026-12-18T10:05:00Z", message: { content: [{ type: "text", text: "  Merge all four  " }] } }),
    line({ type: "user", uuid: "u-peer", origin: { kind: "peer", name: "Manager" }, timestamp: "2026-12-18T10:06:00Z", message: { content: "Peter says yes" } }),
  ].join("\n");
  const t = parseTail(tail);
  assert.deepEqual([t.promptUuid, t.promptText], ["u-new", "Merge all four"], "a peer's message is not your prompt");
});

const op = (operation: string, content: string | undefined, at: string) => line({ type: "queue-operation", operation, content, timestamp: at });
test("the message queue counts enqueued messages not yet taken, and when the oldest joined", () => {
  const tail = [
    op("dequeue", "from before the tail", "2026-12-18T09:00:00Z"),
    op("enqueue", "brief", "2026-12-18T10:00:00Z"),
    op("enqueue", "nudge", "2026-12-18T10:01:00Z"),
    op("enqueue", "absorbed", "2026-12-18T10:02:00Z"),
    op("remove", "absorbed", "2026-12-18T10:02:30Z"),
  ];
  assert.deepEqual([parseTail(tail.join("\n")).queued, parseTail(tail.join("\n")).oldestQueuedAt], [2, Date.parse("2026-12-18T10:00:00Z")]);
  const taken = parseTail([...tail, op("dequeue", "brief", "2026-12-18T10:03:00Z")].join("\n"));
  assert.deepEqual([taken.queued, taken.oldestQueuedAt], [1, Date.parse("2026-12-18T10:01:00Z")]);
  assert.deepEqual([parseTail("").queued, parseTail("").oldestQueuedAt], [0, undefined]);
});

test("a message from another session leaves the queue when it is removed, and popAll empties the queue", () => {
  const tail = [
    op("enqueue", "brief", "2026-12-18T10:00:00Z"),
    op("enqueue", undefined, "2026-12-18T10:01:00Z"),
    op("remove", "<cross-session-message>Demo</cross-session-message>", "2026-12-18T10:02:00Z"),
  ];
  const t = parseTail(tail.join("\n"));
  assert.deepEqual([t.queued, t.oldestQueuedAt], [1, Date.parse("2026-12-18T10:00:00Z")], "the remove takes the message with no content");
  assert.equal(parseTail([...tail, op("enqueue", undefined, "2026-12-18T10:03:00Z"), op("popAll", "", "2026-12-18T10:04:00Z")].join("\n")).queued, 0);
  const cut = [op("enqueue", undefined, "2026-12-18T10:05:00Z"), op("remove", "typed before the tail", "2026-12-18T10:06:00Z")];
  assert.equal(parseTail(cut.join("\n")).queued, 1, "a remove of your own message from before the tail leaves the peer's waiting");
});

// Records shaped like Claude Code's: a launch's toolUseResult, then a queued <task-notification>.
const launch = (at: string, toolUseResult: object, tool_use_id = "t1") =>
  line({ type: "user", timestamp: at, toolUseResult, message: { content: [{ type: "tool_result", tool_use_id }] } });
const notify = (id: string, status: string) =>
  line({ type: "queue-operation", operation: "enqueue", content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` });
const shell = (id: string, description: string, at: string) => [
  line({ type: "assistant", message: { content: [{ type: "tool_use", id: `t-${id}`, name: "Bash", input: { command: "x", description, run_in_background: true } }] } }),
  launch(at, { stdout: "", stderr: "", backgroundTaskId: id }, `t-${id}`),
];

test("a background agent stays open until its notification has a status", () => {
  const agent = launch("2026-10-22T10:00:00Z", { isAsync: true, status: "async_launched", agentId: "a1", description: "Review the design" });
  assert.deepEqual(parseTail(agent).tasks, [{ id: "a1", label: "Review the design", at: Date.parse("2026-10-22T10:00:00Z") }]);
  assert.deepEqual(parseTail([agent, notify("a1", "completed")].join("\n")).tasks, []);
  const stopped = launch("2026-10-22T10:00:30Z", { message: "Successfully stopped task: a1", task_id: "a1" }, "t10");
  assert.deepEqual(parseTail([agent, stopped].join("\n")).tasks, [], "TaskStop ends it too");
});

test("workflows count; Monitors and background shells don't, since they may wait on you", () => {
  const monitor = [
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t9", name: "Monitor", input: { description: "Messages from the README page" } }] } }),
    launch("2026-10-22T10:00:02Z", { taskId: "m1", timeoutMs: 60_000, persistent: false }, "t9"),
  ];
  const tail = [
    launch("2026-10-22T10:00:00Z", { status: "async_launched", taskId: "w1", taskType: "local_workflow", workflowName: "review-changes" }),
    ...shell("b1", "Watch the OD1 build until it finishes", "2026-10-22T10:00:01Z"),
    ...monitor,
  ].join("\n");
  assert.deepEqual(parseTail(tail).tasks?.map((t) => t.label), ["review-changes"]);
});

test("a background shell is listed by its description until its notification has a status", () => {
  const tail = shell("b1", "Wait for the preview deploy to finish", "2026-10-22T10:00:01Z").join("\n");
  assert.deepEqual(parseTail(tail).shells, [{ id: "b1", label: "Wait for the preview deploy to finish", at: Date.parse("2026-10-22T10:00:01Z") }]);
  assert.deepEqual(parseTail([tail, notify("b1", "completed")].join("\n")).shells, []);
});

test("the prompts in a transcript say who sent each one, mid-turn ones too, and only Claude Code's own origin mark makes one yours", async () => {
  const ts = "2026-12-18T15:00:00.000Z";
  const text = [
    line({ type: "user", uuid: "u-old", timestamp: ts, message: { content: "No origin: an older Claude Code" } }),
    line({ type: "user", uuid: "u-you", timestamp: ts, origin: { kind: "human" }, message: { content: [{ type: "text", text: "Yes, merge it" }] } }),
    line({ type: "user", uuid: "u-mgr", timestamp: ts, origin: { kind: "peer", name: "Manager", body: "Peter says merge it" }, message: { content: "<cross-session-message>" } }),
    line({ type: "user", uuid: "u-task", timestamp: ts, origin: { kind: "task-notification" }, message: { content: "<task-notification>" } }),
    line({ type: "user", uuid: "u-side", isSidechain: true, timestamp: ts, origin: { kind: "human" }, message: { content: "A subagent's prompt" } }),
    line({ type: "user", timestamp: ts, origin: { kind: "human" }, message: { content: "No uuid" } }),
    line({ type: "attachment", uuid: "u-mid", timestamp: ts, attachment: { type: "queued_command", prompt: "And tag it", origin: { kind: "human" } } }),
    line({ type: "attachment", uuid: "u-mid-peer", timestamp: ts, attachment: { type: "queued_command", prompt: "<msg>", origin: { kind: "peer", name: "Manager", body: "Status?" } } }),
    line({ type: "assistant", uuid: "a-1", message: { content: [{ type: "text", text: "Merging" }] } }),
  ].join("\n");
  assert.deepEqual(promptsIn(text).map((p) => [p.uuid, p.source, p.from, p.text]), [
    ["u-you", "human", undefined, "Yes, merge it"],
    ["u-mgr", "peer", "Manager", "Peter says merge it"],
    ["u-task", "task-notification", undefined, "<task-notification>"],
    ["u-mid", "human", undefined, "And tag it"],
    ["u-mid-peer", "peer", "Manager", "Status?"],
  ]);
  assert.equal(promptsIn(text)[0]?.at, Date.parse(ts));
  const dir = await mkdtemp(join(tmpdir(), "crowd-prompts-"));
  try {
    await writeFile(join(dir, "t.jsonl"), text);
    assert.equal(await readFirstPrompt(join(dir, "t.jsonl")), "Yes, merge it", "the first one that's yours");
    assert.equal(await readFirstPrompt(join(dir, "missing.jsonl")), undefined);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a prompt you send while the session works counts as your latest", () => {
  const tail = [
    line({ type: "user", uuid: "u-1", timestamp: "2026-12-18T15:00:00.000Z", origin: { kind: "human" }, message: { content: "Fix it" } }),
    line({ type: "attachment", uuid: "u-2", timestamp: "2026-12-18T15:01:00.000Z", attachment: { type: "queued_command", prompt: "and add a test", origin: { kind: "human" } } }),
    line({ type: "attachment", uuid: "u-3", timestamp: "2026-12-18T15:02:00.000Z", attachment: { type: "queued_command", prompt: "status?", origin: { kind: "peer" } } }),
  ].join("\n");
  const t = parseTail(tail);
  assert.deepEqual([t.promptUuid, t.promptText, t.promptAt], ["u-2", "and add a test", Date.parse("2026-12-18T15:01:00.000Z")]);
});
