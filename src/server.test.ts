// Runs the real server on a free port, with a throwaway HOME that holds two sessions in the registry
// and their transcripts, and no cmux on the PATH. Hook events go in by POST, as the plugin sends them.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RosterAgent } from "./api.ts";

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

before(async () => {
  home = await mkdtemp(join(tmpdir(), "ai-crowd-test-"));
  await mkdir(join(home, ".claude", "sessions"), { recursive: true });
  // Two live PIDs stand in for two Claude Code processes: this test's and its parent's.
  await session("owner", process.pid, join(home, "work", "api"),
    { name: "SEG-387 fixer", nameSource: "user", status: "idle", statusUpdatedAt: Date.now() - 60_000, messagingSocketPath: `/tmp/cc-socks/${process.pid}.sock` },
    [
      { type: "user", timestamp: at(90), gitBranch: "SEG-387-retries", origin: { kind: "human" }, message: { content: "Work SEG-387" } },
      { type: "assistant", timestamp: at(80), gitBranch: "SEG-387-retries", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Retries back off now." }] } },
    ]);
  await session("bystander", process.ppid, join(home, "work", "docs"),
    { name: "docs-1", nameSource: "derived", status: "busy", statusUpdatedAt: Date.now() - 30_000 },
    [{ type: "user", timestamp: at(40), message: { content: "The board says SEG-387 is blocked, but fix the install guide." } }]);

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.ts"], {
    cwd: new URL("..", import.meta.url),
    env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: "/usr/bin:/bin", AI_CROWD_PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const up = server;
  await new Promise<void>((resolve, reject) => {
    up.stdout?.on("data", (d: Buffer) => { if (d.toString().includes("basement")) resolve(); });
    up.on("exit", (code) => reject(new Error(`the server exited with ${code}`)));
  });
  // The first registry read runs as the server starts. Wait until it has both sessions.
  for (let i = 0; i < 50 && (await roster()).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
});

after(async () => {
  server?.kill();
  await rm(home, { recursive: true, force: true });
});

async function getJson(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
}
async function roster(path = "/api/agents"): Promise<RosterAgent[]> {
  const { body } = await getJson(path);
  return Array.isArray(body.agents) ? body.agents : [];
}
const hook = (hook_event_name: string, session_id: string, extra: object = {}) =>
  fetch(`${base}/api/hook`, { method: "POST", headers: { "content-type": "application/json" }, body: line({ hook_event_name, session_id, ...extra }) });
type WaitReply = { reason: string; state: string; waitedMs: number; agent: RosterAgent | null };
const waitFor = async (query: string): Promise<{ status: number; body: WaitReply }> => {
  const res = await fetch(`${base}/api/wait?${query}`);
  return { status: res.status, body: await res.json() };
};

test("GET /api/agents lists each session with what it takes to reach it", async () => {
  const owner = (await roster()).find((a) => a.id === "owner");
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
  assert.equal(owner.cmux, null, "no cmux on the PATH");
  assert.ok("tty" in owner);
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

test("the API refuses a request for another host name, as a DNS rebinding page would send", async () => {
  const status = await new Promise<number | undefined>((resolve, reject) => {
    request(`${base}/api/agents`, { headers: { host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
  });
  assert.equal(status, 403);
});

test("GET /api/wait answers as soon as a hook puts the session in a wanted state", async () => {
  const waiting = waitFor("agent=owner&until=permission,question&timeout=10");
  await new Promise((r) => setTimeout(r, 200));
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
  await new Promise((r) => setTimeout(r, 200));
  await hook("Stop", "bystander", { last_assistant_message: "The install guide is fixed." });
  const { body } = await waiting;
  assert.deepEqual([body.reason, body.state, body.agent?.detail], ["matched", "review", "The install guide is fixed."]);
});

test("GET /api/wait rejects an unknown session or state", async () => {
  assert.equal((await waitFor("agent=nobody&until=review")).status, 404);
  assert.equal((await waitFor("agent=owner&until=done")).status, 400);
  assert.equal((await waitFor("agent=owner&timeout=soon")).status, 400);
});

test("GET /api/wait says gone when the session ends", async () => {
  const waiting = waitFor("agent=owner&until=review&timeout=10");
  await new Promise((r) => setTimeout(r, 200));
  await hook("SessionEnd", "owner");
  const { body } = await waiting;
  assert.deepEqual([body.reason, body.state, body.agent], ["gone", "ended", null]);
});
