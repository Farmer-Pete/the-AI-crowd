// Runs the real server on a free port, with a throwaway HOME that holds two sessions in the registry,
// their transcripts, and a model catalog. Hook events go in by POST, as the plugin sends them.
// A fake cmux on the PATH lists one workspace and opens new ones; a workspace it opens starts a fake
// claude that registers itself the way Claude Code does.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoneAgent, RosterAgent } from "./api.ts";
import type { CrowdEvent } from "./events.ts";
import type { Turn } from "./transcript.ts";
import type { ListedTodo } from "./types.ts";

let home = "";
let base = "";
let server: ChildProcess | undefined;

const line = (o: object) => JSON.stringify(o);
const at = (secsAgo: number) => new Date(Date.now() - secsAgo * 1000).toISOString();

async function session(sessionId: string, pid: number, cwd: string, reg: object, transcript: object[]) {
  await mkdir(cwd, { recursive: true });
  await writeFile(join(home, ".claude", "sessions", `${pid}.json`), line({ pid, sessionId, cwd, kind: "interactive", entrypoint: "cli", ...reg }));
  const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${sessionId}.jsonl`), transcript.map(line).join("\n") + "\n");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const address = s.address();
      s.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

// The fake claude: writes its registry file, as Claude Code does at start, then stays alive.
const FAKE_CLAUDE = `
const [id, cwd, name, home] = process.argv.slice(1);
require("fs").appendFileSync(home + "/spawned.pids", process.pid + "\\n");
require("fs").writeFileSync(home + "/.claude/sessions/" + process.pid + ".json", JSON.stringify({
  pid: process.pid, sessionId: id, cwd, name, nameSource: "user", status: "idle", statusUpdatedAt: Date.now(),
  messagingSocketPath: "/tmp/cc-socks/" + process.pid + ".sock", kind: "interactive", entrypoint: "cli" }));
setInterval(() => {}, 1e6);`;

// The fake cmux: a workspace with the owner's terminal and a browser tab, a manager's workspace, and
// workspace create, which runs the fake claude unless the name says never. It parses the command line the
// way a shell would quote it. agent message writes what it's given to cmux-messages.jsonl (one with FAIL
// in it fails instead), and agent inbox holds one message for SURF-DOCS, sent 30 s ago. notify and
// dismiss-notification go to cmux-notes.jsonl, and notify answers with an id that counts up. The surface in
// cmux-focused, when there is one, is the terminal cmux has focused.
const FAKE_CMUX = (node: string) => `#!${node}
const args = process.argv.slice(2);
if (args[0] === "agent" && args[1] === "message") {
  if (args.at(-1).includes("FAIL")) { process.stderr.write("cmux: no such surface"); process.exit(1); }
  require("fs").appendFileSync(process.env.HOME + "/cmux-messages.jsonl", JSON.stringify(args.slice(2)) + "\\n");
  process.exit(0);
}
if (args[0] === "notify" || args[0] === "dismiss-notification") {
  const fs = require("fs"), log = process.env.HOME + "/cmux-notes.jsonl";
  fs.appendFileSync(log, JSON.stringify(args) + "\\n");
  if (args[0] === "notify") process.stdout.write(JSON.stringify({ id: "NOTE-" + String(fs.readFileSync(log, "utf8").split("\\n").length - 1).padStart(4, "0") }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "inbox") {
  process.stdout.write(JSON.stringify({ messages: [{ recipient_surface_id: "SURF-DOCS", state: "queued", created_at: Date.now() / 1000 - 30 }] }));
  process.exit(0);
}
const tree = { windows: [{ id: "WIN", workspaces: [{ id: "WS-1", ref: "workspace:1", title: "SEG-387 fixer", panes: [{ surfaces: [
  { id: "SURF-OWNER", ref: "surface:1", type: "terminal", tty: "ttys999", title: "claude" },
  { id: "SURF-WEB", ref: "surface:2", type: "browser", title: "PR #212", url: "https://github.com/dragos/api/pull/212" },
] }] }, { id: "WS-2", ref: "workspace:2", title: "Manager", panes: [{ surfaces: [
  { id: "SURF-MGR", ref: "surface:3", type: "terminal", tty: "ttys998", title: "claude" },
] }] }, { id: "WS-3", ref: "workspace:3", title: "docs-1", panes: [{ surfaces: [
  { id: "SURF-DOCS", ref: "surface:4", type: "terminal", tty: "ttys997", title: "claude" },
] }] }] }] };
const focused = process.env.HOME + "/cmux-focused";
if (require("fs").existsSync(focused)) tree.active = { surface_id: require("fs").readFileSync(focused, "utf8") };
if (args.includes("tree")) { process.stdout.write(JSON.stringify(tree)); process.exit(0); }
if (args.includes("create")) {
  const command = args[args.indexOf("--command") + 1];
  const cwd = args[args.indexOf("--cwd") + 1];
  const id = command.match(/--session-id (\\S+)/)[1];
  const name = command.match(/--name '((?:[^']|'\\\\'')*)'$/)[1].replaceAll("'\\\\''", "'");
  if (!name.includes("never")) {
    require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(FAKE_CLAUDE)}, id, cwd, name, process.env.HOME], { detached: true, stdio: "ignore" }).unref();
  }
  process.stdout.write(JSON.stringify({ workspace_id: "WS-NEW", workspace_ref: "workspace:9", surface_id: "SURF-NEW", surface_ref: "surface:9" }));
  process.exit(0);
}
process.exit(1);
`;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-crowd-test-"));
  await mkdir(join(home, ".claude", "sessions"), { recursive: true });
  const bin = join(home, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "cmux"), FAKE_CMUX(process.execPath));
  await chmod(join(bin, "cmux"), 0o755);
  await mkdir(join(home, ".claude", "cache", "model-catalog"), { recursive: true });
  await writeFile(join(home, ".claude", "cache", "model-catalog", "cc.json"),
    line({ catalog: { config: { models: [{ id: "claude-opus-5-5", runtime: { max_input_tokens: 1_000_000 } }] } } }));
  // Two live PIDs stand in for two Claude Code processes: this test's and its parent's.
  await session("owner", process.pid, join(home, "work", "api"),
    { name: "SEG-387 fixer", nameSource: "user", status: "idle", statusUpdatedAt: Date.now() - 60_000, messagingSocketPath: `/tmp/cc-socks/${process.pid}.sock` },
    [
      { type: "user", timestamp: at(90), gitBranch: "SEG-387-retries", origin: { kind: "human" }, message: { content: "Work SEG-387" } },
      {
        type: "assistant", timestamp: at(80), gitBranch: "SEG-387-retries", requestId: "req-1",
        message: { model: "claude-opus-5-5", usage: { input_tokens: 100, cache_read_input_tokens: 199_900, output_tokens: 50 }, content: [{ type: "text", text: "Retries back off now." }] },
      },
    ]);
  await session("bystander", process.ppid, join(home, "work", "docs"),
    { name: "docs-1", nameSource: "derived", status: "busy", statusUpdatedAt: Date.now() - 30_000 },
    [{ type: "user", timestamp: at(40), message: { content: "The board says SEG-387 is blocked, but fix the install guide." } }]);
  await start();
  // The first registry read runs as the server starts. Wait until it has both sessions.
  for (let i = 0; i < 50 && (await roster()).length < 2; i++) await pause(100);
});

// Starts the server with the throwaway HOME, and waits until it listens. A restart passes the same port.
async function start(port?: number) {
  port ??= await freePort();
  base = `http://127.0.0.1:${port}`;
  const up = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.ts"], {
    cwd: new URL("..", import.meta.url),
    env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: `${join(home, "bin")}:/usr/bin:/bin`, AI_CROWD_PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  server = up;
  await new Promise<void>((resolve, reject) => {
    up.stdout?.on("data", (d: Buffer) => { if (d.toString().includes("basement")) resolve(); });
    up.on("exit", (code) => reject(new Error(`the server exited with ${code}`)));
  });
}

after(async () => {
  // The server logs its stop on the way out, so wait for it to exit before removing its folder.
  const exited = server && server.exitCode === null ? new Promise((r) => server?.on("exit", r)) : undefined;
  server?.kill();
  await exited;
  const pids = await readFile(join(home, "spawned.pids"), "utf8").catch(() => "");
  for (const pid of pids.split("\n").filter(Boolean)) process.kill(Number(pid));
  await rm(home, { recursive: true, force: true });
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function getJson<T = Record<string, unknown>>(path: string): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
}
async function roster(path = "/api/agents"): Promise<(RosterAgent | GoneAgent)[]> {
  const { body } = await getJson(path);
  return Array.isArray(body.agents) ? body.agents : [];
}
const findIn = async (id: string, path = "/api/agents") => (await roster(path)).find((a) => a.id === id);
const hook = (hook_event_name: string, session_id: string, extra: object = {}, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/hook`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: line({ hook_event_name, session_id, ...extra }) });
type WaitReply = { reason: string; state: string; waitedMs: number; agent: (RosterAgent | GoneAgent) | null };
const waitFor = (query: string) => getJson<WaitReply>(`/api/wait?${query}`);
type SpawnReply = { error?: string; waitedMs?: number; agent?: RosterAgent; sessionId?: string; workspace?: string };
const postSpawn = async (body: object, query = ""): Promise<{ status: number; body: SpawnReply }> => {
  const res = await fetch(`${base}/api/spawn${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: line(body) });
  return { status: res.status, body: await res.json() };
};
// node:http lets a test set the headers a browser would send, which fetch forbids.
function rawStatus(method: string, path: string, headers: Record<string, string>): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request(base + path, { method, headers }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end(method === "POST" ? "{}" : undefined);
  });
}

test("GET /api/agents lists each session with what it takes to reach it and how full it is", async () => {
  const owner = await findIn("owner");
  assert.ok(owner, "the owner session is listed");
  assert.equal(owner.title, "SEG-387 fixer");
  assert.equal(owner.state, "review");
  assert.equal(owner.activity, "idle");
  assert.equal(owner.name, "SEG-387 fixer");
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.socket, `/tmp/cc-socks/${process.pid}.sock`);
  assert.equal(owner.cwd, join(home, "work", "api"));
  assert.equal(owner.model, "claude-opus-5-5");
  assert.equal(owner.branch, "SEG-387-retries");
  assert.equal(owner.cmux, null, "no pane matches it yet");
  assert.ok("tty" in owner);
  assert.deepEqual([owner.contextTokens, owner.contextWindow, owner.contextPercent], [200_000, 1_000_000, 20]);
  assert.equal(owner.costTodayUsd, 0.04, "100 in, 50 out, 199,900 cache read on Claude Opus 5.5");
});

test("GET /api/agents?state= keeps the sessions in those states, and rejects a typo", async () => {
  assert.deepEqual((await roster("/api/agents?state=working")).map((a) => a.id), ["bystander"]);
  assert.deepEqual((await roster("/api/agents?state=urgent")).map((a) => a.id), []);
  const typo = await getJson("/api/agents?state=finished");
  assert.equal(typo.status, 400);
  assert.match(String(typo.body.error), /Unknown state "finished"/);
});

test("GET /api/agents?topic= finds the session that owns a ticket first", async () => {
  const found = await roster("/api/agents?topic=seg-387");
  assert.deepEqual(found.map((a) => [a.id, a.topic?.in]), [["owner", ["title", "name", "branch", "transcript"]], ["bystander", ["transcript"]]]);
  assert.match(found[1]?.topic?.snippet ?? "", /SEG-387 is blocked/);
  assert.deepEqual(await roster("/api/agents?topic=SEG-38"), [], "SEG-38 is not SEG-387");
});

test("GET /api/agents/<id>/last gives the latest prompt and the reply to it", async () => {
  const { status, body } = await getJson<{ name: string; state: string; turns: Turn[] }>("/api/agents/owner/last");
  assert.equal(status, 200);
  assert.deepEqual([body.name, body.state], ["SEG-387 fixer", "review"]);
  assert.deepEqual(body.turns.map((t) => [t.role, t.source, t.text]), [["user", "human", "Work SEG-387"], ["assistant", undefined, "Retries back off now."]]);
  assert.equal((await getJson("/api/agents/nobody/last")).status, 404);
  assert.equal((await getJson("/api/agents/owner/last?turns=0")).status, 400);
});

test("the API refuses a request for another host name, as a DNS rebinding page would send", async () => {
  assert.equal(await rawStatus("GET", "/api/agents", { host: "evil.example" }), 403);
  assert.equal(await rawStatus("GET", "/api/agents/owner/last", { host: "evil.example" }), 403);
});

test("GET /api/wait answers as soon as a hook puts the session in a wanted state", async () => {
  const waiting = waitFor("agent=owner&until=permission,question&timeout=10");
  await pause(200);
  await hook("PermissionRequest", "owner", { cwd: join(home, "work", "api"), tool_name: "Bash", tool_input: { description: "Push the branch" } });
  const { status, body } = await waiting;
  assert.equal(status, 200);
  assert.equal(body.reason, "matched");
  assert.equal(body.state, "permission");
  assert.equal(body.agent?.detail, "Push the branch?");
  assert.equal(body.agent?.pid, process.pid, "the agent comes with its plumbing");
  assert.ok(body.waitedMs < 2000, `answered after ${body.waitedMs} ms`);
});

test("GET /api/wait answers at once when the session is already there, unless after= rules that out", async () => {
  const now = await waitFor("agent=owner&until=urgent&timeout=5");
  assert.equal(now.body.reason, "matched");
  assert.ok(now.body.waitedMs < 500);
  const later = await waitFor("agent=owner&until=urgent&after=now&timeout=1");
  assert.equal(later.body.reason, "timeout");
  assert.equal(later.body.state, "permission");
  // A Node timer can fire a millisecond or so early by Date.now(), so a 1 s wait may say 999.
  assert.ok(later.body.waitedMs >= 990, `waited ${later.body.waitedMs} ms`);
});

test("GET /api/wait with no states answers on the next change", async () => {
  const waiting = waitFor("agent=bystander&timeout=10");
  await pause(200);
  await hook("Stop", "bystander", { last_assistant_message: "The install guide is fixed." });
  const { body } = await waiting;
  assert.deepEqual([body.reason, body.state, body.agent?.detail], ["matched", "review", "The install guide is fixed."]);
});

test("GET /api/wait rejects an unknown session or state", async () => {
  assert.equal((await waitFor("agent=nobody&until=review")).status, 404);
  assert.equal((await waitFor("agent=owner&until=done")).status, 400);
  assert.equal((await waitFor("agent=owner&timeout=soon")).status, 400);
});

test("a session's other tabs in its workspace are listed, with a browser's URL", async () => {
  // A hook reports the session's surface, and the next registry read matches it in the cmux tree.
  await hook("Notification", "owner", { notification_type: "idle_prompt" }, { "x-cmux-surface": "SURF-OWNER", "x-cmux-workspace": "WS-1" });
  let owner = await findIn("owner");
  for (let i = 0; i < 40 && owner?.cmux?.surfaceRef !== "surface:1"; i++) { await pause(100); owner = await findIn("owner"); }
  assert.deepEqual(owner?.cmux?.surfaces, [{ id: "SURF-WEB", ref: "surface:2", type: "browser", title: "PR #212", url: "https://github.com/dragos/api/pull/212" }]);
});

test("POST /api/spawn opens a workspace running claude and answers with the new session", async () => {
  const { status, body } = await postSpawn({ name: "Pete's spawn test", cwd: join(home, "work", "api") }, "?timeout=10");
  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(body.agent?.name, "Pete's spawn test", "the name survives the shell's quoting");
  assert.equal(body.agent?.cwd, join(home, "work", "api"));
  assert.match(body.agent?.socket ?? "", /^\/tmp\/cc-socks\/\d+\.sock$/);
  assert.match(body.agent?.id ?? "", /^[0-9a-f-]{36}$/, "the session id the server picked");
});

test("POST /api/spawn says so when claude never registers, and checks what it's given", async () => {
  const never = await postSpawn({ name: "never starts", cwd: join(home, "work", "api"), timeout: 1 });
  assert.equal(never.status, 504);
  assert.match(never.body.error ?? "", /didn't register within 1 s/);
  assert.equal(never.body.workspace, "WS-NEW", "names the workspace it left open");
  assert.equal((await postSpawn({ name: "x", cwd: join(home, "nowhere") })).status, 400);
  assert.equal((await postSpawn({ name: "", cwd: home })).status, 400);
  assert.equal(await rawStatus("POST", "/api/spawn", { "content-type": "application/json", origin: "https://evil.example" }), 403, "a web page may not spawn");
});

type TodoReply = { error?: string; todo?: ListedTodo };
const todoCall = async (method: string, path = "", body?: object): Promise<{ status: number; body: TodoReply }> => {
  const res = await fetch(`${base}/api/todos${path}`, { method, headers: { "content-type": "application/json" }, body: body && line(body) });
  return { status: res.status, body: await res.json() };
};
const todoList = async () => (await getJson<{ todos: ListedTodo[] }>("/api/todos")).body.todos;

test("a todo linked to a session flags it: ?state=flagged lists it, and ticking it off clears the flag", async () => {
  const made = await todoCall("POST", "", { text: "Approve: the docs deploy", agentId: "bystander" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.todo?.order, made.body.todo?.done, made.body.todo?.agentId], [1, false, "bystander"]);
  const id = made.body.todo?.id ?? "";
  assert.deepEqual((await roster("/api/agents?state=flagged")).map((a) => [a.id, a.flag]), [["bystander", { todo: id, rank: 1, reason: "Approve: the docs deploy" }]]);
  await hook("UserPromptSubmit", "bystander");
  assert.equal((await findIn("bystander"))?.flag?.todo, id, "a state change keeps it");
  const ticked = await todoCall("POST", `/${id}`, { done: true });
  assert.deepEqual([ticked.status, ticked.body.todo?.done, ticked.body.todo?.order], [200, true, null]);
  assert.deepEqual(await roster("/api/agents?state=flagged"), []);
  assert.equal((await todoCall("POST", `/${id}`, { done: false })).body.todo?.order, 1, "reopened");
});

test("todos keep an order you can change, and come back in it", async () => {
  const second = (await todoCall("POST", "", { text: "Renew: the staging certificate", agentId: null })).body.todo;
  const first = (await todoCall("POST", "", { text: "Answer: the payments team", agentId: null, order: 1 })).body.todo;
  assert.deepEqual((await todoList()).map((t) => [t.text, t.order]), [["Answer: the payments team", 1], ["Approve: the docs deploy", 2], ["Renew: the staging certificate", 3]]);
  await todoCall("POST", `/${second?.id}`, { order: 1 });
  assert.deepEqual((await todoList()).map((t) => t.text), ["Renew: the staging certificate", "Answer: the payments team", "Approve: the docs deploy"]);
  assert.equal((await findIn("bystander"))?.flag?.rank, 3, "the flag's rank is its todo's place");
  const gone = await todoCall("DELETE", `/${first?.id}`);
  assert.deepEqual([gone.status, gone.body.todo?.text], [200, "Answer: the payments team"]);
  assert.equal((await todoList()).length, 2);
});

test("a todo request is checked: the todo, the session, the body, and who sends it", async () => {
  assert.equal((await todoCall("POST", "/nope", { done: true })).status, 404);
  assert.equal((await todoCall("DELETE", "/nope")).status, 404);
  assert.match((await todoCall("POST", "", { text: "Do: x", agentId: "nobody" })).body.error ?? "", /agentId: No session matches "nobody"/);
  const unlinked = await todoCall("POST", "", { text: "Set: SEG-657 story points" });
  assert.equal(unlinked.status, 400, "a todo with no agentId is the mistake that left the list unclickable");
  assert.match(unlinked.body.error ?? "", /needs agentId.*"agentId": null/s, "and the error says how to fix it");
  assert.match((await todoCall("POST", "", { text: "Do: a\nb", agentId: null })).body.error ?? "", /One line/);
  assert.match((await todoCall("POST", "", { text: "Approve the deploy", agentId: "owner" })).body.error ?? "", /"Verb: object"/);
  assert.match((await todoCall("POST", "", { agentId: "owner" })).body.error ?? "", /"Verb: object"/);
  assert.match((await todoCall("POST", "", { text: "Hear back: legal", agentId: null, kind: "external" })).body.error ?? "", /needs waitingOn/);
  assert.match((await todoCall("POST", "", { text: "Do: x", agentId: null, rank: 1 })).body.error ?? "", /Unknown field "rank"/);
  const done = (await todoCall("POST", "", { text: "Do: it", agentId: null, done: true })).body.todo;
  assert.match((await todoCall("POST", `/${done?.id}`, { order: 1 })).body.error ?? "", /done todo has no order/);
  await todoCall("DELETE", `/${done?.id}`);
  assert.equal(await rawStatus("POST", "/api/todos", { "content-type": "application/json", origin: base }), 403, "not even this page may write");
  assert.equal(await rawStatus("GET", "/api/todos", { host: "evil.example" }), 403);
  assert.equal((await todoList()).length, 2, "nothing bad got in");
});

type EventsReply = { error?: string; last: number; events: CrowdEvent[] };
const eventsOf = async (query: string) => (await getJson<EventsReply>(`/api/events?${query}`)).body.events;
// node:http, for the Origin header a page sends with its clicks.
function pagePost(path: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request(base + path, { method: "POST", headers: { origin: base } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end("{}");
  });
}

test("the events log has a dialog from open to close, and a todo change with the session that made it", async () => {
  await hook("PermissionRequest", "bystander", { tool_name: "Bash", tool_input: { description: "Deploy the docs" } });
  await pause(50);
  await hook("PostToolUse", "bystander", { tool_name: "Bash", tool_input: { description: "Deploy the docs" } });
  const dialog = await eventsOf("type=dialog.open,dialog.close&agent=docs-1");
  assert.deepEqual(dialog.map((e) => [e.type, "ask" in e ? e.ask : "answeredBy" in e && e.answeredBy]), [["dialog.open", "Deploy the docs?"], ["dialog.close", "unknown"]]);
  const close = dialog[1];
  assert.ok(close && "ms" in close && close.ms >= 50, "it knows how long the dialog waited");
  const states = await eventsOf("type=state&agent=bystander");
  assert.deepEqual(states.slice(-2).map((e) => "to" in e && e.to), ["permission", "working"]);

  // This test's process is the owner session's pid, so its requests trace back to that session.
  const made = (await todoCall("POST", "", { text: "Read: the deploy log", agentId: null })).body.todo;
  const [logged] = (await eventsOf("type=todo")).slice(-1);
  assert.deepEqual(logged?.type === "todo" && [logged.op, logged.todo, logged.by, logged.caller?.agent, logged.caller?.name],
    ["create", made?.id, "api", "owner", "SEG-387 fixer"]);
  await todoCall("POST", `/${made?.id}`, { done: true });
  const [tick] = (await eventsOf("type=todo")).slice(-1);
  assert.deepEqual(tick?.type === "todo" && [tick.op, tick.changed], ["tick", ["done"]]);
  await todoCall("DELETE", `/${made?.id}`);

  assert.equal((await getJson("/api/events?type=nonsense")).status, 400);
  const page = await getJson<EventsReply>("/api/events?limit=1");
  assert.equal(page.body.events.length, 1);
  assert.equal(page.body.events[0]?.seq, page.body.last, "limit keeps the newest, and last is the cursor");
  assert.deepEqual(await eventsOf(`after=${page.body.last}`), []);
});

test("the page's clicks and views go in the log, with where the click came from", async () => {
  assert.equal(await pagePost("/api/jump/bystander?via=todo&client=tab-1"), 200);
  assert.equal(await pagePost("/api/view/hidden?client=tab-1"), 200);
  assert.equal(await pagePost("/api/view/todos-close?client=tab-1"), 200);
  const page = (await eventsOf("type=click,view")).filter((e) => "client" in e && e.client === "tab-1");
  assert.deepEqual(page.map((e) => [e.type, "via" in e ? e.via : "op" in e && e.op]), [["click", "todo"], ["view", "hidden"], ["view", "todos-close"]]);
});

test("a session can be named by its name or the start of its id, and a todo by the start of its id", async () => {
  const last = await getJson<{ id: string }>("/api/agents/seg-387%20fixer/last");
  assert.deepEqual([last.status, last.body.id], [200, "owner"]);
  assert.equal((await getJson<{ id: string }>("/api/agents/byst/last")).body.id, "bystander");
  const short = await getJson<{ error: string }>("/api/agents/own/last");
  assert.equal(short.status, 404);
  assert.match(short.body.error, /at least 4 characters/);
  const waited = await waitFor("agent=docs-1&until=working&timeout=2");
  assert.deepEqual([waited.body.reason, waited.body.agent?.id], ["matched", "bystander"]);
  const made = (await todoCall("POST", "", { text: "Check: the docs build", agentId: "docs-1", order: 0 })).body.todo;
  assert.deepEqual([made?.agentId, made?.order], ["bystander", 1], "stored by id, and order 0 is first");
  const moved = await todoCall("POST", `/${made?.id.slice(0, 8)}`, { order: 2 });
  assert.deepEqual([moved.status, moved.body.todo?.order], [200, 2]);
  await todoCall("DELETE", `/${made?.id}`);
});

test("a wait's deadline is a time, and a wait may run up to 6 hours", async () => {
  const started = Date.now();
  const soon = await waitFor(`agent=owner&until=question&after=now&deadline=${started + 400}`);
  assert.equal(soon.body.reason, "timeout");
  assert.ok(Date.now() - started >= 380 && Date.now() - started < 2000, `answered after ${Date.now() - started} ms`);
  const asked = Date.now();
  const long = fetch(`${base}/api/wait?agent=owner&until=question&after=now&timeout=86400`);
  const longOne = async () => (await eventsOf("type=wait.start&agent=owner")).find((e) => "deadline" in e && e.deadline > started + 3600_000);
  let opened = await longOne();
  for (let i = 0; i < 30 && !opened; i++) { await pause(100); opened = await longOne(); }
  assert.ok(opened && "deadline" in opened);
  // The deadline is set when the request comes in, but wait.start is logged once the caller is traced,
  // which can take a second or more, so the deadline is checked against the time around the request.
  assert.ok(opened.deadline >= asked + 6 * 3600_000 && opened.deadline <= Date.now() + 6 * 3600_000, "a day is cut to 6 hours");
  assert.equal(opened.caller?.agent, "owner", "and the log knows who waits");
  await hook("PreToolUse", "owner", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Ship it?" }] } });
  assert.equal(((await (await long).json()) as WaitReply).reason, "matched");
  await hook("PostToolUse", "owner", { tool_name: "AskUserQuestion" });
});

test("a spawn in a folder Claude Code will ask to trust answers at once, and a todo asks you to trust it", async () => {
  const work = join(home, "work");
  await writeFile(join(home, ".claude.json"), line({ projects: { [work]: { hasTrustDialogAccepted: false } } }));
  try {
    const { status, body } = await postSpawn({ name: "trust me", cwd: join(work, "api") });
    const reply = body as SpawnReply & { blocked?: string; todo?: ListedTodo };
    assert.equal(status, 202, JSON.stringify(body));
    assert.equal(reply.blocked, "folder-trust");
    assert.match(reply.todo?.text ?? "", /^Trust: the folder .*work\/api for the new session "trust me"$/);
    // The fake claude registers at once, as if you'd answered the prompt. Its todo ticks itself.
    let todo = (await todoList()).find((t) => t.id === reply.todo?.id);
    for (let i = 0; i < 50 && !todo?.done; i++) { await pause(100); todo = (await todoList()).find((t) => t.id === reply.todo?.id); }
    assert.equal(todo?.done, true);
    const steps = (await eventsOf("type=spawn")).filter((e) => "session" in e && e.session === reply.sessionId);
    assert.deepEqual(steps.map((e) => "op" in e && e.op), ["start", "folder-trust", "registered"]);
    const ticked = (await eventsOf("type=todo")).filter((e) => "todo" in e && e.todo === todo?.id).map((e) => "by" in e && e.by);
    assert.deepEqual(ticked, ["auto:spawn", "auto:spawn-registered"]);
    await todoCall("DELETE", `/${todo?.id}`);
  } finally {
    await rm(join(home, ".claude.json"));
  }
});

test("a session that ends is listed as gone, and a wait on it says gone", async () => {
  const owners = (await todoCall("POST", "", { text: "Restart: it with the new token", agentId: "owner" })).body.todo;
  const waiting = waitFor("agent=owner&until=review&timeout=10");
  await pause(200);
  // Out of the registry too, or the next registry read brings it back.
  await rm(join(home, ".claude", "sessions", `${process.pid}.json`));
  await hook("SessionEnd", "owner");
  const { body } = await waiting;
  assert.deepEqual([body.reason, body.state, body.agent?.id, body.agent?.state], ["gone", "gone", "owner", "gone"]);
  const gone = await findIn("owner", "/api/agents?state=gone");
  assert.ok(gone && "endedAt" in gone && gone.endedAt > 0, "listed with when it ended");
  assert.equal(gone.socket, `/tmp/cc-socks/${process.pid}.sock`, "as it last looked");
  const again = await waitFor("agent=owner&until=review");
  assert.deepEqual([again.status, again.body.reason], [200, "gone"], "a wait on a gone session answers at once");
  assert.equal((await getJson("/api/agents/owner/last")).status, 200, "its last reply is still readable");
  assert.equal(gone.flag?.reason, "Restart: it with the new token", "its todo still flags it while it's listed as gone");
  await todoCall("POST", `/${owners?.id}`, { done: true });
  assert.equal((await findIn("owner", "/api/agents?state=gone"))?.flag, null, "and ticking it off clears that");
});

test("a name finds the live session that has it, not one with the same name that ended", async () => {
  await session("successor", process.pid, join(home, "work", "api"), { name: "SEG-387 fixer", nameSource: "user", status: "idle", statusUpdatedAt: Date.now() }, []);
  for (let i = 0; i < 50 && !(await findIn("successor")); i++) await pause(100);
  const named = await getJson<{ id: string }>("/api/agents/seg-387%20fixer/last");
  assert.deepEqual([named.status, named.body.id], [200, "successor"]);
  assert.equal((await getJson<{ id: string }>("/api/agents/owner/last")).body.id, "owner", "the ended one is still found by its id");
  await rm(join(home, ".claude", "sessions", `${process.pid}.json`));
  await hook("SessionEnd", "successor");
  assert.equal((await getJson("/api/agents/seg-387%20fixer/last")).status, 409, "once both ended, the name fits two");
});

test("the to-do list and its flags survive a restart", async () => {
  const saved = await todoList();
  server?.kill();
  await start();
  for (let i = 0; i < 50 && !(await findIn("bystander")); i++) await pause(100);
  assert.deepEqual(await todoList(), saved);
  assert.equal((await findIn("bystander"))?.flag?.reason, "Approve: the docs deploy");
});

test("a wait retried across a restart still answers, and the log says the first try was dropped", async () => {
  const port = Number(new URL(base).port);
  const deadline = Date.now() + 30_000;
  const curl = spawn("curl", ["--silent", "--retry", "30", "--retry-delay", "1", "--retry-connrefused", "--retry-all-errors",
    `${base}/api/wait?agent=bystander&until=question&after=${Date.now()}&deadline=${deadline}`], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  curl.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  const exited = new Promise<number | null>((resolve) => curl.on("exit", resolve));
  await pause(400);
  server?.kill();
  await start(port);
  await pause(1500);
  await hook("PreToolUse", "bystander", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Rebuild the docs?" }] } });
  assert.equal(await exited, 0);
  const answer = JSON.parse(out) as WaitReply;
  assert.deepEqual([answer.reason, answer.state], ["matched", "question"]);
  const ends = await eventsOf("type=wait.end&agent=bystander");
  assert.deepEqual(ends.slice(-2).map((e) => "reason" in e && e.reason), ["dropped", "matched"]);
  const servers = await eventsOf("type=server");
  assert.deepEqual(servers.slice(-2).map((e) => "op" in e && e.op), ["stop", "start"]);
  assert.ok((await readdir(join(home, ".config", "the-ai-crowd", "events"))).length >= 1, "the log is on disk");
});

test("a second server on the same port and config stops before it writes to the events log", async () => {
  const dir = join(home, ".config", "the-ai-crowd", "events");
  const second = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.ts"], {
    cwd: new URL("..", import.meta.url),
    env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: `${join(home, "bin")}:/usr/bin:/bin`, AI_CROWD_PORT: new URL(base).port },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let said = "";
  second.stderr?.on("data", (d: Buffer) => { said += d.toString(); });
  const code = await new Promise((r) => second.on("exit", r));
  const lines = (await Promise.all((await readdir(dir)).map((f) => readFile(join(dir, f), "utf8")))).join("").split("\n").filter(Boolean);
  const events = lines.map((l) => JSON.parse(l) as CrowdEvent);
  assert.ok(!events.some((e) => e.type === "server" && e.pid === second.pid), "no line from the second server");
  const seqs = events.map((e) => e.seq);
  assert.equal(new Set(seqs).size, seqs.length, "every seq in the log is unique");
  assert.equal(code, 1);
  assert.match(said, /Is The AI Crowd already running\?/);
});

// From here on the server runs with a 1 s grace period and pushes to a session named Manager.
// A wait for a condition the server reaches on its own, such as a todo it makes.
async function until<T>(what: string, check: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const v = await check();
    if (v !== undefined) return v;
    await pause(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const pushes = async () => (await readFile(join(home, "cmux-messages.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
// home is set once the tests start, so this is read then.
const docs = { get cwd() { return join(home, "work", "docs"); } };
let managerId = "";

test("an ask that outlasts the grace period becomes a todo, the manager hears of it, and it ticks itself when answered", async () => {
  await hook("PostToolUse", "bystander", { tool_name: "AskUserQuestion" });
  // An open todo linked to a session already stands for its asks, and watches it. Start with none.
  for (const t of await todoList()) await todoCall("DELETE", `/${t.id}`);
  await writeFile(join(home, ".config", "the-ai-crowd", "config.json"), line({ dialogGraceS: 1, pushTo: "Manager" }));
  server?.kill();
  await start();
  const spawned = await postSpawn({ name: "Manager", cwd: join(home, "work") });
  managerId = spawned.body.agent?.id ?? "";
  assert.equal(spawned.status, 201);
  await hook("Notification", managerId, { notification_type: "idle_prompt" }, { "x-cmux-surface": "SURF-MGR", "x-cmux-workspace": "WS-2" });
  await hook("Notification", "bystander", { ...docs, notification_type: "idle_prompt" }, { "x-cmux-surface": "SURF-DOCS", "x-cmux-workspace": "WS-3" });
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;

  // Answered within the grace period: no todo.
  await hook("PreToolUse", "bystander", { ...docs, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Quick one?" }] } });
  await pause(300);
  await hook("PostToolUse", "bystander", { ...docs, tool_name: "AskUserQuestion" });
  await pause(1500);
  assert.equal((await todoList()).filter((t) => t.kind === "dialog").length, 0, "an ask answered in time never reaches the list");

  await hook("PreToolUse", "bystander", { ...docs, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "JSON or table?" }] } });
  const todo = await until("the dialog todo", async () => (await todoList()).find((t) => t.kind === "dialog" && t.order !== null));
  assert.deepEqual([todo.text, todo.agentId, todo.detail], ["Answer: JSON or table?", "bystander", "docs-1 asks:\n\nJSON or table?"]);
  const [message] = await until("the push", async () => ((await pushes()).length ? pushes() : undefined));
  assert.deepEqual(message?.slice(0, 4), ["SURF-MGR", "--from", "The AI Crowd", "--"], "to the manager's pane, through its hooks");
  const id8 = todo.id.slice(0, 8);
  assert.match(message?.[4] ?? "", new RegExp(`^"docs-1" has been asking for \\d+ s: JSON or table\\?\\nAdded "Answer: JSON or table\\?" \\(${id8}\\) by an ask outlasting the grace period \\[auto:dialog\\]\\. ` +
    `It ticks itself when the session stops asking\\.\\n\\nOpen now: 1\\n#1 Answer: JSON or table\\? \\(${id8}\\) → docs-1$`), "the todo, the rule, and the open list after it");

  type Queue = { queued: number; oldestAt: number | null };
  const inbox = await getJson<{ blocked: boolean; queued: number; transcript: Queue; cmux: Queue & { oldestAt: number } }>("/api/agents/docs-1/inbox");
  assert.deepEqual([inbox.status, inbox.body.blocked, inbox.body.queued, inbox.body.cmux.queued], [200, true, 1, 1], "cmux holds a message it can't deliver yet");
  assert.deepEqual(inbox.body.transcript, { queued: 0, oldestAt: null }, "the transcript's queue is empty, and says so with null");
  assert.ok(Math.abs(Date.now() - 30_000 - inbox.body.cmux.oldestAt) < 5000);

  await hook("PostToolUse", "bystander", { ...docs, tool_name: "AskUserQuestion" });
  const ticked = await until("the tick", async () => (await todoList()).find((t) => t.id === todo.id && t.done));
  assert.equal(ticked.order, null);
  const by = (await eventsOf(`type=todo&after=${mark}`)).filter((e) => e.type === "todo" && e.todo === todo.id).map((e) => e.type === "todo" && e.by);
  assert.deepEqual(by, ["auto:dialog", "auto:state-left"]);
  const pushed = await until("the clear push", async () => {
    const p = await eventsOf(`type=push&after=${mark}`);
    return p.length === 2 ? p : undefined;
  });
  assert.deepEqual(pushed.map((e) => e.type === "push" && [e.reason, e.agent, e.todo, e.ok]), [["dialog", "bystander", todo.id, true], ["clear", "bystander", todo.id, true]],
    "its tick left nothing open, so the manager hears the list is clear");
  assert.equal((await pushes())[1]?.[4], `Your to-do list is clear. The last todo, "Answer: JSON or table?" (${todo.id.slice(0, 8)}), was ticked by its session no longer asking [auto:state-left].\n\nOpen now: none`);

  type Feed = { next: number; more: boolean; items: { type: string; summary: string; todo?: string }[] };
  const feed = (await getJson<Feed>(`/api/feed?after=${mark}`)).body;
  assert.deepEqual(feed.items.filter((i) => i.todo === todo.id || i.type === "push").map((i) => i.summary), [
    `New todo: "Answer: JSON or table?" (by auto:dialog)`,
    "Told Manager about a new dialog todo in docs-1",
    `Todo done: "Answer: JSON or table?" (by auto:state-left)`,
    "Told Manager your to-do list is clear",
  ]);
  assert.ok(feed.items.some((i) => i.summary === "docs-1 asks: JSON or table?"));
  assert.equal(feed.more, false);
  assert.deepEqual((await getJson<Feed>(`/api/feed?after=${feed.next}`)).body.items, [], "next is the cursor");
});

// A fresh spawned session, so no earlier todo links to it. type() adds a prompt you typed to its
// transcript, sent now unless sentAt says when; write() adds any record.
async function freshSession(name: string, cwd = join(home, "work", name)) {
  await mkdir(cwd, { recursive: true });
  const id = (await postSpawn({ name, cwd })).body.agent?.id ?? "";
  const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(dir, { recursive: true });
  const write = (rec: object) => writeFile(join(dir, `${id}.jsonl`), `${line(rec)}\n`, { flag: "a" });
  const type = (uuid: string, text: string, sentAt = Date.now()) =>
    write({ type: "user", uuid, timestamp: new Date(sentAt).toISOString(), origin: { kind: "human" }, message: { content: text } });
  return { id, type, write };
}

test("a prompt that ticks a todo goes to the feed only, unless its tick clears the list: then the clear push carries it", async () => {
  const { id, type } = await freshSession("fresh");
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const pushedBefore = (await pushes()).length;
  const sinceStart = async () => (await pushes()).slice(pushedBefore);
  const ship = (await todoCall("POST", "", { text: "Decide: ship 753", agentId: id })).body.todo;
  const points = (await todoCall("POST", "", { text: "Set: SEG-753 story points", agentId: null })).body.todo;

  assert.equal(await pagePost(`/api/start/${ship?.id}?client=tab-2`), 200);
  await pause(20); // a prompt in the same millisecond as the start doesn't count as after it
  await type("u-ship", "Yes, ship 753 now");
  await until("the tick", async () => (await todoList()).find((t) => t.id === ship?.id && t.done));
  await pause(300);
  assert.deepEqual(await sinceStart(), [], "a tick with your todos left: feed only");

  await todoCall("POST", `/${points?.id}`, { agentId: id });
  assert.equal(await pagePost(`/api/start/${points?.id}?client=tab-2`), 200);
  await pause(20);
  await type("u-points", "Make it 5");
  const [clear] = await until("the clear push", async () => ((await sinceStart()).length === 1 ? sinceStart() : undefined));
  assert.match(clear?.[4] ?? "", /^Your to-do list is clear\. .+\[auto:human-turn\]\.\nThe prompt that ticked it: "Make it 5"\n\nOpen now: none$/, "a tick that clears the list: the clear push, with the prompt");
  assert.deepEqual((await eventsOf(`type=push&after=${mark}`)).map((e) => e.type === "push" && e.reason), ["clear"]);

  type Feed = { items: { type: string; summary: string; turns?: { uuids: string[] } }[] };
  const items = (await getJson<Feed>(`/api/feed?after=${mark}`)).body.items;
  assert.deepEqual(items.filter((i) => i.type === "turns").map((i) => i.turns?.uuids), [["u-ship", "u-points"]], "every prompt is in the feed, folded");
});

const idOf = (t?: { id: string }) => t?.id.slice(0, 8);

test("a session with your todo that sits finished past the grace period goes to the manager once a turn, with its reply and what still runs there", async () => {
  const { id, write } = await freshSession("idler");
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const pushedBefore = (await pushes()).length;
  const sinceStart = async () => (await pushes()).slice(pushedBefore);
  const sent = (n: number) => until(`push ${n}`, async () => ((await sinceStart()).length === n ? sinceStart() : undefined));
  const review = (await todoCall("POST", "", { text: "Review: the 753 notes", agentId: null })).body.todo;
  const other = (await todoCall("POST", "", { text: "Set: SEG-754 story points", agentId: null })).body.todo;
  const turn = (reply: string) => hook("UserPromptSubmit", id).then(() => hook("Stop", id, { last_assistant_message: reply }));

  await turn("Looked around.");
  await todoCall("POST", `/${review?.id}`, { agentId: id });
  await pause(3000); // longer than the 2 s registry poll, so a look ran
  assert.deepEqual(await sinceStart(), [], "a todo linked after the turn ended says nothing, though it was made before");

  await turn("Wrote the 753 notes.\n\nThey cover the port and the upgrade.\n\n**Needed from you:** read them and say ship or hold.");
  const [first] = await sent(1);
  assert.equal(first?.[4], `"idler" finished its turn [idle]: "Wrote the 753 notes."\n` +
    `Needed from you: read them and say ship or hold.\n` +
    `Its todo: #1 Review: the 753 notes (${idOf(review)})\n\n` +
    `Open now: 2\n#1 Review: the 753 notes (${idOf(review)}) → idler\n#2 Set: SEG-754 story points (${idOf(other)}) no session`);
  await pause(3000);
  assert.equal((await sinceStart()).length, 1, "once a turn");

  // A turn that ends with a background shell: the shell may be a server, so it's idle, and the push names it.
  const reg = join(home, ".claude", "sessions", `${(await readFile(join(home, "spawned.pids"), "utf8")).trim().split("\n").at(-1)}.json`);
  const entry = JSON.parse(await readFile(reg, "utf8")) as { sessionId: string };
  assert.equal(entry.sessionId, id);
  await write({ type: "assistant", message: { content: [{ type: "tool_use", id: "t-b1", name: "Bash", input: { command: "x", description: "Watch CI for 753", run_in_background: true } }] } });
  await write({ type: "user", timestamp: at(0), toolUseResult: { stdout: "", stderr: "", backgroundTaskId: "b1" }, message: { content: [{ type: "tool_result", tool_use_id: "t-b1" }] } });
  await writeFile(reg, line({ ...entry, status: "shell", statusUpdatedAt: Date.now() }));
  await turn("CI is running.");
  const [, shell] = await sent(2);
  assert.match(shell?.[4] ?? "", /^"idler" finished its turn \[idle\]: "CI is running\."\nStill running there: Watch CI for 753\nIts todo: /);
  await writeFile(reg, line({ ...entry, status: "idle", statusUpdatedAt: Date.now() }));

  // A turn that ends with a helper still out waits on the helper, then pushes when it's back.
  await write({ type: "user", timestamp: at(0), toolUseResult: { isAsync: true, status: "async_launched", agentId: "h1", description: "Check the notes" }, message: { content: [{ type: "tool_result", tool_use_id: "t-h1" }] } });
  await turn("A helper checks the notes.");
  await until("waiting on the helper", async () => ((await getJson<{ agents: { id: string; state: string }[] }>("/api/agents")).body.agents.find((a) => a.id === id)?.state === "background" ? true : undefined));
  await pause(3000);
  assert.equal((await sinceStart()).length, 2, "not while a helper is out");
  await write({ type: "queue-operation", operation: "enqueue", content: "<task-notification>\n<task-id>h1</task-id>\n<status>completed</status>\n</task-notification>" });
  const [, , helped] = await sent(3);
  assert.match(helped?.[4] ?? "", /^"idler" finished its turn \[idle\]: "A helper checks the notes\."\nIts todo: /);

  await turn("Quick one.");
  await pause(300);
  await hook("UserPromptSubmit", id);
  await pause(3000);
  assert.equal((await sinceStart()).length, 3, "a turn you answer within the grace period says nothing");

  await todoCall("POST", `/${review?.id}`, { text: "Review: the FAIL notes" });
  await hook("Stop", id, { last_assistant_message: "Done." });
  const failed = await until("the failed push", async () => (await eventsOf(`type=push&after=${mark}`)).find((e) => e.type === "push" && !e.ok));
  assert.deepEqual(failed.type === "push" && [failed.reason, failed.agent, failed.todo, failed.error], ["idle", id, review?.id, "cmux: no such surface"]);
  assert.deepEqual((await eventsOf(`type=push&after=${mark}`)).map((e) => e.type === "push" && e.reason), ["idle", "idle", "idle", "idle"]);

  type Feed = { items: { summary: string }[] };
  assert.ok((await getJson<Feed>(`/api/feed?after=${mark}`)).body.items.some((i) => i.summary === "Told Manager that idler finished its turn"));
  await todoCall("DELETE", `/${review?.id}`);
  await todoCall("DELETE", `/${other?.id}`);
});

// What the next-todo key said, without the jump after " · ".
const action = (said = "") => said.split(" · ")[0];
const notes = async () => (await readFile(join(home, "cmux-notes.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const byOf = async (mark: number, todo: string) => (await eventsOf(`type=todo&after=${mark}`)).flatMap((e) => (e.type === "todo" && e.todo === todo ? [`${e.op} ${e.by}`] : []));

test("a click on a todo starts you on it, and your next prompt in its session ticks it, but not one from before", async () => {
  const { id, type } = await freshSession("lifecycle");
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const decide = (await todoCall("POST", "", { text: "Decide: JSON or table", agentId: id })).body.todo;
  const other = (await todoCall("POST", "", { text: "Set: SEG-1 story points", agentId: null })).body.todo;
  const active = async () => (await todoList()).filter((t) => t.activeAt !== null).map((t) => t.text);

  assert.equal(await pagePost(`/api/start/${decide?.id}?client=tab-3`), 200);
  assert.deepEqual(await active(), ["Decide: JSON or table"]);
  assert.equal(await pagePost(`/api/start/${other?.id}?client=tab-3`), 200, "a todo with no session starts too, with nowhere to jump");
  assert.deepEqual(await active(), ["Set: SEG-1 story points"], "one at a time");
  assert.equal(await pagePost(`/api/start/${decide?.id}?client=tab-3`), 200);
  const started = (await todoList()).find((t) => t.id === decide?.id)?.activeAt ?? 0;

  await type("u-early", "Typed before the click", started - 5000);
  await until("the early prompt", async () => ((await eventsOf(`type=human-turn&agent=${id}`)).length === 1 ? true : undefined));
  await pause(300);
  assert.equal((await todoList()).find((t) => t.id === decide?.id)?.done, false, "a prompt sent before you started on it doesn't count");

  await pause(2200);
  await type("u-answer", "Table, please");
  await until("the tick", async () => (await todoList()).find((t) => t.id === decide?.id && t.done));
  assert.deepEqual(await byOf(mark, decide?.id ?? ""), ["create api", "activate page", "activate page", "tick auto:human-turn"]);
  assert.deepEqual((await eventsOf(`type=click&after=${mark}`)).map((e) => e.type === "click" && [e.via, e.agent]), [["todo", id], ["todo", id]],
    "a jump only for the todo with a session");
  await todoCall("DELETE", `/${other?.id}`);
});

test("a click on a done todo puts it back on the list, where it was", async () => {
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const first = (await todoCall("POST", "", { text: "Answer: reopen first", agentId: null })).body.todo;
  const second = (await todoCall("POST", "", { text: "Answer: reopen second", agentId: null })).body.todo;
  await todoCall("POST", `/${first?.id}`, { done: true });
  assert.equal(await pagePost(`/api/reopen/${first?.id}`), 200);
  const open = (await todoList()).filter((t) => t.order !== null).map((t) => t.text);
  assert.ok(open.indexOf("Answer: reopen first") < open.indexOf("Answer: reopen second"), "back in its old place");
  assert.equal(await pagePost(`/api/reopen/${first?.id}`), 200, "a click on one that's open again changes nothing");
  assert.deepEqual(await byOf(mark, first?.id ?? ""), ["create api", "tick api", "reopen page"]);
  for (const t of [first, second]) await todoCall("DELETE", `/${t?.id}`);
});

const isDone = async (todo: string) => (await todoList()).find((t) => t.id === todo)?.done;
test("the todo you started on while its session asked ticks when the ask is answered, not when the session ends", async () => {
  const { id } = await freshSession("asker");
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const dialogs = (type: string, n: number) => until(`${type} ${n}`, async () => ((await eventsOf(`type=${type}&agent=${id}&after=${mark}`)).length === n ? true : undefined));
  const startWhileAsking = async (question: string, text: string, n: number) => {
    const t = (await todoCall("POST", "", { text, agentId: id })).body.todo;
    await hook("PreToolUse", id, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question }] } });
    await dialogs("dialog.open", n);
    assert.equal(await pagePost(`/api/start/${t?.id}?client=tab-4`), 200);
    return t?.id ?? "";
  };

  const answered = await startWhileAsking("Which port?", "Answer: asker's port", 1);
  await hook("PostToolUse", id, { tool_name: "AskUserQuestion" });
  await dialogs("dialog.close", 1);
  await until("the tick", async () => ((await isDone(answered)) ? true : undefined));

  const left = await startWhileAsking("Which host?", "Answer: asker's host", 2);
  // The session exits: out of the registry, and its SessionEnd hook.
  for (const f of (await readdir(join(home, ".claude", "sessions"))).map((x) => join(home, ".claude", "sessions", x))) {
    if ((await readFile(f, "utf8")).includes(id)) await rm(f);
  }
  await hook("SessionEnd", id);
  await dialogs("dialog.close", 2);
  const closed = (await eventsOf(`type=dialog.close&agent=${id}&after=${mark}`)).at(-1);
  assert.equal(closed?.type === "dialog.close" && closed.to, "ended");
  await pause(300);
  assert.equal(await isDone(left), false, "a session that left didn't answer");
  for (const t of [answered, left]) await todoCall("DELETE", `/${t}`);
});

test("the next-todo key goes on from the session you're in, back to the active todo from anywhere else, and passes waits on others", async () => {
  for (const t of await todoList()) await todoCall("DELETE", `/${t.id}`);
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const one = (await todoCall("POST", "", { text: "Answer: docs-1's question", agentId: "bystander" })).body.todo;
  await todoCall("POST", "", { text: "Hear back: legal", agentId: null, kind: "external", waitingOn: { who: "Legal" } });
  await todoCall("POST", "", { text: "Set: SEG-2 story points", agentId: null });
  type Next = { todo: { text: string } | null; place: number; of: number; said: string };
  // Where you are when you press it: another app, or cmux with a terminal focused.
  const SAFARI = "com.apple.Safari";
  const press = async (where = SAFARI) => {
    if (where !== SAFARI) await writeFile(join(home, "cmux-focused"), where);
    const app = where === SAFARI ? SAFARI : "com.cmuxterm.app";
    const r = await new Promise<Next>((resolve, reject) => {
      request(`${base}/api/todos/next?app=${app}`, { method: "POST" }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c)).on("end", () => resolve(JSON.parse(body) as Next));
      }).on("error", reject).end();
    });
    // The fake cmux's ids are too short for a real focus, so what follows " · ", the jump, isn't checked.
    return `${r.place}/${r.of} ${action(r.said)}`;
  };

  assert.deepEqual([await press(), await press(), await press("SURF-DOCS"), await press("SURF-DOCS")], [
    "1/2 Answer: docs-1's question",
    "1/2 Answer: docs-1's question",
    "2/2 Set: SEG-2 story points",
    "1/2 Answer: docs-1's question",
  ], "from another app: the first, then back to it; in its session: the next; a todo with no session is passed on from; the wait on Legal isn't yours to act on");
  const sent = await notes();
  assert.deepEqual(sent.filter((n) => n[0] === "notify").map((n) => [n[2], action(n[4]), n.includes("--surface") ? n[n.indexOf("--surface") + 1] : null]), [
    ["To do 1 of 2", "Answer: docs-1's question", "SURF-DOCS"],
    ["To do 1 of 2", "Answer: docs-1's question", "SURF-DOCS"],
    ["To do 2 of 2", "Set: SEG-2 story points", null],
    ["To do 1 of 2", "Answer: docs-1's question", "SURF-DOCS"],
  ], "a notification on the session's tab says the action");
  assert.deepEqual(sent.filter((n) => n[0] === "dismiss-notification").map((n) => n[2]), ["NOTE-0001", "NOTE-0003", "NOTE-0005"], "each press takes back the last one");
  assert.deepEqual(await byOf(mark, one?.id ?? ""), ["create api", "activate hotkey", "activate hotkey", "activate hotkey"], "the key never ticks anything");
  assert.equal((await eventsOf(`type=click&after=${mark}`)).filter((e) => e.type === "click" && e.via === "next" && e.agent === "bystander").length, 3);

  assert.deepEqual((await Promise.all([press("SURF-DOCS"), press("SURF-DOCS")])).toSorted(), ["1/2 Answer: docs-1's question", "2/2 Set: SEG-2 story points"], "a double tap moves on twice");
  assert.deepEqual((await notes()).filter((n) => n[0] === "dismiss-notification").map((n) => n[2]).slice(3), ["NOTE-0007", "NOTE-0009"],
    "and each press takes back the one before it, so one notification is left");

  await rm(join(home, "cmux-focused"));
  await todoCall("POST", `/${one?.id}`, { done: true });
  assert.equal(await press(), "1/1 Set: SEG-2 story points", "after a tick the key starts at the top");
  for (const t of await todoList()) if (t.order !== null && t.kind !== "external") await todoCall("POST", `/${t.id}`, { done: true });
  assert.equal(await press(), "0/0 Nothing on your list. Carry on.");
});

test("when your last open todo goes, the manager hears the list is clear, once, and a reopen arms it again", async () => {
  for (const t of await todoList()) await todoCall("DELETE", `/${t.id}`);
  const mark = (await getJson<EventsReply>("/api/events?limit=1")).body.last;
  const clears = async () => (await eventsOf(`type=push&after=${mark}`)).flatMap((e) => (e.type === "push" && e.reason === "clear" ? [[e.todo, e.agent, e.ok]] : []));
  const pushedBefore = (await pushes()).length;
  const first = (await todoCall("POST", "", { text: "Answer: clear first", agentId: null })).body.todo;
  const second = (await todoCall("POST", "", { text: "Answer: clear second", agentId: "bystander" })).body.todo;
  const wait = (await todoCall("POST", "", { text: "Hear back: legal on clear", agentId: null, kind: "external", waitingOn: { who: "Legal" } })).body.todo;

  await todoCall("POST", `/${first?.id}`, { done: true });
  await todoCall("DELETE", `/${second?.id}`);
  await until("the clear push", async () => ((await clears()).length === 1 ? true : undefined));
  assert.deepEqual(await clears(), [[second?.id, "bystander", true]], "a tick with one left says nothing; the delete that empties it does");
  assert.match((await pushes())[pushedBefore]?.[4] ?? "",
    new RegExp(`^Your to-do list is clear\\. The last todo, "Answer: clear second" \\(${second?.id.slice(0, 8)}\\), was deleted by .+ \\[api\\]\\. 1 wait on other people is still open\\.\\n\\nOpen now: none\\nWaiting on others: 1\\n- Hear back: legal on clear \\(${wait?.id.slice(0, 8)}\\) waiting on Legal$`),
    "it names the last todo and what took it off, and the waits on others don't count as open");

  await todoCall("POST", `/${first?.id}`, { done: false });
  await todoCall("POST", `/${first?.id}`, { done: true });
  await until("the second clear push", async () => ((await clears()).length === 2 ? true : undefined));
  await todoCall("DELETE", `/${wait?.id}`);
  await todoCall("DELETE", `/${first?.id}`);
  await pause(300);
  assert.deepEqual((await clears())[1], [first?.id, null, true], "a reopen arms it again, and a todo with no session has none on the push");
  assert.equal((await clears()).length, 2, "deleting a wait or a done todo from an empty list says nothing");

  const both = await Promise.all(["Answer: clear third", "Answer: clear fourth"].map(async (text) => (await todoCall("POST", "", { text, agentId: null })).body.todo));
  await Promise.all(both.map((t) => todoCall("DELETE", `/${t?.id}`)));
  await until("the third clear push", async () => ((await clears()).length >= 3 ? true : undefined));
  await pause(300);
  assert.equal((await clears()).length, 3, "two deletes at once that empty the list push once");

  const last = (await todoCall("POST", "", { text: "Answer: clear twice", agentId: null })).body.todo;
  assert.deepEqual((await Promise.all([0, 1].map(() => todoCall("DELETE", `/${last?.id}`)))).map((r) => r.status).toSorted(), [200, 404],
    "of two deletes of one todo at once, the second finds it gone");
});

type PromptsReply = { error?: string; name: string; more: boolean; prompts: { uuid: string; at: number; text: string }[] };

test("a session told what you said can check it: your prompts come with their uuids, and a uuid that isn't yours says whose it is", async () => {
  const { id, type, write } = await freshSession("relay");
  const sentAt = Date.now() - 60_000;
  await type("u-yes", "Yes, merge #753 tonight.", sentAt);
  await write({ type: "user", uuid: "u-relay", timestamp: new Date().toISOString(), origin: { kind: "peer", name: "Manager", body: "Peter says merge it" }, message: { content: "relay" } });

  const all = await getJson<PromptsReply>(`/api/agents/${id}/prompts`);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.prompts, [{ uuid: "u-yes", at: Date.parse(new Date(sentAt).toISOString()), text: "Yes, merge #753 tonight." }], "the manager's message isn't yours");
  assert.equal(all.body.more, false);
  assert.deepEqual((await getJson<PromptsReply>(`/api/agents/relay/prompts?since=${sentAt}`)).body.prompts, [], "by name, and since= leaves out older ones");

  assert.equal((await getJson<PromptsReply>(`/api/agents/relay/prompts?uuid=u-yes`)).body.prompts[0]?.text, "Yes, merge #753 tonight.");
  const peer = await getJson<PromptsReply>(`/api/agents/relay/prompts?uuid=u-relay`);
  assert.equal(peer.status, 404);
  assert.equal(peer.body.error, `The uuid u-relay in "relay" is a message from another session, Manager, not a prompt you typed.`);
  assert.equal((await getJson<PromptsReply>(`/api/agents/relay/prompts?uuid=u-none`)).status, 404);
  assert.equal((await getJson(`/api/agents/relay/prompts?since=yesterday`)).status, 400);
  assert.equal(await rawStatus("GET", `/api/agents/relay/prompts`, { host: "evil.example" }), 403);
});

test("the roster says which sessions are team work and why, decided once from the folder, the name, or your first prompt", async () => {
  const team = await freshSession("nca", join(home, "Code", "nca"));
  const ticket = await freshSession("SEG-700 counts");
  const hand = await freshSession("byhand");
  const scopeOf = async (ref: string) => { const a = await findIn(ref); return a?.scope ? [a.scope, a.scopeReason] : undefined; };

  assert.deepEqual(await until("the folder's scope", () => scopeOf(team.id)), ["team-work", "its folder ~/Code/nca is in ~/Code"]);
  assert.deepEqual(await until("the name's scope", () => scopeOf(ticket.id)), ["team-work", 'its name "SEG-700 counts" has SEG-700']);
  assert.equal((await findIn(hand.id))?.scope, null, "undecided until you type there");
  await hand.type("u-first", "Review PR#447 with me");
  assert.deepEqual(await until("the prompt's scope", () => scopeOf(hand.id)), ["team-work", "your first prompt names #447"]);
  await hand.type("u-second", "Never mind, download a video");
  await pause(2500);
  assert.deepEqual(await scopeOf(hand.id), ["team-work", "your first prompt names #447"], "a later prompt changes nothing");
  assert.equal((await findIn("bystander"))?.scope, null, "a transcript with no origin marks has no prompt of yours");
  const logged = (await eventsOf("type=session.scope")).map((e) => e.type === "session.scope" && e.agent);
  assert.deepEqual(logged.filter((a) => [hand.id, team.id, ticket.id].includes(a || "")).toSorted(), [hand.id, team.id, ticket.id].toSorted(), "one event each");
});
