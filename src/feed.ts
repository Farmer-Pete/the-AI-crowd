// GET /api/feed: what happened since a cursor, one line each, for a manager to read at every wake. It's a
// filtered read of the events log (see events.ts): todos, dialogs, spawns, sessions, team-work sessions,
// messages stuck behind a dialog, pushes, and your prompts. Your prompts in one session fold into one item while each comes
// within feedCollapseMin of the one before, so a long review session is a few items, not a hundred.

import type { CrowdEvent } from "./events.ts";
import { short } from "./transcript.ts";

type Turn = { uuid: string | null; at: number; text: string };
// seq and at are the item's last event's. turns: the prompts the item folds, the first and the last in full.
export type FeedItem = {
  seq: number; at: number; type: string; agent: string | null; name: string | null; summary: string;
  todo?: string; turns?: { count: number; first: Turn; last: Turn; uuids: string[] };
};

// The event types the feed reads.
export const FEED_TYPES: ReadonlySet<string> = new Set(["todo", "dialog.open", "dialog.close", "spawn", "session", "session.scope", "human-turn", "queue", "push"]);

export function took(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const TODO_WORDS = { create: "New todo", edit: "Todo changed", tick: "Todo done", reopen: "Todo reopened", activate: "Started on", delete: "Todo deleted" };
const PUSH_WORDS = {
  dialog: (name: string) => `about a new dialog todo in ${name}`, tick: (name: string) => `your prompt in ${name} ticked a todo`,
  clear: () => "your to-do list is clear", turn: (name: string) => `about a human prompt in ${name}`,
};
const SPAWN_WORDS = { start: "is starting", "folder-trust": "waits for you to trust its folder", registered: "started", timeout: "never started" };

// One line for an event, or null for one the feed leaves out.
function summary(e: CrowdEvent, name: string): string | null {
  switch (e.type) {
    case "todo": return `${TODO_WORDS[e.op]}: "${e.text}" (by ${e.caller?.name ?? e.by})`;
    case "dialog.open": return `${name} ${e.kind === "question" ? "asks" : "asks to run"}: ${short(e.ask, 200)}`;
    case "dialog.close": return e.to === "ended" ? `${name} ended while asking` : `${name} stopped asking after ${took(e.ms)} (answered: ${e.answeredBy})`;
    case "spawn": return `"${e.name}" ${SPAWN_WORDS[e.op]}`;
    case "session": return `${e.title} ${e.op === "start" ? `started in ${e.cwd}` : "ended"}`;
    case "session.scope": return e.scope === "team-work" ? `${name} is team work: ${e.reason}` : null;
    case "queue": return e.blocked ? `A message waits behind ${name}'s ${e.state} (${e.depth} queued)` : null;
    case "push": return `Told ${e.to} ${PUSH_WORDS[e.reason](name)}${e.ok ? "" : `, but couldn't: ${e.error}`}`;
    default: return null;
  }
}

function turnsLine(name: string, t: NonNullable<FeedItem["turns"]>): string {
  if (t.count === 1) return `Human prompt in ${name}: "${t.first.text}"`;
  return `${t.count} human prompts in ${name} over ${took(t.last.at - t.first.at)}, first "${t.first.text}", last "${t.last.text}"`;
}

// events: oldest first. nameOf: a session's name for its id. quiet: sessions whose prompts stay out,
// such as managers, whose prompts their reader already sees.
export function feedItems(events: CrowdEvent[], nameOf: (id: string) => string | null, collapseMs: number, quiet: (id: string) => boolean): FeedItem[] {
  const out: FeedItem[] = [];
  const open = new Map<string, FeedItem & { turns: NonNullable<FeedItem["turns"]> }>();
  for (const e of events) {
    const agent = "agent" in e ? e.agent : null;
    const name = agent ? nameOf(agent) : null;
    if (e.type === "human-turn") {
      if (quiet(e.agent)) continue;
      const turn = { uuid: e.uuid, at: e.at, text: e.text };
      const g = open.get(e.agent);
      if (g && e.at - g.turns.last.at <= collapseMs) {
        Object.assign(g, { seq: e.seq, at: e.at });
        g.turns.count++;
        g.turns.last = turn;
        if (e.uuid) g.turns.uuids.push(e.uuid);
        continue;
      }
      const item = { seq: e.seq, at: e.at, type: "turns", agent: e.agent, name, summary: "", turns: { count: 1, first: turn, last: turn, uuids: e.uuid ? [e.uuid] : [] } };
      open.set(e.agent, item);
      out.push(item);
      continue;
    }
    const line = summary(e, name ?? agent ?? "a session");
    if (line) out.push({ seq: e.seq, at: e.at, type: e.type, agent, name, summary: line, ...(e.type === "todo" && { todo: e.todo }) });
  }
  for (const item of out) if (item.turns) item.summary = turnsLine(item.name ?? item.agent ?? "a session", item.turns);
  return out.toSorted((x, y) => x.seq - y.seq);
}
