// The events log: one append-only record of what happened in the office, so a later analysis can ask
// "how long did that dialog wait, and who answered it?" without mining transcripts. Every event has a
// type, a seq that only grows (the cursor for "what's new since"), and at, in epoch ms.
// One file a day, events/YYYY-MM-DD.jsonl (the UTC day), one JSON object per line. Nothing is ever
// rewritten. The server keeps the last few days in memory for GET /api/events.

import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { State } from "./types.ts";

// The program that sent a request: its pid, and the session that ran it, when the server can trace the
// request back to one (see caller.ts).
export type Caller = { pid: number | null; agent: string | null; name: string | null };
// page: a click on the page. api: a program, named in caller when the server could trace it.
// auto:spawn: a spawn stopped at the folder-trust prompt. auto:spawn-registered: that session then registered.
// auto:dialog: a session asked you something for longer than the grace period. auto:state-left: it stopped asking.
// hotkey: the next-todo key (POST /api/todos/next). auto:human-turn: you typed in the active todo's session.
export type By = "page" | "api" | "hotkey" | "auto:spawn" | "auto:spawn-registered" | "auto:dialog" | "auto:state-left" | "auto:human-turn";

export type EventBody =
  // The server started or stopped. Between a stop and the next start, nothing was recorded.
  | { type: "server"; op: "start" | "stop"; pid: number }
  // A session showed up or left. title and cwd say which it was, since its id alone says little later.
  | { type: "session"; op: "start" | "end"; agent: string; title: string; cwd: string }
  // A session was found to be team work or not, once (see scope.ts). reason says what decided it.
  | { type: "session.scope"; agent: string; scope: "team-work" | "other"; reason: string }
  // A session's state changed. msInFrom: how long it was in the old state, when known.
  | { type: "state"; agent: string; from: State; to: State; msInFrom: number | null; detail: string }
  // A session asked you something (question) or asked to run something (permission), and later stopped asking.
  // answeredBy is a best guess: crowd-click when you clicked through to it from this page while it asked,
  // focused when its terminal was cmux's active one at the last look before the dialog closed, else unknown.
  | { type: "dialog.open"; agent: string; kind: "question" | "permission"; ask: string }
  | { type: "dialog.close"; agent: string; kind: "question" | "permission"; ms: number; to: State; answeredBy: "crowd-click" | "focused" | "unknown" }
  // You typed a prompt into a session (a transcript turn with origin.kind "human"). text is its start.
  // typedAt: when the transcript says you sent it, which can be up to a look earlier than at.
  | { type: "human-turn"; agent: string; uuid: string | null; text: string; typedAt?: number }
  // A message joined a session's queue. blocked: the session was waiting on you at the time, so the
  // message sits there until you answer.
  | { type: "queue"; agent: string; depth: number; state: State; blocked: boolean }
  // A GET /api/wait opened or ended. dropped: the server stopped while it was open.
  | { type: "wait.start"; wait: string; agent: string; until: string[]; deadline: number; caller: Caller | null }
  | { type: "wait.end"; wait: string; agent: string; reason: "matched" | "timeout" | "gone" | "dropped" | "hung-up"; waitedMs: number }
  // A todo changed. ops: create, edit, tick, reopen, delete. by says what made the change.
  | { type: "todo"; op: "create" | "edit" | "tick" | "reopen" | "activate" | "delete"; todo: string; agent: string | null; text: string; changed: string[]; by: By; caller: Caller | null }
  // POST /api/spawn: started, stopped at the folder-trust prompt, registered, or timed out.
  | { type: "spawn"; op: "start" | "folder-trust" | "registered" | "timeout"; session: string; name: string; cwd: string; workspace: string | null; caller: Caller | null }
  // The page: a client connected or left, came into view or went out of it, or opened or closed the to-do list.
  // "visible" means the page was on screen, not that anyone read it.
  | { type: "view"; op: "connect" | "disconnect" | "visible" | "hidden" | "todos-open" | "todos-close"; client: string }
  // A click or key that jumps to a session: from a desk, a list row, a todo, the page's keyboard, the
  // extinguisher, or the next-todo key, which works from any app.
  | { type: "click"; via: "desk" | "row" | "todo" | "key" | "fire" | "next"; agent: string | null; client: string }
  // The server told the pushTo session something through cmux: a new dialog todo, a session with your todo
  // that finished its turn (idle), or that your last open todo went (clear). turn: an older push of your
  // first prompt in a watched session, which the log may still hold. agent is the session it's about, null
  // for a clear whose last todo had none. ok false: it couldn't, and error says why.
  | { type: "push"; reason: "dialog" | "idle" | "clear" | "turn"; agent: string | null; todo: string | null; to: string; ok: boolean; error: string | null };

export type EventType = EventBody["type"];
export type CrowdEvent = EventBody & { seq: number; at: number };
export const EVENT_TYPES: readonly EventType[] = [
  "server", "session", "session.scope", "state", "dialog.open", "dialog.close", "human-turn", "queue", "wait.start", "wait.end", "todo", "spawn", "view", "click", "push",
];

// How many days the server keeps in memory: it reads that many files back at start, and forgets older
// events as it runs. GET /api/events covers them; the files keep everything.
const KEEP_DAYS = 7;
const KEEP_MS = KEEP_DAYS * 24 * 60 * 60_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

export type EventQuery = { types?: Set<string>; agent?: string; since?: number; after?: number; limit: number };

export async function createEvents(dir: string, clock: () => number = Date.now) {
  const kept: CrowdEvent[] = [];
  let seq = 0;
  let files: string[] = [];
  try { files = (await readdir(dir)).filter((f) => DAY_FILE.test(f)).toSorted(); } catch { /* no log yet */ }
  // A 7-day window can touch 8 daily files.
  const cutoff = clock() - KEEP_MS;
  for (const f of files.slice(-(KEEP_DAYS + 1))) {
    const text = await readFile(join(dir, f), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const e: unknown = JSON.parse(line);
        if (!isEvent(e)) continue;
        // The newest file holds the highest seq, even when every event in it is too old to keep.
        seq = Math.max(seq, e.seq);
        if (e.at >= cutoff) kept.push(e);
      } catch { /* a line cut short by a crash */ }
    }
  }

  // Appends go one after another, so the file's order is seq order. written() resolves once all are on disk.
  let writing = Promise.resolve();
  let made = false;
  function record(body: EventBody): CrowdEvent {
    const e = { seq: ++seq, at: clock(), ...body } as CrowdEvent;
    kept.push(e);
    while ((kept[0]?.at ?? e.at) < e.at - KEEP_MS) kept.shift();
    const line = `${JSON.stringify(e)}\n`;
    writing = writing.then(async () => {
      if (!made) { await mkdir(dir, { recursive: true }); made = true; }
      await appendFile(join(dir, `${dayOf(e.at)}.jsonl`), line);
    }).catch((err: unknown) => { console.error(`Couldn't write to the events log in ${dir}:`, err); });
    return e;
  }

  // Oldest first. since is epoch ms; after is a seq, the cursor from an earlier answer. Past limit, a
  // query with after keeps the oldest, so the next page starts where this one stops; one without keeps
  // the newest. more says events were left out.
  function query(q: EventQuery): { events: CrowdEvent[]; more: boolean } {
    const out = kept.filter((e) =>
      (!q.types || q.types.has(e.type)) && (!q.agent || ("agent" in e && e.agent === q.agent)) &&
      (q.since === undefined || e.at > q.since) && (q.after === undefined || e.seq > q.after));
    return { events: q.after === undefined ? out.slice(-q.limit) : out.slice(0, q.limit), more: out.length > q.limit };
  }

  return { record, query, last: () => seq, written: () => writing };
}

function isEvent(x: unknown): x is CrowdEvent {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return typeof e.seq === "number" && typeof e.at === "number" && (EVENT_TYPES as readonly unknown[]).includes(e.type);
}

export type Events = Awaited<ReturnType<typeof createEvents>>;
