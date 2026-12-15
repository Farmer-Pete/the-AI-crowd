// Server-rendered HTML that Datastar patches into the page.
// Datastar runs data-* attributes and <script> tags it receives, so every string that came
// from a transcript or a hook goes through esc(), and only safe ids reach an attribute.

import type { Activity, Settings, Team, ViewAgent } from "./types.ts";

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

// A flagged session: its rank and the manager's reason, above the usual detail line.
const flagLine = (a: ViewAgent) => (a.flag ? `<div class="flagline"><span class="rank">#${a.flag.rank}</span>${esc(a.flag.reason)}</div>` : "");

function row(a: ViewAgent, now: number): string {
  const detail = `${a.detailLabel ? `<span class="dl ${a.tier}">${a.detailLabel}</span>` : ""}${esc(a.detail)}`;
  const sub = (kind: string, list: { label: string }[]) => list.map((h) => `<tr class="helper"><td colspan="4">↳ ${kind}: ${esc(h.label)}</td></tr>`).join("");
  const team = a.team ? `<tr class="helper"><td colspan="4">↳ team: ${teamLine(a.team)}</td></tr>` : "";
  const helpers = team + sub("helper", a.helpers) + sub("shell", a.shells ?? []);
  return `<tr class="row${a.manager ? " manager" : ""}${a.flag ? " flagged" : ""}"${jumpAttr(a.id)}>` +
    `<td><div class="who"><img class="portrait" data-portrait="${esc(a.id)}" alt=""><div>` +
    `<small class="proj" title="${esc(a.cwd)}">${esc(a.project)}</small><b${a.about ? ` title="${esc(a.about)}"` : ""}>${esc(a.title)}</b> <span class="src">${a.manager ? "mgr" : a.source}</span></div></div></td>` +
    `<td>${flagLine(a)}<div class="${a.flag ? "clamp1" : "clamp"}" title="${esc(a.detail)}">${detail}</div></td>` +
    `<td><span class="pill ${a.tier}">${esc(a.label)}</span></td>` +
    `<td class="wait${a.tier !== "quiet" ? " long" : ""}">${ago(a.since, now)}</td></tr>${helpers}`;
}

export function renderList(view: ViewAgent[], now: number): string {
  const rows: string[] = [];
  // The view puts managers first, then the sessions a manager flagged, by rank. Each gets its own
  // heading, so their tier never starts a section.
  let lastHeading = "";
  for (const a of view) {
    if (a.state === "ended") continue;
    const kind = a.manager ? "manager" : a.flag ? "flagged" : "";
    const heading = a.manager ? "MANAGER" : a.flag ? "FLAGGED FOR YOU, IN ORDER" : TIER_HEADING[a.tier];
    if (heading !== lastHeading) rows.push(`<tr class="tier${kind ? ` ${kind}` : ""}"><td colspan="4">${heading}</td></tr>`);
    lastHeading = heading;
    rows.push(row(a, now));
  }
  const body = rows.join("") || `<tr><td class="empty" colspan="4">Nobody's in. Start a Claude Code session and it will show up here.</td></tr>`;
  return `<div id="list"><table><thead><tr><th>SESSION</th><th>NOW · ASKS · RESULT</th><th>STATE</th><th>WAITING</th></tr></thead><tbody>${body}</tbody></table></div>`;
}

export function renderChips(view: ViewAgent[], settings: Settings): string {
  const n = { urgent: 0, review: 0, quiet: 0 };
  let flagged = 0;
  for (const a of view) if (a.state !== "ended") { n[a.tier]++; if (a.flag) flagged++; }
  return `<div id="chips" class="chips">` +
    (flagged ? `<span class="chip flagged"><b>${flagged}</b> flagged for you</span>` : "") +
    `<span class="chip urgent"><b>${n.urgent}</b> need you</span>` +
    `<span class="chip review"><b>${n.review}</b> to review</span>` +
    `<span class="chip quiet"><b>${n.quiet}</b> fine</span>` +
    (settings.muted ? `<span class="chip urgent"><b>Sound muted</b></span>` : "") +
    `</div>`;
}
