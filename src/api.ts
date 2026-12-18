// The JSON API for programs, such as a manager session that watches the others.
// GET /api/agents lists the sessions with what it takes to reach each one, and can search them by topic.
// GET /api/wait answers when a session reaches a state. See the README for the parameters.

import type { PaneInfo, SurfaceInfo } from "./cmux.ts";
import { URGENT, type Pane, type Plumbing } from "./store.ts";
import type { Scope } from "./scope.ts";
import type { TopicHits } from "./transcript.ts";
import type { Flag, State, ViewAgent } from "./types.ts";

// A session that ended lately is listed as gone (see createDepartures).
type ListedState = State | "gone";
const STATES: readonly ListedState[] = ["working", "background", "permission", "question", "error", "review", "idle", "waiting", "ended", "gone"];
const isState = (s: string): s is ListedState => (STATES as readonly string[]).includes(s);

// Where the topic came up: in one of the session's names, its folder, its branch, or its transcript.
type TopicMatch = TopicHits & { in: string[] };

// cmux ids and refs: cmux commands take either. Missing parts are null.
// surfaces: the other tabs in the session's workspace, such as a browser with its URL.
type CmuxPlace = {
  window: string | null; workspace: string | null; workspaceRef: string | null; surface: string | null; surfaceRef: string | null;
  surfaces: SurfaceInfo[];
};

// One session in the roster: what the page shows, plus how to reach it and how much room it has left.
// cwd is the absolute path. The rest is null when unknown, as for a demo agent or a session outside cmux.
// flag is null when no open todo is linked to it. scope says whether it's team work (see scope.ts), and
// scopeReason what decided it; both are null until that's decided.
export type RosterAgent = Omit<ViewAgent, "flag"> & {
  flag: Flag | null; scope: Scope["scope"] | null; scopeReason: string | null;
  name: string | null; pid: number | null; tty: string | null; socket: string | null; model: string | null; branch: string | null;
  contextTokens: number | null; contextWindow: number | null; contextPercent: number | null; costTodayUsd: number | null;
  cmux: CmuxPlace | null;
  topic?: TopicMatch;
};
// A session that ended lately, as it last looked.
export type GoneAgent = Omit<RosterAgent, "state"> & { state: "gone"; endedAt: number };
export type Listed = RosterAgent | GoneAgent;

type Where = { pane: Pane; target?: PaneInfo; plumbing: Plumbing; cwd: string } | undefined;

export function rosterEntry(a: ViewAgent, where: Where, scope?: Scope): RosterAgent {
  const p = where?.plumbing ?? {};
  const u = p.usage;
  const t = where?.target;
  // A matched pane has everything. Otherwise a hook may have reported the surface and workspace ids.
  const cmux: CmuxPlace | null = t
    ? {
      window: t.window, workspace: t.workspace, workspaceRef: t.workspaceRef || null, surface: t.surface, surfaceRef: t.surfaceRef || null,
      surfaces: t.surfaces.filter((s) => s.id !== t.surface),
    }
    : where?.pane.surface
      ? { window: null, workspace: where.pane.workspace ?? null, workspaceRef: null, surface: where.pane.surface, surfaceRef: null, surfaces: [] }
      : null;
  return {
    ...a, cwd: where?.cwd || a.cwd, flag: a.flag ?? null, scope: scope?.scope ?? null, scopeReason: scope?.reason ?? null,
    name: p.name ?? null, pid: p.pid ?? null, tty: p.tty ?? null, socket: p.socket ?? null, model: p.model ?? null, branch: p.branch ?? null,
    contextTokens: u?.contextTokens ?? null, contextWindow: u?.contextWindow ?? null, contextPercent: u?.contextPercent ?? null, costTodayUsd: u?.costTodayUsd ?? null,
    cmux,
  };
}

// Sessions that ended in the last 30 minutes stay listed as gone, as they last looked, so a manager can
// tell a closed session from one that never existed. observe() takes the live roster after every change.
export function createDepartures(clock: () => number = Date.now, keepMs = 30 * 60_000) {
  let last = new Map<string, RosterAgent>();
  const gone = new Map<string, GoneAgent>();
  function observe(live: RosterAgent[]) {
    const now = clock();
    const ids = new Set(live.map((a) => a.id));
    for (const [id, a] of last) if (!ids.has(id)) gone.set(id, { ...a, state: "gone", endedAt: now, tier: "quiet", activity: "idle", label: "Left", helpers: [] });
    for (const [id, g] of gone) if (ids.has(id) || now - g.endedAt > keepMs) gone.delete(id);
    last = new Map(live.map((a) => [a.id, a]));
  }
  return { observe, list: () => [...gone.values()], get: (id: string) => gone.get(id) };
}

// "permission,question" into a set of states. urgent stands for every state that needs you.
// With allowFlagged (the roster's filter), flagged picks the sessions with an open todo linked, whatever their state.
export function parseStates(list: string, allowFlagged = false): { states: Set<ListedState>; flagged: boolean } | { error: string } {
  const states = new Set<ListedState>();
  let flagged = false;
  for (const name of list.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (name === "urgent") for (const s of URGENT) states.add(s);
    else if (name === "flagged" && allowFlagged) flagged = true;
    else if (isState(name)) states.add(name);
    else {
      const names = [...STATES, "urgent", ...(allowFlagged ? ["flagged"] : [])];
      return { error: `Unknown state "${name}". Use ${names.slice(0, -1).join(", ")}, or ${names.at(-1)}.` };
    }
  }
  return { states, flagged };
}

// A topic matches as a whole token, in any case: SEG-38 doesn't match SEG-387, and #12 doesn't match #123.
// The check applies only on an end that is a letter or digit, so #212 still matches dragos/api#212.
export function topicPattern(topic: string): RegExp {
  const escaped = topic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = /^[A-Za-z0-9]/.test(topic) ? "(?<![A-Za-z0-9])" : "";
  const after = /[A-Za-z0-9]$/.test(topic) ? "(?![A-Za-z0-9])" : "";
  return new RegExp(`${before}${escaped}${after}`, "gi");
}

// The sessions that mention the topic. One whose name, branch, or folder mentions it most likely owns
// the topic, so those come first. Then the most mentions in the transcript, then the latest mention.
export async function findTopic(entries: Listed[], topic: string, search: (e: Listed, re: RegExp) => Promise<TopicHits>): Promise<Listed[]> {
  const re = topicPattern(topic);
  const found = await Promise.all(entries.map(async (e): Promise<Listed | undefined> => {
    const named = { title: e.title, name: e.name, about: e.about, branch: e.branch, cwd: e.cwd };
    const where = Object.entries(named).filter(([, v]) => v && v.search(re) >= 0).map(([k]) => k);
    const hits = await search(e, re);
    if (hits.hits) where.push("transcript");
    return where.length ? { ...e, topic: { in: where, ...hits } } : undefined;
  }));
  const named = (e: Listed) => Number(e.topic?.in.some((k) => k !== "transcript"));
  return found
    .filter((e): e is Listed => e !== undefined)
    .toSorted((x, y) => named(y) - named(x) || (y.topic?.hits ?? 0) - (x.topic?.hits ?? 0) || (y.topic?.lastAt ?? 0) - (x.topic?.lastAt ?? 0));
}

// Requests held open until an update has what they wait for. settle() takes the current list after every
// change; `answer` answers a request and returns true, or returns false to keep it waiting.
// add() returns a function that drops the request without answering it.
// An answer may change something that settles again, such as a todo the answer ticks. That inner settle
// is skipped: the request being answered is still open until answer returns, and would be answered twice.
function createPending<T, L>(answer: (request: T, list: L[]) => boolean) {
  const open = new Set<T>();
  let settling = false;
  return {
    add(request: T): () => void {
      open.add(request);
      return () => { open.delete(request); };
    },
    settle(list: L[]) {
      if (settling) return;
      settling = true;
      try {
        for (const r of open) if (answer(r, list)) open.delete(r);
      } finally {
        settling = false;
      }
    },
  };
}

// A request waiting for a session. With states, it waits until the session is in one of them, entered
// after `after` (epoch ms). With no states, it waits for the next change of state.
// A session missing from the view has gone: done gets undefined.
type Waiter = { id: string; until: Set<ListedState>; after: number; from: ViewAgent; done: (a: ViewAgent | undefined) => void };

export function createWaiters() {
  const reached = (w: Waiter, a: ViewAgent) =>
    w.until.size ? w.until.has(a.state) && a.since > w.after : a.state !== w.from.state || a.since !== w.from.since;
  return createPending<Waiter, ViewAgent>((w, view) => {
    const a = view.find((x) => x.id === w.id);
    if (a && !reached(w, a)) return false;
    w.done(a);
    return true;
  });
}

// A request waiting for a session it launched to register. It knows the session id it gave claude, and the
// new terminal, in case claude came up under another id. Registered means the registry lists it (pid known),
// so the answer carries the message socket.
type Spawn = { id: string; surface: string; done: (a: RosterAgent) => void };

export function createSpawns() {
  return createPending<Spawn, RosterAgent>((s, roster) => {
    const ours = roster.filter((a) => a.pid !== null);
    const a = ours.find((x) => x.id === s.id) ?? ours.find((x) => x.cmux?.surface?.toLowerCase() === s.surface.toLowerCase());
    if (!a) return false;
    s.done(a);
    return true;
  });
}

// Finds what a request names: by its full id, by its name (any case), or by the start of its id, at least
// PREFIX_MIN characters. A name or prefix that fits more than one is ambiguous, and the answer lists them,
// so the caller can pick. kind names the thing in the error ("session", "todo").
const PREFIX_MIN = 4;
export type Found<T> = { found: T } | { status: 404 | 409; error: string; matches?: T[] };
export function resolveRef<T>(ref: string, items: T[], idOf: (t: T) => string, nameOf: (t: T) => string | null, kind: string, list: string): Found<T> {
  const exact = items.find((t) => idOf(t) === ref);
  if (exact) return { found: exact };
  const lower = ref.toLowerCase();
  const named = items.filter((t) => nameOf(t)?.toLowerCase() === lower);
  const byPrefix = ref.length >= PREFIX_MIN ? items.filter((t) => idOf(t).startsWith(ref)) : [];
  const matches = named.length ? named : byPrefix;
  if (matches.length === 1 && matches[0] !== undefined) return { found: matches[0] };
  if (matches.length > 1) return { status: 409, error: `"${ref}" fits ${matches.length} ${kind}s. Use one of their ids.`, matches };
  const hint = ref.length < PREFIX_MIN ? ` An id prefix needs at least ${PREFIX_MIN} characters.` : "";
  return { status: 404, error: `No ${kind} matches "${ref}".${hint} ${list} lists them.` };
}
