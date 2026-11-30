import { test } from "node:test";
import assert from "node:assert/strict";
import { describeTool, firstLine, parseTail, searchTail } from "./transcript.ts";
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
