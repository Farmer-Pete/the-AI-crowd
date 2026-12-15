// Keeps every live Claude Code session and works out what each one needs from you.
// Two sources feed it: hook events from the plugin (exact), and the session registry
// plus transcript tail (a guess, used for sessions that have sent no hook events).

import { basename } from "node:path";
import { homedir } from "node:os";
import type { Activity, Agent, Flag, State, Team, Tier, ViewAgent } from "./types.ts";
import { describeTool, firstLine, short, type Rec, type Task, type Transcript } from "./transcript.ts";
import type { RegistryEntry } from "./registry.ts";
import type { PaneInfo } from "./cmux.ts";
import type { Usage } from "./usage.ts";

// A Finished session falls asleep 30 minutes after you've seen it,
export const ASLEEP_AFTER_MS = 30 * 60_000;
// or 2 hours after it finished if you never looked. Live sessions only: the demo's Finished desk stays put.
export const UNSEEN_ASLEEP_AFTER_MS = 2 * 60 * 60_000;
// A hooked session missing from the registry for this long is treated as gone.
const HOOK_GRACE_MS = 10_000;

export type HookEvent = {
  hook_event_name: string;
  session_id: string;
  cwd?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_input?: Rec;
  notification_type?: string;
  message?: string;
  last_assistant_message?: string;
  error?: string;
  agent_id?: string;
  agent_type?: string;
};

// Where the session runs in cmux, when a hook reported it.
export type Pane = { surface?: string; workspace?: string };

// What another program needs to reach a session, from the registry, ps, and the transcript.
// name is Claude Code's name for the session, the address other sessions send messages to.
export type Plumbing = { name?: string; pid?: number; tty?: string; socket?: string; model?: string; branch?: string; usage?: Usage };

type Session = Agent & {
  cwdAbs: string;
  hooked: boolean;
  lastHookAt: number;
  pane: Pane;
  target?: PaneInfo;
  plumbing: Plumbing;
  helperTypes: Map<string, string>;
  awaiting: Task[]; // helpers it waits on, from the transcript
};

export const URGENT = new Set<State>(["permission", "question", "error", "waiting"]);
const TIER_ORDER: Record<Tier, number> = { urgent: 0, review: 1, quiet: 2 };
const LABEL: Record<State, string> = {
  working: "Working", background: "Waiting on helpers", permission: "Needs permission", question: "Asked you", error: "Errored",
  waiting: "Needs you", review: "Finished", idle: "Asleep", ended: "Left",
};
// The tag in front of the detail line, since the line means something different in each state.
const DETAIL_LABEL: Record<State, string> = {
  working: "Now", background: "Awaits", permission: "Asks", question: "Asks", waiting: "Asks", error: "Error", review: "Result", idle: "Last", ended: "",
};

const tilde = (p: string) => p.replace(homedir(), "~");

// A manager is a session you named for the job: "Manager", "Team manager", "Managers", "mgr".
// Only names you picked count (a /rename or a renamed cmux workspace). An AI title such as
// "Fix the session manager" describes the work, not the role, so it never makes a manager.
const MANAGER_NAME = /\b(managers?|mgr)\b/i;

export function createStore(clock: () => number = Date.now) {
  const sessions = new Map<string, Session>();
  const seen = new Map<string, { since: number; at: number }>();
  const touched = new Map<string, number>(); // id -> when you last prompted it or jumped to it
  // id -> a manager's flag. Kept apart from the session, so a state change or a session that
  // leaves and comes back keeps it. The server drops it once the session is gone for good (keepFlags).
  const flags = new Map<string, Flag>();
  let hooksSeen = false;

  function session(id: string, cwd: string): Session {
    let s = sessions.get(id);
    if (!s) {
      s = {
        id, source: "live", title: "", project: basename(cwd), cwd: tilde(cwd), cwdAbs: cwd,
        state: "idle", since: clock(), detail: "", helpers: [],
        hooked: false, lastHookAt: 0, pane: {}, plumbing: {}, helperTypes: new Map(), awaiting: [],
      };
      sessions.set(id, s);
    }
    return s;
  }

  // The wait clock restarts only when the state changes, not when the detail line does.
  function set(s: Session, state: State, detail: string, since = clock()) {
    if (s.state !== state) s.since = since;
    s.state = state;
    s.detail = detail;
  }

  function applyHook(e: HookEvent, pane: Pane = {}) {
    if (!e?.session_id || !e.hook_event_name) return;
    hooksSeen = true;
    if (e.hook_event_name === "SessionEnd") { sessions.delete(e.session_id); return; }
    const s = session(e.session_id, e.cwd ?? "");
    s.hooked = true;
    s.lastHookAt = clock();
    if (pane.surface) s.pane = pane;
    const tool = () => describeTool(e.tool_name ?? "", e.tool_input ?? {}, e.cwd ?? s.cwdAbs);
    switch (e.hook_event_name) {
      case "SessionStart": set(s, "idle", "Ready for a prompt"); break;
      case "UserPromptSubmit": set(s, "working", "Thinking"); touched.set(s.id, clock()); break;
      case "PreToolUse": set(s, e.tool_name === "AskUserQuestion" ? "question" : "working", tool()); break;
      case "PostToolUse": set(s, "working", tool()); break;
      case "PermissionRequest": set(s, "permission", `${tool()}?`); break;
      case "Notification":
        if (e.notification_type === "permission_prompt" && s.state !== "permission") set(s, "permission", short(e.message ?? "Needs your permission"));
        if (e.notification_type === "elicitation_dialog" || e.notification_type === "agent_needs_input") set(s, "question", short(e.message ?? "Asking you something"));
        break; // idle_prompt changes nothing: Stop already marked the turn finished
      case "Stop": set(s, "review", firstLine(e.last_assistant_message) || "Finished a turn"); s.helperTypes.clear(); break;
      case "StopFailure": set(s, "error", `API error: ${e.error ?? "unknown"}. The turn stopped.`); break;
      case "SubagentStart": if (e.agent_id) s.helperTypes.set(e.agent_id, e.agent_type || "helper"); break;
      case "SubagentStop": if (e.agent_id) s.helperTypes.delete(e.agent_id); break;
    }
  }

  // Without hooks, the registry status plus the transcript tail is the best guess.
  function infer(s: Session, reg: RegistryEntry, tr: Transcript) {
    const at = reg.statusUpdatedAt;
    if (reg.status === "busy") set(s, "working", tr.tool ? describeTool(tr.tool.name, tr.tool.input, reg.cwd) : "Thinking", at);
    else if (reg.status === "waiting" && tr.tool?.pending) {
      // A tool call with no result yet is waiting on a prompt: a question if it's AskUserQuestion.
      const ask = tr.tool.name === "AskUserQuestion";
      const what = describeTool(tr.tool.name, tr.tool.input, reg.cwd);
      set(s, ask ? "question" : "permission", ask ? what : `${what}?`, at);
    } else if (reg.status === "waiting") set(s, "waiting", "Waiting on you", at);
    // "idle" and "shell" both mean the turn ended. "shell" adds a background shell, which may be a server
    // nobody waits on, so it doesn't count as background work.
    else if (reg.status === "idle" || reg.status === "shell") set(s, "review", firstLine(tr.lastText) || "Finished a turn", at);
    else set(s, "idle", firstLine(tr.lastText), at);
  }

  // Claude Code names a session once, early on. A name someone picked says better what the session
  // works on now: a renamed cmux workspace (its title differs from the terminal's own title), then /rename.
  function applyRegistry(entries: { reg: RegistryEntry; tr: Transcript; pane?: PaneInfo; tty?: string; usage?: Usage }[]) {
    const ids = new Set(entries.map((e) => e.reg.sessionId));
    for (const { reg, tr, pane, tty, usage } of entries) {
      const s = session(reg.sessionId, reg.cwd);
      s.cwdAbs = reg.cwd;
      s.cwd = tilde(reg.cwd);
      s.project = basename(reg.cwd);
      const renamed = pane && pane.workspaceTitle && pane.workspaceTitle !== pane.surfaceTitle ? pane : undefined;
      const userNamed = reg.userNamed ? reg.name : "";
      s.title = renamed?.workspaceTitle || userNamed || tr.title || reg.name || s.project;
      s.manager = [renamed?.workspaceTitle, userNamed].some((n) => n && MANAGER_NAME.test(n));
      s.touchedAt = tr.promptAt;
      s.about = renamed?.description || undefined;
      s.target = pane;
      s.plumbing = { name: reg.name || undefined, pid: reg.pid, tty, socket: reg.socket, model: tr.model, branch: tr.branch, usage };
      s.awaiting = awaited(tr, reg);
      // Only while the registry says a shell runs, and only shells from this process.
      s.shells = reg.status === "shell"
        ? (tr.shells ?? []).filter((t) => t.at >= (reg.startedAt ?? 0)).map(({ id, label }) => ({ id, label }))
        : [];
      if (!s.hooked) infer(s, reg, tr);
    }
    for (const [id, s] of sessions) if (!ids.has(id) && clock() - s.lastHookAt > HOOK_GRACE_MS) sessions.delete(id);
  }

  function decorate(a: Agent): ViewAgent {
    const mark = seen.get(a.id);
    const seenAt = a.state === "review" && mark?.since === a.since ? mark.at : undefined;
    const seenIt = seenAt !== undefined;
    const asleep = seenIt
      ? clock() - seenAt >= ASLEEP_AFTER_MS
      : a.state === "review" && a.source === "live" && clock() - a.since >= UNSEEN_ASLEEP_AFTER_MS;
    const state: State = asleep ? "idle" : a.state;
    const tier: Tier = URGENT.has(state) ? "urgent" : state === "review" && !seenIt ? "review" : "quiet";
    const activity: Activity = tier === "urgent" ? "needs-you" : state === "working" ? "working" : state === "background" ? "helpers" : "idle";
    const label = state === "review" && seenIt ? "Seen" : LABEL[state];
    const touchedAt = Math.max(touched.get(a.id) ?? 0, a.touchedAt ?? 0) || undefined;
    // Running shells only matter on a Finished desk, where you'd ask whether it waits on one.
    const shells = state === "review" ? a.shells : undefined;
    const flag = flags.get(a.id) ?? a.flag;
    return { ...a, state, tier, activity, label, detailLabel: DETAIL_LABEL[state], touchedAt, shells, flag };
  }

  // Managers first, pinned, each with a count of how the others are doing.
  // Then the sessions a manager flagged for you, by rank. Then everyone else, urgent first, then longest waiting first.
  function view(demo: Agent[] = []): ViewAgent[] {
    const live: Agent[] = [...sessions.values()].map(({ cwdAbs, hooked, lastHookAt, pane, target, plumbing, helperTypes, awaiting, ...a }) => {
      const title = a.title || a.project;
      // A finished turn with helpers still out waits on them, not on you.
      if (a.state === "review" && awaiting.length) {
        const helpers = awaiting.map(({ id, label }) => ({ id, label }));
        return { ...a, title, state: "background" as const, detail: waitLine(helpers), helpers };
      }
      return { ...a, title, helpers: [...helperTypes].map(([id, label]) => ({ id, label })) };
    });
    const all = [...demo, ...live];
    for (const marks of [seen, touched]) for (const id of marks.keys()) if (!all.some((a) => a.id === id)) marks.delete(id);
    const out = all.map(decorate).toSorted((x, y) =>
      Number(Boolean(y.manager)) - Number(Boolean(x.manager)) || byFlag(x.flag, y.flag) || TIER_ORDER[x.tier] - TIER_ORDER[y.tier] || x.since - y.since);
    const team: Team = { "needs-you": 0, working: 0, helpers: 0, idle: 0 };
    for (const a of out) if (!a.manager && a.state !== "ended") team[a.activity]++;
    return out.map((a) => (a.manager ? { ...a, team } : a));
  }

  // Looking at a Finished agent moves it out of Review.
  function markSeen(a: Agent) {
    if (a.state === "review") seen.set(a.id, { since: a.since, at: clock() });
  }

  // You jumped to it: it counts as your latest interaction.
  const touch = (id: string) => { touched.set(id, clock()); };

  // Sets or updates a flag. An update keeps flaggedAt, so it keeps its place among equal ranks.
  function setFlag(id: string, rank: number, reason: string): Flag {
    const flag = { rank, reason, flaggedAt: flags.get(id)?.flaggedAt ?? clock() };
    flags.set(id, flag);
    return flag;
  }
  const clearFlag = (id: string) => { flags.delete(id); };
  const flagOf = (id: string) => flags.get(id);
  // Drops the flags of sessions that are no longer live or lately gone.
  const keepFlags = (keep: (id: string) => boolean) => { for (const id of flags.keys()) if (!keep(id)) flags.delete(id); };

  const where = (id: string) => {
    const s = sessions.get(id);
    return s && { pane: s.pane, target: s.target, plumbing: s.plumbing, cwd: s.cwdAbs };
  };

  return { applyHook, applyRegistry, view, markSeen, touch, where, setFlag, clearFlag, flagOf, keepFlags, hooksSeen: () => hooksSeen };
}

// Flagged sessions before the rest, the lowest rank first, then the one flagged first.
function byFlag(x: Flag | undefined, y: Flag | undefined): number {
  if (!x || !y) return Number(Boolean(y)) - Number(Boolean(x));
  return x.rank - y.rank || x.flaggedAt - y.flaggedAt;
}

// The helpers a session waits on. When unsure it leaves one out, so the desk shows Finished and you
// look: only helpers from this process, and none after a turn that ends in a question.
function awaited(tr: Transcript, reg: RegistryEntry): Task[] {
  if (tr.lastText.trim().endsWith("?")) return [];
  return (tr.tasks ?? []).filter((t) => t.at >= (reg.startedAt ?? 0));
}

// "2 helpers: Review the retry design, Audit the webhook tests"
function waitLine(helpers: { label: string }[]): string {
  return short(`${helpers.length} ${helpers.length === 1 ? "helper" : "helpers"}: ${helpers.map((h) => h.label).join(", ")}`, 140);
}

export type Store = ReturnType<typeof createStore>;
