// Which sessions are team work. A manager follows those, even the ones you started by hand: it reads
// their human-turn events, so it can tell when your own review or ticket work crosses its own.
// A session is team work when its folder is in a team repo, or when its name or your first prompt there
// names a PR, a SEG Jira key, or #team-segmentation. Each session is decided once, and the decision goes in the
// events log as a session.scope event, so a restart keeps it.

import { homedir } from "node:os";
import type { Events } from "./events.ts";

export type Scope = { scope: "team-work" | "other"; reason: string };

const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir()).replace(/\/+$/, "");
const tilde = (p: string) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

// teamDirs are folders that hold team repos, such as ~/Code. A session in a folder below one works in a
// team repo. The folder itself isn't one: a session there, such as a manager, may be about anything.
export function scopeOfCwd(cwd: string, teamDirs: string[]): Scope | undefined {
  const dir = teamDirs.map(expand).find((d) => d && cwd.startsWith(`${d}/`));
  return dir === undefined ? undefined : { scope: "team-work", reason: `its folder ${tilde(cwd)} is in ${tilde(dir)}` };
}

// What in a name or a first prompt marks team work, in the order checked. #447 and PR#447 are PR numbers. #1 to
// #9 are more often list items ("do #1 and #2"), and Claude Code writes a pasted image as [Image #1], so
// a PR number has two digits or more. The first look-behind skips an HTML entity such as &#39;.
const TEAM_MARKS = [
  /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/,
  /\bSEG-\d+\b/i,
  /(?<![\w#])#team-segmentation\b/i,
  /(?<![&#])(?<!\[Image )#\d{2,}\b/,
];

const markIn = (text: string) => TEAM_MARKS.map((re) => text.match(re)?.[0]).find((m) => m !== undefined);

// names: the session's name and the title the office shows, such as "SEG-661 compare counts". A manager
// names the sessions it starts after their ticket, and Claude Code titles a session after its work.
export function scopeOfName(names: string[]): Scope | undefined {
  for (const name of names) {
    const m = markIn(name);
    if (m) return { scope: "team-work", reason: `its name "${name}" has ${m}` };
  }
  return undefined;
}

export function scopeOfPrompt(text: string): Scope {
  const m = markIn(text);
  return m
    ? { scope: "team-work", reason: `your first prompt names ${m}` }
    : { scope: "other", reason: "its folder isn't in a team repo, and neither its name nor your first prompt names a PR, SEG key, or #team-segmentation" };
}

// A session as observe() needs it. names: its name and its title. promptUuid: your latest prompt there, when the end of its transcript
// has one. A long session's latest prompt can be further back than that.
type Seen = { id: string; cwd: string; names: string[]; promptUuid?: string };

// firstPrompt reads the first prompt you typed in a session, from its transcript.
export function createScopes(events: Events, teamDirs: () => string[], firstPrompt: (id: string, cwd: string) => Promise<string | undefined>) {
  const known = new Map<string, Scope>();
  for (const e of events.query({ types: new Set(["session.scope"]), limit: Infinity }).events) {
    if (e.type === "session.scope") known.set(e.agent, { scope: e.scope, reason: e.reason });
  }
  // The latest prompt each undecided session had when its transcript was last read, so it's read again
  // only after you type there again.
  const read = new Map<string, string | undefined>();

  function decide(id: string, s: Scope) {
    if (known.has(id)) return;
    known.set(id, s);
    read.delete(id);
    events.record({ type: "session.scope", agent: id, ...s });
  }

  // After every look. A session in a team repo, or with a team mark in its name, is decided at once. Any
  // other is decided by your first prompt: its transcript is read when the session is first seen, then again each time you type there,
  // until it has one. Resolves once every transcript it started to read is read.
  async function observe(sessions: Seen[]): Promise<void> {
    const reads: Promise<void>[] = [];
    for (const a of sessions) {
      if (known.has(a.id)) continue;
      const atOnce = scopeOfCwd(a.cwd, teamDirs()) ?? scopeOfName(a.names);
      if (atOnce) { decide(a.id, atOnce); continue; }
      if (read.has(a.id) && read.get(a.id) === a.promptUuid) continue;
      read.set(a.id, a.promptUuid);
      reads.push(firstPrompt(a.id, a.cwd).then((text) => { if (text !== undefined) decide(a.id, scopeOfPrompt(text)); }));
    }
    await Promise.all(reads);
  }

  return { observe, get: (id: string) => known.get(id) };
}
