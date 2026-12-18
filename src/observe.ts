// Turns what the office looks like now into events (see events.ts). The server calls observe() after
// every change with the view and what the registry read last saw of each session. Comparing that with
// the previous look gives the session starts and ends, state changes, dialogs, your prompts, and queued
// messages. A click through to a session from the page goes in through clicked(), so a dialog it answers
// can say so.

import type { Events } from "./events.ts";
import { URGENT } from "./store.ts";
import type { State, ViewAgent } from "./types.ts";

// What the registry read saw of a session beyond its state: the latest prompt you typed in it, how many
// messages wait in its queue, and whether its terminal is cmux's active one.
export type Seen = { promptUuid?: string; promptAt?: number; promptText?: string; queued?: number; active?: boolean };

// A session as the last look saw it. state and queued are null when unknown, as after a restart until
// the first look, so that look logs no change it can't vouch for.
type Last = { state: State | null; since: number; queued: number | null; title: string; cwd: string };
// A dialog open now: what kind, since when, what it asks, and whether you clicked through to it from the page.
export type Dialog = { kind: "question" | "permission"; at: number; ask: string; clicked: boolean };
const isDialog = (s: State): s is Dialog["kind"] => s === "question" || s === "permission";

export function createObserver(events: Events, clock: () => number = Date.now) {
  const last = new Map<string, Last>();
  const dialogs = new Map<string, Dialog>();
  const active = new Map<string, boolean>();
  // The prompts already logged, so a restart doesn't log your latest prompt in each session again.
  const prompts = new Set<string>();
  // The log picks up where it left off: the sessions it saw start and not end, their latest states, and
  // their open dialogs. A restart then logs no second start or dialog.open, a dialog's wait counts from
  // when it really opened, and a session that ended while the server was down gets its end.
  for (const e of events.query({ limit: Infinity }).events) {
    if (e.type === "human-turn" && e.uuid) prompts.add(e.uuid);
    else if (e.type === "session" && e.op === "start") last.set(e.agent, { state: null, since: e.at, queued: null, title: e.title, cwd: e.cwd });
    else if (e.type === "session") { last.delete(e.agent); dialogs.delete(e.agent); }
    else if (e.type === "state") { const l = last.get(e.agent); if (l) Object.assign(l, { state: e.to, since: e.at }); }
    else if (e.type === "dialog.open") dialogs.set(e.agent, { kind: e.kind, at: e.at, ask: e.ask, clicked: false });
    else if (e.type === "dialog.close") dialogs.delete(e.agent);
  }

  function closeDialog(id: string, to: State) {
    const d = dialogs.get(id);
    if (!d) return;
    dialogs.delete(id);
    const answeredBy = d.clicked ? "crowd-click" : active.get(id) ? "focused" : "unknown";
    events.record({ type: "dialog.close", agent: id, kind: d.kind, ms: clock() - d.at, to, answeredBy });
  }

  function observe(view: ViewAgent[], seen: (id: string) => Seen | undefined) {
    const now = clock();
    const here = new Set<string>();
    for (const a of view) {
      if (a.state === "ended") continue;
      here.add(a.id);
      const s = seen(a.id) ?? {};
      const before = last.get(a.id);
      if (!before) events.record({ type: "session", op: "start", agent: a.id, title: a.title, cwd: a.cwd });
      else if (before.state && before.state !== a.state) {
        events.record({ type: "state", agent: a.id, from: before.state, to: a.state, msInFrom: now - before.since, detail: a.detail });
      }
      if (before?.state !== a.state) {
        // A dialog still open from before a restart stays open while the session still asks.
        if (dialogs.has(a.id) && dialogs.get(a.id)?.kind !== a.state) closeDialog(a.id, a.state);
        if (isDialog(a.state) && !dialogs.has(a.id)) {
          dialogs.set(a.id, { kind: a.state, at: now, ask: a.detail, clicked: false });
          events.record({ type: "dialog.open", agent: a.id, kind: a.state, ask: a.detail });
        }
      }
      // Checked after the dialog may have closed: the last look before the answer is what counts.
      active.set(a.id, s.active ?? false);
      const queued = s.queued ?? 0;
      if (before && before.queued !== null && queued > before.queued) events.record({ type: "queue", agent: a.id, depth: queued, state: a.state, blocked: URGENT.has(a.state) });
      if (s.promptUuid && !prompts.has(s.promptUuid)) {
        prompts.add(s.promptUuid);
        events.record({ type: "human-turn", agent: a.id, uuid: s.promptUuid, text: s.promptText ?? "", ...(s.promptAt && { typedAt: s.promptAt }) });
      }
      // A state that didn't change keeps its since: the one the log knows from before a restart.
      last.set(a.id, { state: a.state, since: before?.state === a.state ? before.since : a.since, queued, title: a.title, cwd: a.cwd });
    }
    for (const [id, gone] of last) {
      if (here.has(id)) continue;
      closeDialog(id, "ended");
      events.record({ type: "session", op: "end", agent: id, title: gone.title, cwd: gone.cwd });
      last.delete(id);
      active.delete(id);
    }
  }

  // You clicked through to a session from the page. If it's asking you something, the answer is likely yours.
  function clicked(id: string) {
    const d = dialogs.get(id);
    if (d) d.clicked = true;
  }

  // The dialogs open as of the last look, by session.
  const openDialogs = (): ReadonlyMap<string, Dialog> => dialogs;

  return { observe, clicked, openDialogs };
}
