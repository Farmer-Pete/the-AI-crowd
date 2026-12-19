// The AI Crowd: a local dashboard of every Claude Code session on this machine.
// Serves the page, streams updates to it over SSE in Datastar's event format,
// takes hook events from the plugin at POST /api/hook, and answers programs under /api (see the README),
// including the to-do list a manager keeps for you.
// Run: npm start   (Node 26 runs this .ts file directly)

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { createDepartures, createSpawns, createWaiters, findTopic, parseStates, resolveRef, rosterEntry, type GoneAgent, type Listed } from "./api.ts";
import { findCaller } from "./caller.ts";
import { CONFIG_PATH, DEFAULTS, EVENTS_DIR, TODOS_PATH, applySetting, loadSettings, saveSettings } from "./config.ts";
import { EVENT_TYPES, createEvents, type By, type Caller } from "./events.ts";
import { createObserver } from "./observe.ts";
import { createScopes } from "./scope.ts";
import { folderTrusted } from "./trust.ts";
import { demoAgents, demoTodos } from "./demo.ts";
import { agentMessage, createWorkspace, focus, heldMessages, matchPane, notify, readPanes, releaseDockFocus, ttysOf } from "./cmux.ts";
import { dialogTodo, dueDialogs } from "./dialogtodos.ts";
import { FEED_TYPES, feedItems, took } from "./feed.ts";
import { readRegistry } from "./registry.ts";
import { serially } from "./serial.ts";
import { readShortcuts } from "./shortcuts.ts";
import { renderChips, renderList, renderTodos } from "./render.ts";
import { URGENT, createStore, type HookEvent, type Store } from "./store.ts";
import { readFirstPrompt, readLastTurns, readPrompts, readTranscript, searchTranscript, short, transcriptPath } from "./transcript.ts";
import { createTodos, nextTodo, parseTodo, type TodoChange } from "./todos.ts";
import { readUsage } from "./usage.ts";
import type { ListedTodo, PageState, Settings, Shortcuts, State, ViewAgent } from "./types.ts";

const PORT = Number(process.env.AI_CROWD_PORT ?? 4747);
const HOST = "127.0.0.1";
const WEB = new URL("../web/", import.meta.url);
const MAX_BODY = 5 * 1024 * 1024; // PreToolUse for a Write carries the whole file
// A wait may run 6 hours. A wait's deadline can be an absolute time, so a retried request keeps it.
const WAIT_DEFAULT_S = 600, WAIT_MAX_S = 6 * 3600;
// A spawn stopped at the folder-trust prompt is watched this long for the session to register.
const TRUST_WATCH_S = 6 * 3600;
const EVENTS_DEFAULT = 500, EVENTS_MAX = 5000;
// GET /api/feed reads at most this many events per call; the answer says when there are more.
const FEED_EVENTS_MAX = 5000;
const SPAWN_DEFAULT_S = 60, SPAWN_MAX_S = 300;
const TURNS_MAX = 20;
const PROMPTS_DEFAULT = 50, PROMPTS_MAX = 500;

const CSP = [
  "default-src 'none'",
  // Datastar compiles data-* attributes with Function, so it needs 'unsafe-eval'.
  "script-src 'self' 'unsafe-eval' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const settings = loadSettings();
const todos = createTodos(TODOS_PATH);
// Everything that happens, in one append-only log (see events.ts), and what turns the office into events.
const events = await createEvents(EVENTS_DIR);
const observer = createObserver(events);
// Which sessions are team work, read from their folder, their name, or your first prompt there.
const scopes = createScopes(events, () => settings.teamDirs, (id, cwd) => readFirstPrompt(transcriptPath(cwd, id)));
// A session's flag is the first open todo linked to it.
const store = createStore(Date.now, todos.flagOf);
// Requests to GET /api/wait and POST /api/spawn, and sessions that ended lately. Hook events settle them
// at once; registry updates cover sessions without the plugin.
const waiters = createWaiters();
const spawns = createSpawns();
const departures = createDepartures();

// Who a page is watching. The live view shows real sessions and saves settings. The /demo page
// shows only the scripted agents, with its own store (so its own Seen marks) and settings it never saves.
// todos gets the view's agents, since the demo's to-do list follows its scripted desks.
type View = { demo: boolean; store: Store; settings: Settings; agents: () => ViewAgent[]; todos: (agents: ViewAgent[], now: number) => ListedTodo[]; hooks: () => boolean };
const LIVE: View = { demo: false, store, settings, agents: () => store.view(), todos: () => todos.list(), hooks: store.hooksSeen };
const demoStore = createStore();
const DEMO: View = {
  demo: true, store: demoStore, settings: { ...DEFAULTS }, agents: () => demoStore.view(demoAgents(Date.now())), todos: demoTodos, hooks: () => true,
};
// /demo?only=review,shells shows just those states, each desk frozen in one (see demoAgents).
function viewFor(url: URL): View {
  if (!url.searchParams.has("demo")) return LIVE;
  const only = url.searchParams.get("only");
  if (!only) return DEMO;
  const states = new Set(only.split(","));
  return { ...DEMO, agents: () => demoStore.view(demoAgents(Date.now(), states)) };
}

const clients = new Map<ServerResponse, View>();
// The user's cmux keys for the right sidebar, shown in the Dock hint.
let shortcuts: Shortcuts = { toggle: null, focus: null };

// ---- sources ----------------------------------------------------------------

// One read at a time (see serial.ts): a read that finished late would undo a newer one.
const pollRegistry = serially(readSessions);
async function readSessions() {
  const regs = await readRegistry();
  const [panes, ttys] = await Promise.all([readPanes(), ttysOf(regs.map((r) => r.pid))]);
  const entries = await Promise.all(regs.map(async (reg) => ({
    reg,
    tr: await readTranscript(transcriptPath(reg.cwd, reg.sessionId)),
    pane: matchPane(panes, ttys.get(reg.pid), store.where(reg.sessionId)?.pane.surface),
    tty: ttys.get(reg.pid),
    usage: await readUsage(transcriptPath(reg.cwd, reg.sessionId)),
  })));
  store.applyRegistry(entries);
  settle();
}

// After anything that may change a session: log what changed, note who left, then answer the waits and
// spawns it settles.
function settle() {
  const view = store.view();
  observer.observe(view, (id) => {
    const w = store.where(id);
    const p = w?.plumbing;
    return { promptUuid: p?.prompt?.uuid, promptAt: p?.prompt?.at, promptText: p?.prompt?.text, queued: p?.queue?.queued, active: w?.target?.active };
  });
  react(view);
  // The view's cwd starts with ~; scopes needs the absolute path, as the transcript's path does.
  void scopes.observe(view.flatMap((a) => {
    const w = store.where(a.id);
    return a.state === "ended" || !w ? [] : [{ id: a.id, cwd: w.cwd, names: [w.plumbing.name ?? "", a.title], promptUuid: w.plumbing.prompt?.uuid }];
  }));
  const roster = view.map((a) => entryFor(LIVE, a));
  departures.observe(roster);
  waiters.settle(view);
  spawns.settle(roster);
}

// ---- Datastar SSE -------------------------------------------------------------

const event = (name: string, lines: string[]) => `event: ${name}\n${lines.map((l) => `data: ${l}\n`).join("")}\n`;
const patchElements = (html: string) => event("datastar-patch-elements", html.split("\n").map((l) => `elements ${l}`));
// Always JSON.stringify: Datastar evaluates a signals payload that isn't valid JSON.
const patchSignals = (signals: Record<string, unknown>) => event("datastar-patch-signals", [`signals ${JSON.stringify(signals)}`]);
const toast = (text: string) => patchSignals({ _toast: JSON.stringify({ text, at: Date.now() }) });

function frame(v: View): string {
  const now = Date.now();
  const agents = v.agents();
  const list = v.todos(agents, now);
  // The page's office canvas reads _state; underscore signals are never sent back to the server.
  const state: PageState = { now, agents, todos: list, settings: v.settings, hooks: v.hooks(), shortcuts };
  return patchElements(renderChips(agents, list, v.settings)) + patchElements(renderTodos(list, agents, now)) + patchElements(renderList(agents, now)) +
    patchSignals({ _state: JSON.stringify(state) });
}

function broadcast() {
  const frames = new Map<View, string>();
  for (const [res, v] of clients) {
    let f = frames.get(v);
    if (f === undefined) frames.set(v, (f = frame(v)));
    res.write(f);
  }
}

// ---- actions ------------------------------------------------------------------

// fromCmux: the click or Enter came from a page inside cmux, such as the Dock, which keeps focus unless released.
async function jump(v: View, id: string, fromCmux = false): Promise<string> {
  const a = v.agents().find((x) => x.id === id);
  if (!a) return "That agent has gone home.";
  if (!v.demo) observer.clicked(a.id);
  v.store.markSeen(a);
  v.store.touch(a.id);
  if (a.source === "demo") return `${a.title} is a demo agent, so there's no pane to jump to.`;
  const target = store.where(id)?.target;
  if (!target) return `Couldn't find a cmux pane for ${a.title}. Is it running in cmux?`;
  try {
    if (fromCmux) await releaseDockFocus();
    await focus(target);
    return `Jumped to ${a.title}.`;
  } catch {
    return "Couldn't reach cmux. Start The AI Crowd from a cmux terminal so it can talk to cmux.";
  }
}

// You start on a todo: a click on it in the page (via todo), or the next-todo key (via next). It becomes the
// active todo, and cmux shows its session when it has one that's still here. The answer leads with the
// action, so the toast tells you what to do before the window has drawn.
async function startOn(v: View, id: string, via: "todo" | "next", fromCmux = false, client = ""): Promise<string> {
  const agents = v.agents();
  const t = v.todos(agents, Date.now()).find((x) => x.id === id && x.order !== null);
  if (!t) return "That todo is done or gone.";
  if (!v.demo) {
    const active = todos.activate(t.id);
    if (active) logTodo(active, "activate", ["activeAt"], via === "next" ? "hotkey" : "page", null);
  }
  const a = t.agentId ? agents.find((x) => x.id === t.agentId && x.state !== "ended") : undefined;
  if (!a) return t.agentId ? `${t.text} · its session ended` : t.text;
  if (!v.demo) events.record({ type: "click", via, agent: a.id, client });
  return `${t.text} · ${await jump(v, a.id, fromCmux)}`;
}

// A click on a done todo in the page puts it back on the list, about where it was. It doesn't start you on it.
function reopen(v: View, id: string): string {
  const t = v.todos(v.agents(), Date.now()).find((x) => x.id === id && x.done);
  if (!t) return "That todo is open or gone.";
  if (!v.demo) changeTodoBy(t.id, { done: false }, "page", null);
  return `Back on your list: ${t.text}`;
}

// POST /api/todos/next, the next-todo key: a hotkey runs it from any app (see the README). It starts you
// on the next todo (nextTodo), the same as a click on it, and says the action where you'll see it with the
// page hidden: a cmux notification on the session's tab, which replaces the one from the last press. A page
// that's open shows it too. It never ticks anything. Presses run one after another, so a double tap can't
// leave two notifications or focus the sessions out of order. app= is the bundle id of the app in front,
// which the hotkey sends: in any app but cmux you're in no session.
let nextNotice: string | null = null;
let pressing: Promise<unknown> = Promise.resolve();
function nextPress(app: string | null): Promise<Reply> {
  const run = pressing.then(() => nextUp(app));
  pressing = run.catch(() => undefined);
  return run;
}
const CMUX_APP = "com.cmuxterm.app";
// The session whose terminal cmux has focused, read now: you may have switched since the last look.
async function sessionInFront(app: string | null): Promise<string | null> {
  if (app !== null && app !== CMUX_APP) return null;
  const surface = (await readPanes()).find((p) => p.active)?.surface;
  return (surface && store.view().find((a) => a.state !== "ended" && store.where(a.id)?.target?.surface === surface)?.id) || null;
}
async function nextUp(app: string | null): Promise<Reply> {
  const live = new Set(store.view().filter((a) => a.state !== "ended").map((a) => a.id));
  const n = nextTodo(todos.list(), await sessionInFront(app), (agent) => live.has(agent));
  const said = n ? await startOn(LIVE, n.todo.id, "next") : "Nothing on your list. Carry on.";
  const title = n ? `To do ${n.place} of ${n.of}` : "Your to-do list";
  const agent = n?.todo.agentId;
  const surface = (agent && store.where(agent)?.target?.surface) || null;
  nextNotice = await notify(title, said, surface, nextNotice);
  for (const [res, v] of clients) if (v === LIVE) res.write(toast(`${title}: ${said}`));
  broadcast();
  return { status: 200, body: { todo: n ? (todos.get(n.todo.id) ?? null) : null, place: n?.place ?? 0, of: n?.of ?? 0, said } };
}

async function fire(v: View, fromCmux = false, client = ""): Promise<string> {
  // By wait time, not view order: a pinned manager sits first without being the oldest fire.
  const oldest = v.agents().filter((a) => a.tier === "urgent").toSorted((x, y) => x.since - y.since)[0];
  if (!v.demo) events.record({ type: "click", via: "fire", agent: oldest?.id ?? null, client });
  if (!oldest) return "No fires. Carry on.";
  return `Putting out the oldest fire. ${await jump(v, oldest.id, fromCmux)}`;
}

async function changeSetting(v: View, key: string, value: string): Promise<string> {
  const s = v.settings;
  if (!applySetting(s, key, value)) return "That setting doesn't exist.";
  if (!v.demo) await saveSettings(s);
  if (key === "muted") return s.muted ? "Sound off. Nobody can reach you down here." : "Sound back on.";
  if (key === "popBubbles") return s.popBubbles ? "Chatter on." : "Chatter off. Only agents that need you will speak up.";
  return "";
}

// The page names itself with a random id per load, so its events can be told apart from another tab's.
const clientOf = (url: URL) => (url.searchParams.get("client") ?? "").slice(0, 64);
const VIAS = ["desk", "row", "todo", "key"] as const;
const isVia = (s: string | null): s is (typeof VIAS)[number] => (VIAS as readonly (string | null)[]).includes(s);
const VIEW_OPS = ["visible", "hidden", "todos-open", "todos-close"] as const;
const isViewOp = (s: string): s is (typeof VIEW_OPS)[number] => (VIEW_OPS as readonly string[]).includes(s);

// ---- the API for programs -------------------------------------------------------

type Reply = { status: number; body: unknown };
const bad = (status: number, error: string): Reply => ({ status, body: { error } });

const entryFor = (v: View, a: ViewAgent) => (v.demo ? rosterEntry(a, undefined) : rosterEntry(a, store.where(a.id), scopes.get(a.id)));
// A session that ended lately, as it last looked, but with its flag as it is now: its todo may have changed since.
const reflag = (g: GoneAgent): GoneAgent => ({ ...g, flag: todos.flagOf(g.id) ?? null });
const goneAgent = (id: string) => { const g = departures.get(id); return g && reflag(g); };

// GET /api/agents: every session, then the ones that ended lately as gone.
// ?state= keeps those in the listed states (flagged: those with an open todo linked), ?topic= those that mention it.
async function listAgents(url: URL): Promise<Reply> {
  const v = viewFor(url);
  let list: Listed[] = [...v.agents().filter((a) => a.state !== "ended").map((a) => entryFor(v, a)), ...(v.demo ? [] : departures.list().map(reflag))];
  const states = url.searchParams.get("state");
  if (states !== null) {
    const parsed = parseStates(states, true);
    if ("error" in parsed) return bad(400, parsed.error);
    list = list.filter((a) => parsed.states.has(a.state) || (parsed.flagged && a.flag !== null));
  }
  const topic = url.searchParams.get("topic")?.trim();
  if (topic) {
    list = await findTopic(list, topic, async (e, re) => (v.demo ? { hits: 0, snippet: "" } : searchTranscript(transcriptPath(e.cwd, e.id), re)));
  }
  return { status: 200, body: { now: Date.now(), agents: list } };
}

// A live session, or one that ended lately.
const listed = (id: string): Listed | undefined => {
  const a = store.view().find((x) => x.id === id);
  return a ? entryFor(LIVE, a) : goneAgent(id);
};

// A request may name a session by its id, its name, or the start of its id (see resolveRef). The live
// sessions come first: a name that fits one finds it, even when a session that ended lately had the
// same name. Only a ref that fits no live session looks among the ones that ended.
const live = (): Listed[] => store.view().filter((a) => a.state !== "ended").map((a) => entryFor(LIVE, a));
const lookup = (ref: string, items: Listed[]) => resolveRef(ref, items, (a) => a.id, (a) => a.name, "session", "GET /api/agents");
function findAgent(ref: string) {
  const f = lookup(ref, live());
  return "found" in f || f.status !== 404 ? f : lookup(ref, [...live(), ...departures.list().map(reflag)]);
}
const findTodo = (ref: string) => resolveRef(ref, todos.list(), (t) => t.id, () => null, "todo", "GET /api/todos");
// A name or prefix that fits several: the answer lists them, so the caller can pick.
const notFound = (f: { status: number; error: string; matches?: (Listed | ListedTodo)[] }): Reply => ({
  status: f.status,
  body: { error: f.error, ...(f.matches && { matches: f.matches.map((m) => ("text" in m ? { id: m.id, text: m.text } : { id: m.id, name: m.name, title: m.title, state: m.state })) }) },
});

// The session that sent a request, when it came from a Claude Code session on this machine (see caller.ts).
function callerOf(req: IncomingMessage): Promise<Caller | null> {
  const pids = new Map<number, { id: string; name: string | null }>();
  for (const a of store.view()) {
    const p = store.where(a.id)?.plumbing;
    if (p?.pid) pids.set(p.pid, { id: a.id, name: p.name ?? null });
  }
  return findCaller(req.socket.remotePort, pids);
}

// GET /api/agents/<id>/last?turns=N: the last N exchanges from the transcript, each prompt and the reply to it.
async function lastReply(ref: string, url: URL): Promise<Reply> {
  const f = findAgent(ref);
  if (!("found" in f)) return notFound(f);
  const a = f.found;
  const n = Number(url.searchParams.get("turns") ?? 1);
  if (!Number.isInteger(n) || n < 1) return bad(400, `turns is a whole number from 1 to ${TURNS_MAX}.`);
  const turns = await readLastTurns(transcriptPath(a.cwd, a.id), Math.min(n, TURNS_MAX));
  if (!turns) return bad(404, `No transcript found for "${a.id}".`);
  return { status: 200, body: { id: a.id, name: a.name, title: a.title, state: a.state, turns } };
}

// GET /api/agents/<id>/prompts: the prompts you typed in a session, oldest first, each with the uuid of
// its transcript record. A session told "Peter said yes" can check the words against the uuid it was given.
// since= keeps those after a time in epoch ms; limit= keeps the newest (default 50). uuid= answers that one
// prompt, or 404 saying what the uuid is instead, such as a message from another session.
async function prompts(ref: string, url: URL): Promise<Reply> {
  const f = findAgent(ref);
  if (!("found" in f)) return notFound(f);
  const a = f.found;
  const q = (k: string) => url.searchParams.get(k);
  const since = q("since") === null ? undefined : Number(q("since"));
  if (since !== undefined && !Number.isFinite(since)) return bad(400, "since is a time in epoch milliseconds.");
  const limit = Number(q("limit") ?? PROMPTS_DEFAULT);
  if (!Number.isInteger(limit) || limit < 1) return bad(400, `limit is a whole number from 1 to ${PROMPTS_MAX}.`);
  const all = await readPrompts(transcriptPath(a.cwd, a.id));
  if (!all) return bad(404, `No transcript found for "${a.id}".`);
  const who = a.name ?? a.title;
  const shown = ({ uuid, at, text, truncated }: (typeof all)[number]) => ({ uuid, at, text, ...(truncated && { truncated }) });
  const uuid = q("uuid");
  if (uuid !== null) {
    const p = all.find((x) => x.uuid === uuid);
    if (!p) return bad(404, `No prompt in "${who}" has the uuid ${uuid}.`);
    const sender = p.source === "peer" ? `another session${p.from ? `, ${p.from}` : ""}` : "a background task";
    if (p.source !== "human") return bad(404, `The uuid ${uuid} in "${who}" is a message from ${sender}, not a prompt you typed.`);
    return { status: 200, body: { id: a.id, name: a.name, title: a.title, prompts: [shown(p)] } };
  }
  const mine = all.filter((p) => p.source === "human" && (since === undefined || (p.at ?? 0) > since));
  const kept = mine.slice(-Math.min(limit, PROMPTS_MAX));
  return { status: 200, body: { id: a.id, name: a.name, title: a.title, more: mine.length > kept.length, prompts: kept.map(shown) } };
}

// The waits open now, so a stop can log them as dropped.
const openWaits = new Map<string, { agent: string; started: number }>();

// GET /api/wait: holds the request until the session reaches a state, leaves, or the time is up.
// Live sessions only: demo agents change on a timer, not on events. A session that ended lately answers gone at once.
// deadline (epoch ms) is the time is up; without it, timeout seconds from now. A caller that retries the same
// request after a restart, with the same after= and deadline=, asks the same question again.
function wait(req: IncomingMessage, url: URL, res: ServerResponse, answer: (r: Reply) => void) {
  const q = (k: string) => url.searchParams.get(k);
  const f = findAgent(q("agent") ?? "");
  if (!("found" in f)) return answer(notFound(f));
  const id = f.found.id;
  const from = store.view().find((a) => a.id === id);
  if (!from) return answer({ status: 200, body: { reason: "gone", state: "gone", waitedMs: 0, agent: goneAgent(id) ?? f.found } });
  const parsed = parseStates(q("until") ?? "");
  if ("error" in parsed) return answer(bad(400, parsed.error));
  const started = Date.now();
  const deadlineParam = q("deadline");
  const timeout = Number(q("timeout") ?? WAIT_DEFAULT_S);
  if (deadlineParam === null && !(timeout > 0)) return answer(bad(400, "timeout is in seconds and must be more than 0."));
  const deadline = Math.min(deadlineParam === null ? started + timeout * 1000 : Number(deadlineParam), started + WAIT_MAX_S * 1000);
  if (!Number.isFinite(deadline)) return answer(bad(400, "deadline is a time in epoch milliseconds."));
  const afterParam = q("after");
  const after = afterParam === "now" ? started : Number(afterParam ?? 0);
  if (!Number.isFinite(after)) return answer(bad(400, "after is a time in epoch milliseconds, or now."));
  // Who waits is looked up alongside, so the lookup never delays an answer. The end is logged after the start.
  const waitId = randomUUID();
  const startLogged = callerOf(req).then((caller) => {
    events.record({ type: "wait.start", wait: waitId, agent: id, until: [...parsed.states], deadline, caller });
  });
  openWaits.set(waitId, { agent: id, started });
  let open = true;
  const end = (reason: "matched" | "gone" | "timeout" | "hung-up") => {
    open = false;
    clearTimeout(timer);
    cancel();
    openWaits.delete(waitId);
    const waitedMs = Date.now() - started;
    startLogged.then(() => events.record({ type: "wait.end", wait: waitId, agent: id, reason, waitedMs }));
    return waitedMs;
  };
  const finish = (reason: "matched" | "gone" | "timeout") => {
    if (!open) return;
    const waitedMs = end(reason);
    const a = listed(id);
    answer({ status: 200, body: { reason, state: a?.state ?? "gone", waitedMs, agent: a ?? null } });
  };
  const timer = setTimeout(() => finish("timeout"), Math.max(0, deadline - Date.now()));
  const cancel = waiters.add({ id, until: parsed.states, after, from, done: (a) => finish(a ? "matched" : "gone") });
  // The caller hung up: forget the wait.
  res.on("close", () => { if (open) end("hung-up"); });
  // Already there: answer now.
  waiters.settle(store.view());
}

// POST /api/spawn {name, cwd}: opens a cmux workspace that runs claude, and answers once the session
// registers. It picks the session id up front, so it waits for that session and no other.
// In a folder Claude Code will ask to trust, it answers 202 at once: the session can't register until
// you answer that prompt, so a todo asks you to, and ticks itself when the session registers.
async function spawn(req: IncomingMessage, url: URL, res: ServerResponse, answer: (r: Reply) => void) {
  let body: { name?: unknown; cwd?: unknown; timeout?: unknown };
  try { body = JSON.parse(await readBody(req)); } catch { return answer(bad(400, `Send JSON: {"name": "...", "cwd": "/path"}.`)); }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) return answer(bad(400, "name is 1 to 100 characters on one line."));
  const cwd = typeof body.cwd === "string" ? body.cwd.replace(/^~(?=\/|$)/, homedir()) : "";
  if (!isAbsolute(cwd) || !(await stat(cwd).then((s) => s.isDirectory(), () => false))) return answer(bad(400, `cwd must be an existing folder, as an absolute path or under ~.`));
  const timeout = Number(url.searchParams.get("timeout") ?? body.timeout ?? SPAWN_DEFAULT_S);
  if (!(timeout > 0)) return answer(bad(400, "timeout is in seconds and must be more than 0."));
  const [trusted, caller] = await Promise.all([folderTrusted(cwd), callerOf(req)]);
  const id = randomUUID();
  // The terminal's shell runs this line, so the name goes in single quotes.
  const command = `claude --session-id ${id} --name '${name.replace(/'/g, `'\\''`)}'`;
  let place: { workspace: string; surface: string };
  try { place = await createWorkspace(name, cwd, command); } catch {
    return answer(bad(503, "Couldn't open a cmux workspace. Start The AI Crowd from a cmux terminal so it can talk to cmux."));
  }
  const spawned = { session: id, name, cwd, workspace: place.workspace, caller };
  events.record({ type: "spawn", op: "start", ...spawned });
  const started = Date.now();

  if (trusted === false) {
    events.record({ type: "spawn", op: "folder-trust", ...spawned });
    // No session to link yet: the session registers only once you answer.
    const todo = makeTodo({ text: short(`Trust: the folder ${cwd.replace(homedir(), "~")} for the new session "${name}"`, 160), agentId: null }, "auto:spawn", caller);
    const cancel = spawns.add({
      id, surface: place.surface,
      done: () => {
        clearTimeout(timer);
        events.record({ type: "spawn", op: "registered", ...spawned });
        if (todo) changeTodoBy(todo.id, { done: true }, "auto:spawn-registered", null);
      },
    });
    const timer = setTimeout(() => { cancel(); events.record({ type: "spawn", op: "timeout", ...spawned }); }, TRUST_WATCH_S * 1000);
    return answer({ status: 202, body: {
      blocked: "folder-trust",
      message: `Claude Code is asking whether to trust ${cwd}. Todo ${todo?.id} asks you to answer it; it ticks itself when the session registers.`,
      sessionId: id, workspace: place.workspace, surface: place.surface, todo,
    } });
  }

  let open = true;
  const cancel = spawns.add({
    id, surface: place.surface,
    done: (a) => {
      open = false;
      clearTimeout(timer);
      events.record({ type: "spawn", op: "registered", ...spawned });
      answer({ status: 201, body: { waitedMs: Date.now() - started, agent: a } });
    },
  });
  const timer = setTimeout(() => {
    open = false;
    cancel();
    events.record({ type: "spawn", op: "timeout", ...spawned });
    answer({ status: 504, body: {
      error: `Claude didn't register within ${timeout} s. Its workspace stays open: look at it for a prompt such as folder trust, or a failed start.`,
      sessionId: id, workspace: place.workspace, surface: place.surface,
    } });
  }, Math.min(timeout, SPAWN_MAX_S) * 1000);
  res.on("close", () => { if (open) { open = false; clearTimeout(timer); cancel(); } });
}

// Every change to the to-do list is logged here, with what made it. Creates and edits go through makeTodo
// and changeTodoBy; startOn logs an activate itself.
function logTodo(t: ListedTodo, op: "create" | "edit" | "tick" | "reopen" | "activate" | "delete", changed: string[], by: By, caller: Caller | null) {
  events.record({ type: "todo", op, todo: t.id, agent: t.agentId, text: t.text, changed, by, caller });
}
function makeTodo(change: TodoChange, by: By, caller: Caller | null): ListedTodo | undefined {
  const t = todos.add(change);
  if (t) logTodo(t, "create", Object.keys(change), by, caller);
  settle();
  broadcast();
  return t;
}
// note: a line for the clear push, when this change clears the list, such as the prompt that ticked it.
function changeTodoBy(id: string, change: TodoChange, by: By, caller: Caller | null, note = ""): ListedTodo | undefined {
  const before = todos.get(id);
  const open = ownOpen();
  const t = todos.update(id, change);
  if (!t || !before) return t;
  const op = change.done === true && !before.done ? "tick" : change.done === false && before.done ? "reopen" : "edit";
  logTodo(t, op, Object.keys(change), by, caller);
  if (open && !ownOpen()) pushClear(t, op, by, caller, note);
  settle();
  broadcast();
  return t;
}

// The to-do list. POST /api/todos adds one, POST /api/todos/<id> changes one (text, agentId, order, done),
// and DELETE /api/todos/<id> removes one. Each answers with the todo. GET /api/todos lists them.
// It answers once the change is on disk.
async function changeTodo(req: IncomingMessage, ref: string | undefined): Promise<Reply> {
  // Who asked, before anything else: a delete then runs from its lookup to the open counts before and
  // after it with nothing awaited, so two at once can't both see the list go clear, and the second
  // delete of one todo gets a 404.
  const caller = await callerOf(req);
  let old: ListedTodo | undefined;
  if (ref !== undefined) {
    const f = findTodo(ref);
    if (!("found" in f)) return notFound(f);
    old = f.found;
  }
  let todo: ListedTodo | undefined;
  if (old && req.method === "DELETE") {
    const open = ownOpen();
    todo = todos.remove(old.id);
    if (todo) logTodo(todo, "delete", [], "api", caller);
    if (todo && open && !ownOpen()) pushClear(todo, "delete", "api", caller);
    settle();
    broadcast();
  } else {
    let body: unknown;
    try { body = JSON.parse(await readBody(req)); } catch { return bad(400, `Send JSON, such as {"text": "...", "agentId": "...", "order": 1}.`); }
    const change = parseTodo(body, old);
    if ("error" in change) return bad(400, change.error);
    const problem = check(change, old);
    if (problem) return problem;
    todo = old ? changeTodoBy(old.id, change, "api", caller) : makeTodo(change, "api", caller);
  }
  await todos.saved();
  return { status: old ? 200 : 201, body: { todo } };
}

// What only the server can check: that the session exists, and that a done todo isn't given a place.
// A session named by its name or an id prefix is stored by its id.
function check(c: TodoChange, old: ListedTodo | undefined): Reply | undefined {
  if (c.agentId) {
    const f = findAgent(c.agentId);
    if (!("found" in f)) return notFound({ ...f, status: 400, error: `agentId: ${f.error}` });
    c.agentId = f.found.id;
  }
  if (c.order !== undefined && (c.done ?? old?.done)) return bad(400, `A done todo has no order. Send "done": false with it to reopen it.`);
  return undefined;
}

// ---- what the server does on its own -------------------------------------------

// After each look at the office: tick the dialog todos of sessions that stopped asking, ended included,
// and the todo you started on while one asked, unless it ended instead of being answered. Tick the active
// todo when you type in its session, make todos of asks that outlast the grace period, and tell the pushTo
// session of each session with your todos that sat finished past it. It reads the events the look logged, so a restart
// picks up where it left off: the first look after one logs what changed while the server was down. A todo
// change it makes looks again, so it never runs inside itself.
let reacted = events.last();
// When each session last had an idle push, from the log at startup, so a restart doesn't push one again.
const idled = new Map(events.query({ types: new Set(["push"]), limit: Infinity }).events.flatMap((e) => (e.type === "push" && e.reason === "idle" && e.agent ? [[e.agent, e.at] as const] : [])));
let reacting = false;
function react(view: ViewAgent[]) {
  if (reacting) return;
  reacting = true;
  try {
    const fresh = events.query({ after: reacted, limit: Infinity }).events;
    reacted = events.last();
    for (const e of fresh) {
      if (e.type === "dialog.close") {
        // Its dialog todos, even when the session ended, since nothing is left to answer, and the todo you
        // started on while it asked, unless the session ended instead.
        const asked = e.at - e.ms;
        for (const t of todos.list()) {
          if (t.order === null || t.agentId !== e.agent) continue;
          if (t.kind === "dialog" || (e.to !== "ended" && t.activeAt !== null && t.activeAt >= asked)) changeTodoBy(t.id, { done: true }, "auto:state-left", null);
        }
      } else if (e.type === "human-turn") {
        // A prompt you typed in the active todo's session, after you started on it, answers it. When the tick
        // clears the list, the clear push carries the prompt, since a prompt that only asks something ticks it too.
        const typed = e.typedAt ?? e.at;
        const t = todos.list().find((x) => x.order !== null && x.activeAt !== null && x.agentId === e.agent && x.kind !== "external");
        if (!t || t.activeAt === null || t.activeAt >= typed) continue;
        changeTodoBy(t.id, { done: true }, "auto:human-turn", null, `The prompt that ticked it: "${short(e.text.replace(/\s+/g, " "), 300)}"`);
      }
    }
    const madeSince = (agent: string, at: number) =>
      events.query({ types: new Set(["todo"]), agent, since: at - 1, limit: Infinity }).events.some((x) => x.type === "todo" && x.op === "create" && x.by === "auto:dialog");
    for (const { agent, dialog } of dueDialogs(Date.now(), settings.dialogGraceS * 1000, observer.openDialogs(), view, todos.list(), madeSince)) {
      const t = makeTodo(dialogTodo(agent, dialog), "auto:dialog", null);
      if (!t) continue;
      push("dialog", agent.id, t.id,
        `"${agent.title}" has been asking for ${took(Date.now() - dialog.at)}: ${short(dialog.ask.replace(/\s+/g, " "), 300)}\n` +
        `Added "${t.text}" (${t.id.slice(0, 8)}) by ${BY_WORDS["auto:dialog"]} [auto:dialog]. It ticks itself when the session stops asking.`);
    }
    // A session linked to one of your todos that sat finished past the grace period, once per finished turn.
    // The grace lets a helper's result land, and a turn you answer at once says nothing. Only todos from
    // before the turn ended count, unchanged since, so a todo the pushTo session adds, links or reopens for it
    // on hearing of it says nothing.
    const target = pushTarget()?.id;
    const mine = todos.list().filter((t) => t.order !== null && t.kind !== "external");
    for (const a of view) {
      if (a.state !== "review" || a.manager || a.id === target || (idled.get(a.id) ?? 0) >= a.since || Date.now() - a.since < settings.dialogGraceS * 1000) continue;
      const linked = mine.filter((t) => t.agentId === a.id && t.updatedAt <= a.since);
      if (!linked.length) continue;
      idled.set(a.id, Date.now());
      push("idle", a.id, linked[0]?.id ?? null, idleText(a, linked));
    }
  } finally {
    reacting = false;
  }
}

// The session pushes go to, when pushTo names one that's running. One that ended doesn't count.
function pushTarget(): Listed | undefined {
  if (!settings.pushTo) return undefined;
  const f = lookup(settings.pushTo, live());
  return "found" in f ? f.found : undefined;
}

// Tells the pushTo session something through cmux, which delivers it through that session's hooks, so it
// never reads as a prompt you typed. Every push ends with the open list as it stands, so the session needn't
// fetch it. Each push is logged, with what went wrong when it fails.
async function push(reason: "dialog" | "idle" | "clear", agent: string | null, todo: string | null, text: string) {
  const to = settings.pushTo;
  if (!to) return;
  const message = `${text}\n\n${openList()}`;
  const target = pushTarget();
  const pane = target && store.where(target.id)?.target;
  const error = !target ? `No running session matches pushTo "${to}".` : !pane ? `${to} isn't in a cmux pane the server can find.` : await agentMessage(pane.surface, "The AI Crowd", message);
  events.record({ type: "push", reason, agent, todo, to, ok: !error, error });
}

// Your open todos, not counting waits on other people: those aren't yours to do.
const ownOpen = () => todos.list().filter((t) => t.order !== null && t.kind !== "external").length;

// One todo in a push's open list: its place, text and id, then its session, or who you wait on.
function openLine(t: ListedTodo): string {
  const a = t.agentId ? store.view().find((x) => x.id === t.agentId && x.state !== "ended") : undefined;
  const where = a ? `→ ${a.title}` : t.agentId ? "its session ended" : "no session";
  return `${t.kind === "external" ? "-" : `#${t.order}`} ${t.text} (${t.id.slice(0, 8)}) ${t.kind === "external" && t.waitingOn ? `waiting on ${t.waitingOn.who}` : where}${t.activeAt !== null ? ", active" : ""}`;
}

// The open list for the end of a push: your todos in order, with the active one and each one's session, then
// the waits on other people.
function openList(): string {
  const open = todos.list().filter((t) => t.order !== null);
  const mine = open.filter((t) => t.kind !== "external");
  const waits = open.filter((t) => t.kind === "external");
  return [`Open now: ${mine.length || "none"}`, ...mine.map(openLine), ...(waits.length ? [`Waiting on others: ${waits.length}`, ...waits.map(openLine)] : [])].join("\n");
}

// An idle push: the session's name and the first line of its reply, the last "Needed from you:" line when it
// has one, the shells still running there, which it may wait on, and its todos.
function idleText(a: ViewAgent, linked: ListedTodo[]): string {
  const needed = [...(store.where(a.id)?.reply ?? "").matchAll(/^[\s>#*_-]*needed from you[*_ \t]*:[*_ \t]*(.*?)[*_ \t]*$/gim)].map((m) => m[1]).findLast(Boolean);
  return [
    `"${a.title}" finished its turn [idle]: "${a.detail}"`,
    ...(needed ? [`Needed from you: ${short(needed, 300)}`] : []),
    ...(a.shells?.length ? [`Still running there: ${a.shells.map((x) => x.label).join("; ")}`] : []),
    `${linked.length === 1 ? "Its todo" : "Its todos"}: ${linked.map((t) => `#${t.order} ${t.text} (${t.id.slice(0, 8)})`).join("; ")}`,
  ].join("\n");
}

// What changed a todo, in words, with the rule in brackets for a reader that matches on it.
const BY_WORDS: Record<By, string> = {
  page: "a click in the page", api: "a program through the API", hotkey: "the next-todo key", "auto:spawn": "a spawn",
  "auto:spawn-registered": "its spawned session starting", "auto:dialog": "an ask outlasting the grace period",
  "auto:state-left": "its session no longer asking", "auto:human-turn": "your prompt in its session",
};

// When your last open todo goes (a tick, a delete, or an edit that makes it a wait on someone), the pushTo
// session hears which it was and what took it off, so it can fill the list again or tell you it's clear.
// Only the change from some to none counts: an empty list at startup says nothing, and anything that puts
// one of your own todos back on the list arms it again. Not when the pushTo session made the change
// itself, since it knows.
function pushClear(t: ListedTodo, op: "tick" | "delete" | "edit" | "reopen", by: By, caller: Caller | null, note = "") {
  if (caller?.agent && caller.agent === pushTarget()?.id) return;
  const waits = todos.list().filter((x) => x.order !== null && x.kind === "external").length;
  push("clear", t.agentId, t.id,
    `Your to-do list is clear. The last todo, "${t.text}" (${t.id.slice(0, 8)}), was ${op === "tick" ? "ticked" : op === "delete" ? "deleted" : "changed"} by ${by === "api" && caller?.name ? `${caller.name} through the API` : BY_WORDS[by]} [${by}].` +
    (waits ? ` ${waits === 1 ? "1 wait on other people is" : `${waits} waits on other people are`} still open.` : "") + (note && `\n${note}`));
}

// GET /api/agents/<id>/inbox: whether a session can read a message now, and how many wait for it. The
// transcript's queue holds messages typed or sent while it works; cmux holds its own agent messages.
async function inbox(ref: string): Promise<Reply> {
  const f = findAgent(ref);
  if (!("found" in f)) return notFound(f);
  const a = f.found;
  const w = store.where(a.id);
  const transcript = w?.plumbing?.queue ? { queued: w.plumbing.queue.queued, oldestAt: w.plumbing.queue.oldestAt ?? null } : null;
  const cmux = w?.target ? await heldMessages(w.target.surface) : null;
  return { status: 200, body: {
    id: a.id, name: a.name, state: a.state, since: a.since, blocked: URGENT.has(a.state as State),
    queued: (transcript?.queued ?? 0) + (cmux?.queued ?? 0), transcript, cmux,
  } };
}

// GET /api/feed?after=<seq>: what happened since an earlier answer's next (or since= a time in epoch ms),
// one line each, with your prompts folded (see feed.ts). Answers next, the cursor for the following call,
// and more: true when it stopped short and an immediate call gets the rest.
function feed(url: URL): Reply {
  const num = (k: string) => (url.searchParams.get(k) === null ? undefined : Number(url.searchParams.get(k)));
  const after = num("after"), since = num("since");
  if ([after, since].some((n) => n !== undefined && !Number.isFinite(n))) return bad(400, "after is the next from an earlier answer, and since is a time in epoch milliseconds.");
  const all = events.query({ types: new Set(FEED_TYPES), after, since, limit: Infinity }).events;
  const read = all.slice(0, FEED_EVENTS_MAX);
  const names = new Map<string, string>();
  for (const e of events.query({ types: new Set(["session"]), limit: Infinity }).events) if (e.type === "session") names.set(e.agent, e.title);
  for (const a of [...live(), ...departures.list()]) names.set(a.id, a.name ?? a.title);
  const managers = new Set(store.view().filter((a) => a.manager).map((a) => a.id));
  const items = feedItems(read, (id) => names.get(id) ?? null, settings.feedCollapseMin * 60_000, (id) => managers.has(id));
  return { status: 200, body: { now: Date.now(), next: read.at(-1)?.seq ?? after ?? events.last(), more: all.length > read.length, items } };
}

// GET /api/events: the events log, oldest first. type= keeps those types (comma-separated), agent= one
// session's (a name or prefix works for a session listed now; any other value is taken as an id),
// since= those after a time in epoch ms, after= those after a seq from an earlier answer's last.
function listEvents(url: URL): Reply {
  const q = (k: string) => url.searchParams.get(k);
  const types = q("type")?.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = types?.find((t) => !(EVENT_TYPES as readonly string[]).includes(t));
  if (unknown) return bad(400, `Unknown event type "${unknown}". Use ${EVENT_TYPES.join(", ")}.`);
  const ref = q("agent");
  let agent: string | undefined;
  if (ref) {
    const f = findAgent(ref);
    if ("found" in f) agent = f.found.id;
    else if (f.status === 409) return notFound(f);
    else agent = ref;
  }
  const num = (k: string) => (q(k) === null ? undefined : Number(q(k)));
  const since = num("since"), after = num("after"), limit = num("limit") ?? EVENTS_DEFAULT;
  if ([since, after].some((n) => n !== undefined && !Number.isFinite(n))) return bad(400, "since is epoch milliseconds, and after is a seq from an earlier answer.");
  if (!Number.isInteger(limit) || limit < 1) return bad(400, `limit is a whole number from 1 to ${EVENTS_MAX}.`);
  const { events: list, more } = events.query({ types: types && new Set(types), agent, since, after, limit: Math.min(limit, EVENTS_MAX) });
  return { status: 200, body: { now: Date.now(), last: events.last(), more, events: list } };
}

// A program on this machine sends Host 127.0.0.1 or localhost. Anything else is a web page that
// pointed its own domain at this machine (DNS rebinding), and these answers carry transcript text.
const localHost = (req: IncomingMessage) => req.headers.host === `${HOST}:${PORT}` || req.headers.host === `localhost:${PORT}`;

function sendJson(res: ServerResponse, r: Reply) {
  res.writeHead(r.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(`${JSON.stringify(r.body, null, 2)}\n`);
}

// ---- http ---------------------------------------------------------------------

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Browsers send Origin on every POST. Hooks come from curl, which sends none.
const fromPage = (req: IncomingMessage) => req.headers.origin === `http://${HOST}:${PORT}` || req.headers.origin === `http://localhost:${PORT}`;

function serve(res: ServerResponse, type: string, body: string | Buffer) {
  res.writeHead(200, { "content-type": type, "content-security-policy": CSP, "cache-control": "no-cache" });
  res.end(body);
}

function sendToast(res: ServerResponse, text: string) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.end(text ? toast(text) : "");
}

// Requests wait for the first registry read, so a wait retried across a restart finds its session.
const ready = Promise.withResolvers<void>();

const server = createServer(async (req, res) => {
  await ready.promise;
  const url = new URL(req.url ?? "/", `http://${HOST}`);
  const path = url.pathname;
  try {
    if (req.method === "GET" && (path === "/" || path === "/demo")) return serve(res, "text/html; charset=utf-8", await readFile(new URL("index.html", WEB)));
    // The page's script is TypeScript. Node blanks out the types, as it does for the server's own
    // .ts files, so line and column numbers in the browser's devtools match office.ts.
    if (req.method === "GET" && path === "/office.js") {
      return serve(res, "text/javascript; charset=utf-8", stripTypeScriptTypes(await readFile(new URL("office.ts", WEB), "utf8")));
    }

    if (req.method === "GET" && path === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const v = viewFor(url);
      clients.set(res, v);
      res.write(frame(v));
      const client = clientOf(url);
      if (!v.demo) events.record({ type: "view", op: "connect", client });
      req.on("close", () => {
        clients.delete(res);
        if (!v.demo) events.record({ type: "view", op: "disconnect", client });
      });
      return;
    }

    if (req.method === "POST" && path === "/api/hook") {
      if (req.headers.origin) { res.writeHead(403).end(); return; }
      const e: HookEvent = JSON.parse(await readBody(req));
      const header = (h: string) => (typeof req.headers[h] === "string" ? (req.headers[h] as string) : "") || undefined;
      store.applyHook(e, { surface: header("x-cmux-surface"), workspace: header("x-cmux-workspace") });
      res.writeHead(204).end();
      settle();
      broadcast();
      // A new session: read the registry now rather than in up to 2 s, so a spawn answers sooner.
      if (e.hook_event_name === "SessionStart") pollRegistry();
      return;
    }

    const last = path.match(/^\/api\/agents\/([^/]+)\/(last|inbox|prompts)$/);
    if (req.method === "GET" && (path === "/api/agents" || path === "/api/wait" || path === "/api/events" || path === "/api/feed" || last)) {
      if (!localHost(req)) { res.writeHead(403).end(); return; }
      if (last?.[1]) {
        const ref = decodeURIComponent(last[1]);
        return sendJson(res, last[2] === "inbox" ? await inbox(ref) : last[2] === "prompts" ? await prompts(ref, url) : await lastReply(ref, url));
      }
      if (path === "/api/agents") return sendJson(res, await listAgents(url));
      if (path === "/api/events") return sendJson(res, listEvents(url));
      if (path === "/api/feed") return sendJson(res, feed(url));
      return wait(req, url, res, (r) => sendJson(res, r));
    }

    // The to-do list. A manager writes it, so a web page, which always sends Origin, may not.
    const todo = path.match(/^\/api\/todos(?:\/([^/]+))?$/);
    if (todo) {
      if (!localHost(req)) { res.writeHead(403).end(); return; }
      if (req.method === "GET" && !todo[1]) return sendJson(res, { status: 200, body: { now: Date.now(), todos: todos.list() } });
      const id = todo[1] === undefined ? undefined : decodeURIComponent(todo[1]);
      if (id === "next" && req.method === "POST" && !req.headers.origin) return sendJson(res, await nextPress(url.searchParams.get("app")));
      if (req.headers.origin || !(req.method === "POST" || (req.method === "DELETE" && id))) { res.writeHead(req.headers.origin ? 403 : 405).end(); return; }
      return sendJson(res, await changeTodo(req, id));
    }

    // The one endpoint that changes something outside this server. Browsers send Origin on every POST,
    // so a request with one is a web page, which may not spawn sessions.
    if (req.method === "POST" && path === "/api/spawn") {
      if (!localHost(req) || req.headers.origin) { res.writeHead(403).end(); return; }
      return spawn(req, url, res, (r) => sendJson(res, r));
    }

    if (req.method === "POST" && path.startsWith("/api/")) {
      if (!fromPage(req)) { res.writeHead(403).end(); return; }
      await readBody(req); // Datastar sends the page's signals; nothing here needs them
      const [, , action, a, b] = path.split("/").map(decodeURIComponent);
      let text = "";
      const v = viewFor(url);
      const fromCmux = url.searchParams.get("from") === "cmux";
      const client = clientOf(url);
      const via = url.searchParams.get("via");
      if (action === "start" && a) text = await startOn(v, a, "todo", fromCmux, client);
      else if (action === "reopen" && a) text = reopen(v, a);
      else if (action === "jump" && a) {
        if (!v.demo) events.record({ type: "click", via: isVia(via) ? via : "desk", agent: a, client });
        text = await jump(v, a, fromCmux);
      } else if (action === "fire") text = await fire(v, fromCmux, client);
      else if (action === "view" && a && isViewOp(a)) { if (!v.demo) events.record({ type: "view", op: a, client }); }
      else if (action === "settings" && a && b) text = await changeSetting(v, a, b);
      else { res.writeHead(404).end(); return; }
      sendToast(res, text);
      broadcast();
      return;
    }

    res.writeHead(404).end();
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});

// The port comes before the first line in the events log. A second server started on the same config
// stops here, so two servers never number events in one log.
try {
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(PORT, HOST, resolve); });
} catch (err) {
  console.error(`Couldn't listen on ${HOST}:${PORT}. Is The AI Crowd already running?`, err);
  process.exit(1);
}
events.record({ type: "server", op: "start", pid: process.pid });
await pollRegistry();
ready.resolve();
// The tests wait for this first line to know the server is up.
console.log(`The AI Crowd is in the basement: http://localhost:${PORT}`);
console.log(`Settings: ${CONFIG_PATH}`);

const refreshShortcuts = async () => { shortcuts = await readShortcuts(); };
refreshShortcuts();
setInterval(refreshShortcuts, 30_000);
setInterval(pollRegistry, 2000);
setInterval(broadcast, 1000);

// On a stop, the waits still open are logged as dropped: their callers get no answer. A caller that
// retries (see the README) asks again once the server is back.
// Ctrl-C under npm reaches this process twice: once from the terminal, once passed on by npm.
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const [id, w] of openWaits) events.record({ type: "wait.end", wait: id, agent: w.agent, reason: "dropped", waitedMs: Date.now() - w.started });
  events.record({ type: "server", op: "stop", pid: process.pid });
  events.written().then(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
