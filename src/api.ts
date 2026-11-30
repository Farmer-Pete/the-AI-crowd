// The JSON API for programs, such as a manager session that watches the others.
// GET /api/agents lists the sessions with what it takes to reach each one, and can search them by topic.
// GET /api/wait answers when a session reaches a state. See the README for the parameters.

import type { PaneInfo } from "./cmux.ts";
import { URGENT, type Pane, type Plumbing } from "./store.ts";
import type { TopicHits } from "./transcript.ts";
import type { State, ViewAgent } from "./types.ts";

const STATES: readonly State[] = ["working", "background", "permission", "question", "error", "review", "idle", "waiting", "ended"];
const isState = (s: string): s is State => (STATES as readonly string[]).includes(s);

// Where the topic came up: in one of the session's names, its folder, its branch, or its transcript.
type TopicMatch = TopicHits & { in: string[] };

// cmux ids and refs: cmux commands take either. Missing parts are null.
type CmuxPlace = { window: string | null; workspace: string | null; workspaceRef: string | null; surface: string | null; surfaceRef: string | null };

// One session in the roster: what the page shows, plus how to reach it. cwd is the absolute path.
// The rest is null when unknown, as for a demo agent or a session outside cmux.
export type RosterAgent = ViewAgent & {
  name: string | null; pid: number | null; tty: string | null; socket: string | null; model: string | null; branch: string | null;
  cmux: CmuxPlace | null;
  topic?: TopicMatch;
};

type Where = { pane: Pane; target?: PaneInfo; plumbing: Plumbing; cwd: string } | undefined;

export function rosterEntry(a: ViewAgent, where: Where): RosterAgent {
  const p = where?.plumbing ?? {};
  const t = where?.target;
  // A matched pane has everything. Otherwise a hook may have reported the surface and workspace ids.
  const cmux: CmuxPlace | null = t
    ? { window: t.window, workspace: t.workspace, workspaceRef: t.workspaceRef || null, surface: t.surface, surfaceRef: t.surfaceRef || null }
    : where?.pane.surface
      ? { window: null, workspace: where.pane.workspace ?? null, workspaceRef: null, surface: where.pane.surface, surfaceRef: null }
      : null;
  return {
    ...a, cwd: where?.cwd || a.cwd,
    name: p.name ?? null, pid: p.pid ?? null, tty: p.tty ?? null, socket: p.socket ?? null, model: p.model ?? null, branch: p.branch ?? null,
    cmux,
  };
}

// "permission,question" into a set of states. urgent stands for every state that needs you.
export function parseStates(list: string): { states: Set<State> } | { error: string } {
  const states = new Set<State>();
  for (const name of list.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (name === "urgent") for (const s of URGENT) states.add(s);
    else if (isState(name)) states.add(name);
    else return { error: `Unknown state "${name}". Use ${STATES.join(", ")}, or urgent.` };
  }
  return { states };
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
export async function findTopic(entries: RosterAgent[], topic: string, search: (e: RosterAgent, re: RegExp) => Promise<TopicHits>): Promise<RosterAgent[]> {
  const re = topicPattern(topic);
  const found = await Promise.all(entries.map(async (e): Promise<RosterAgent | undefined> => {
    const named = { title: e.title, name: e.name, about: e.about, branch: e.branch, cwd: e.cwd };
    const where = Object.entries(named).filter(([, v]) => v && v.search(re) >= 0).map(([k]) => k);
    const hits = await search(e, re);
    if (hits.hits) where.push("transcript");
    return where.length ? { ...e, topic: { in: where, ...hits } } : undefined;
  }));
  const named = (e: RosterAgent) => Number(e.topic?.in.some((k) => k !== "transcript"));
  return found
    .filter((e): e is RosterAgent => e !== undefined)
    .toSorted((x, y) => named(y) - named(x) || (y.topic?.hits ?? 0) - (x.topic?.hits ?? 0) || (y.topic?.lastAt ?? 0) - (x.topic?.lastAt ?? 0));
}

// A request waiting for a session. With states, it waits until the session is in one of them, entered
// after `after` (epoch ms). With no states, it waits for the next change of state.
type Waiter = { id: string; until: Set<State>; after: number; from: ViewAgent; done: (a: ViewAgent | undefined) => void };

export function createWaiters() {
  const waiting = new Set<Waiter>();
  const reached = (w: Waiter, a: ViewAgent) =>
    w.until.size ? w.until.has(a.state) && a.since > w.after : a.state !== w.from.state || a.since !== w.from.since;

  // Call with the current view whenever a session may have changed. A session missing from it has gone.
  function settle(view: ViewAgent[]) {
    for (const w of waiting) {
      const a = view.find((x) => x.id === w.id);
      if (a && !reached(w, a)) continue;
      waiting.delete(w);
      w.done(a);
    }
  }

  // Returns a function that stops the wait without answering it.
  function add(w: Waiter): () => void {
    waiting.add(w);
    return () => { waiting.delete(w); };
  }

  return { add, settle };
}
