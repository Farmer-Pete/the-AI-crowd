// Server-rendered HTML that Datastar patches into the page.
// Datastar runs data-* attributes and <script> tags it receives, so every string that came
// from a transcript or a hook goes through esc(), and only safe ids reach an attribute.

import { DONE_SHOWN_MS } from "./todos.ts";
import type { Activity, ListedTodo, Settings, Team, ViewAgent } from "./types.ts";

const TIER_HEADING = { urgent: "NEEDS YOU", review: "TO REVIEW", quiet: "FINE" };

// "2 need you · 3 working · 1 waiting on helpers · 2 idle". Each count gets a square in the color of
// its dots on the manager's monitor, so the line doubles as the monitor's legend.
const ACTIVITY_WORDS: [Activity, string][] = [["needs-you", "need you"], ["working", "working"], ["helpers", "waiting on helpers"], ["idle", "idle"]];
const teamLine = (t: Team) => ACTIVITY_WORDS.map(([k, words]) => `<span class="act ${k}">${t[k]}</span> ${words}`).join(" · ");
const SAFE_ID = /^[\w.-]{1,100}$/;
const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

function ago(since: number, now: number): string {
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// The page reads data-id to jump on a click and to mark the row picked with the keyboard.
const jumpAttr = (id: string) => (SAFE_ID.test(id) ? ` data-id="${id}"` : "");

// A flagged session's place on your to-do list. The todo's text shows only in the list (renderTodos).
const rank = (n: number | string) => `<span class="rank">${typeof n === "number" ? `#${n}` : n}</span>`;

function row(a: ViewAgent, now: number): string {
  const detail = `${a.detailLabel ? `<span class="dl ${a.tier}">${a.detailLabel}</span>` : ""}${esc(a.detail)}`;
  const sub = (kind: string, list: { label: string }[]) => list.map((h) => `<tr class="helper"><td colspan="4">↳ ${kind}: ${esc(h.label)}</td></tr>`).join("");
  const team = a.team ? `<tr class="helper"><td colspan="4">↳ team: ${teamLine(a.team)}</td></tr>` : "";
  const helpers = team + sub("helper", a.helpers) + sub("shell", a.shells ?? []);
  return `<tr class="row${a.manager ? " manager" : ""}${a.flag ? " flagged" : ""}"${jumpAttr(a.id)}>` +
    `<td><div class="who"><img class="portrait" data-portrait="${esc(a.id)}" alt=""><div>` +
    `<small class="proj" title="${esc(a.cwd)}">${esc(a.project)}</small><b${a.about ? ` title="${esc(a.about)}"` : ""}>${a.flag ? rank(a.flag.rank) : ""}${esc(a.title)}</b> <span class="src">${a.manager ? "mgr" : a.source}</span></div></div></td>` +
    `<td><div class="clamp" title="${esc(a.detail)}">${detail}</div></td>` +
    `<td><span class="pill ${a.tier}">${esc(a.label)}</span></td>` +
    `<td class="wait${a.tier !== "quiet" ? " long" : ""}">${ago(a.since, now)}</td></tr>${helpers}`;
}

export function renderList(view: ViewAgent[], now: number): string {
  const rows: string[] = [];
  // The view puts managers first, then the sessions on your to-do list, in its order. Each gets its own
  // heading, so their tier never starts a section.
  let lastHeading = "";
  for (const a of view) {
    if (a.state === "ended") continue;
    const kind = a.manager ? "manager" : a.flag ? "flagged" : "";
    const heading = a.manager ? "MANAGER" : a.flag ? "ON YOUR TO-DO LIST" : TIER_HEADING[a.tier];
    if (heading !== lastHeading) rows.push(`<tr class="tier${kind ? ` ${kind}` : ""}"><td colspan="4">${heading}</td></tr>`);
    lastHeading = heading;
    rows.push(row(a, now));
  }
  const body = rows.join("") || `<tr><td class="empty" colspan="4">Nobody's in. Start a Claude Code session and it will show up here.</td></tr>`;
  return `<div id="list"><table><thead><tr><th>SESSION</th><th>NOW · ASKS · RESULT</th><th>STATE</th><th>WAITING</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

// Your to-do list, above the office: open todos in order, then the ones done in the last 5 minutes, ticked.
// A todo linked to a session names it, and a click jumps there (the page reads data-id, as on a row).
// An open todo with nowhere to jump says why: its session has ended, or it was made with no session.
// A dialog todo is tagged, an external one names who you wait on and for how long, and the detail shows
// on hover.
// The header is a button that opens and closes the list. The page keeps that choice (see office.ts),
// and the header always shows the open count, so a closed list hides nothing new.
export function renderTodos(todos: ListedTodo[], view: ViewAgent[], now: number): string {
  const open = todos.filter((t) => t.order !== null);
  const done = todos.filter((t) => t.order === null && now - (t.doneAt ?? 0) < DONE_SHOWN_MS);
  if (!open.length && !done.length) return `<section id="todos" class="todos" hidden></section>`;
  const item = (t: ListedTodo) => {
    const a = t.agentId ? view.find((x) => x.id === t.agentId && x.state !== "ended") : undefined;
    const who = a ? `<span class="for">→ ${esc(a.title)}</span>` : t.agentId ? `<span class="for gone">its session ended</span>` :
      t.done ? "" : `<span class="for none">no session</span>`;
    const tag = t.kind === "dialog" ? `<span class="kind dialog">asks</span>` :
      t.kind === "external" && t.waitingOn ? `<span class="kind external">waiting on ${esc(t.waitingOn.who)} · ${ago(t.waitingOn.since, now)}</span>` : "";
    const tip = t.detail ? ` title="${esc(t.detail)}"` : "";
    return `<li class="todo${t.done ? " done" : ""}${a ? " linked" : ""}"${a ? jumpAttr(a.id) : ""}>${rank(t.order ?? "✓")}<span class="text"${tip}>${esc(t.text)}</span>${tag}${who}</li>`;
  };
  return `<section id="todos" class="todos"><h2><button type="button" class="todos-toggle" data-act="toggle-todos">` +
    `<span class="chev">▾</span>YOUR TO-DO LIST<span class="open-count">${open.length} open</span></button>` +
    `<small>from your manager. Click one with a session to jump there.</small></h2>` +
    `<ol>${[...open, ...done].map(item).join("")}</ol></section>`;
}

export function renderChips(view: ViewAgent[], todos: ListedTodo[], settings: Settings): string {
  const n = { urgent: 0, review: 0, quiet: 0 };
  for (const a of view) if (a.state !== "ended") n[a.tier]++;
  const open = todos.filter((t) => t.order !== null).length;
  return `<div id="chips" class="chips">` +
    (open ? `<span class="chip todo"><b>${open}</b> to do</span>` : "") +
    `<span class="chip urgent"><b>${n.urgent}</b> need you</span>` +
    `<span class="chip review"><b>${n.review}</b> to review</span>` +
    `<span class="chip quiet"><b>${n.quiet}</b> fine</span>` +
    (settings.muted ? `<span class="chip urgent"><b>Sound muted</b></span>` : "") +
    `</div>`;
}
