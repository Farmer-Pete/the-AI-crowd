// Runs the real server on a free port, with a throwaway HOME that holds two sessions in the registry,
// their transcripts, and a model catalog. Hook events go in by POST, as the plugin sends them.
// A fake cmux on the PATH lists one workspace and opens new ones; a workspace it opens starts a fake
// claude that registers itself the way Claude Code does.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoneAgent, RosterAgent } from "./api.ts";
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

// The fake cmux: a workspace with the owner's terminal and a browser tab, and workspace create, which runs
// the fake claude unless the name says never. It parses the command line the way a shell would quote it.
const FAKE_CMUX = (node: string) => `#!${node}
const args = process.argv.slice(2);
const tree = { windows: [{ id: "WIN", workspaces: [{ id: "WS-1", ref: "workspace:1", title: "SEG-387 fixer", panes: [{ surfaces: [
  { id: "SURF-OWNER", ref: "surface:1", type: "terminal", tty: "ttys999", title: "claude" },
  { id: "SURF-WEB", ref: "surface:2", type: "browser", title: "PR #212", url: "https://github.com/dragos/api/pull/212" },
] }] }] }] };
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

// Starts the server on a free port with the throwaway HOME, and waits until it listens.
async function start() {
  const port = await freePort();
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
  server?.kill();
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
  assert.ok(later.body.waitedMs >= 1000);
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
  const made = await todoCall("POST", "", { text: "Approve the docs deploy", agentId: "bystander" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual([made.body.todo?.order, made.body.todo?.done, made.body.todo?.agentId], [1, false, "bystander"]);
  const id = made.body.todo?.id ?? "";
  assert.deepEqual((await roster("/api/agents?state=flagged")).map((a) => [a.id, a.flag]), [["bystander", { todo: id, rank: 1, reason: "Approve the docs deploy" }]]);
  await hook("UserPromptSubmit", "bystander");
  assert.equal((await findIn("bystander"))?.flag?.todo, id, "a state change keeps it");
  const ticked = await todoCall("POST", `/${id}`, { done: true });
  assert.deepEqual([ticked.status, ticked.body.todo?.done, ticked.body.todo?.order], [200, true, null]);
  assert.deepEqual(await roster("/api/agents?state=flagged"), []);
  assert.equal((await todoCall("POST", `/${id}`, { done: false })).body.todo?.order, 1, "reopened");
});

test("todos keep an order you can change, and come back in it", async () => {
  const second = (await todoCall("POST", "", { text: "Renew the staging certificate" })).body.todo;
  const first = (await todoCall("POST", "", { text: "Answer the payments team", order: 1 })).body.todo;
  assert.deepEqual((await todoList()).map((t) => [t.text, t.order]), [["Answer the payments team", 1], ["Approve the docs deploy", 2], ["Renew the staging certificate", 3]]);
  await todoCall("POST", `/${second?.id}`, { order: 1 });
  assert.deepEqual((await todoList()).map((t) => t.text), ["Renew the staging certificate", "Answer the payments team", "Approve the docs deploy"]);
  assert.equal((await findIn("bystander"))?.flag?.rank, 3, "the flag's rank is its todo's place");
  const gone = await todoCall("DELETE", `/${first?.id}`);
  assert.deepEqual([gone.status, gone.body.todo?.text], [200, "Answer the payments team"]);
  assert.equal((await todoList()).length, 2);
});

test("a todo request is checked: the todo, the session, the body, and who sends it", async () => {
  assert.equal((await todoCall("POST", "/nope", { done: true })).status, 404);
  assert.equal((await todoCall("DELETE", "/nope")).status, 404);
  assert.match((await todoCall("POST", "", { text: "x", agentId: "nobody" })).body.error ?? "", /no session has the id "nobody"/);
  assert.match((await todoCall("POST", "", { text: "a\nb" })).body.error ?? "", /one line/);
  assert.match((await todoCall("POST", "", { agentId: "owner" })).body.error ?? "", /needs text/);
  assert.match((await todoCall("POST", "", { text: "x", rank: 1 })).body.error ?? "", /Unknown field "rank"/);
  const done = (await todoCall("POST", "", { text: "Done already", done: true })).body.todo;
  assert.match((await todoCall("POST", `/${done?.id}`, { order: 1 })).body.error ?? "", /done todo has no order/);
  await todoCall("DELETE", `/${done?.id}`);
  assert.equal(await rawStatus("POST", "/api/todos", { "content-type": "application/json", origin: base }), 403, "not even this page may write");
  assert.equal(await rawStatus("GET", "/api/todos", { host: "evil.example" }), 403);
  assert.equal((await todoList()).length, 2, "nothing bad got in");
});

test("a session that ends is listed as gone, and a wait on it says gone", async () => {
  const owners = (await todoCall("POST", "", { text: "Restart it with the new token", agentId: "owner" })).body.todo;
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
  assert.equal(gone.flag?.reason, "Restart it with the new token", "its todo still flags it while it's listed as gone");
  await todoCall("POST", `/${owners?.id}`, { done: true });
  assert.equal((await findIn("owner", "/api/agents?state=gone"))?.flag, null, "and ticking it off clears that");
});

test("the to-do list and its flags survive a restart", async () => {
  const saved = await todoList();
  server?.kill();
  await start();
  for (let i = 0; i < 50 && !(await findIn("bystander")); i++) await pause(100);
  assert.deepEqual(await todoList(), saved);
  assert.equal((await findIn("bystander"))?.flag?.reason, "Approve the docs deploy");
});
