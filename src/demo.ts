// Scripted demo agents for the /demo page, cycling through every state without real sessions.
// Each loop follows transitions a real session makes. A turn ends in Finished, a new prompt
// starts work again, errors happen mid-turn, and asleep agents stay asleep (in real life only
// a seen agent falls asleep).

import type { Agent, ListedTodo, State, WaitingOn } from "./types.ts";

type Segment = { state: State; secs: number; detail: string; padMin?: number; helpers?: string[]; shells?: string[] };
// cast picks the character: the session id seeds the look. The seeds give the demo a cast spread
// evenly across skin tones and archetypes (found by trying seeds against lookFor in web/office.ts).
// flag: the manager put it on your to-do list (see demoTodos), whatever state it's in.
type Script = {
  project: string; title: string; cwd: string; offset: number; cast: number; manager?: boolean;
  flag?: { rank: number; reason: string }; segments: [Segment, ...Segment[]];
};

// The first two desks below the manager stay quiet (one line each, never changing) so a screenshot shows their faces.
const SCRIPTS: Script[] = [
  // The manager sits in the corner office whatever its seat, and reports to you on the rest.
  {
    project: "Code", title: "Manager", cwd: "~/Code", offset: 4, cast: 50, manager: true,
    segments: [
      { state: "working", secs: 20, detail: "Reading the Webhook retry session's screen" },
      { state: "review", secs: 25, detail: "Sent your approvals to 2 sessions. Inbox triage still waits on you." },
      { state: "question", secs: 15, detail: "Should the payments session merge its PR?" },
    ],
  },
  {
    project: "docs-site", title: "Install guide rewrite", cwd: "~/Code/docs-site", offset: 3, cast: 82,
    segments: [
      { state: "working", secs: 60, detail: "Rewriting docs/install.md", helpers: ["Explore", "general-purpose"] },
    ],
  },
  {
    project: "payments", title: "Refund edge cases", cwd: "~/Code/payments", offset: 11, cast: 13,
    flag: { rank: 1, reason: "Approve: the refund rounding before the release" },
    segments: [
      { state: "review", secs: 60, detail: "Partial refunds now round down to the cent. Added 6 tests.", padMin: 3 },
    ],
  },
  {
    project: "turngate-api", title: "Webhook retry backoff", cwd: "~/Code/turngate-api", offset: 0, cast: 85,
    segments: [
      { state: "working", secs: 18, detail: "Editing src/webhooks/retry.ts" },
      { state: "permission", secs: 25, detail: "Run pnpm prisma migrate reset?" },
      { state: "working", secs: 6, detail: "Delegating: Review the retry design", helpers: ["Review the retry design"] },
      { state: "background", secs: 30, detail: "2 helpers: Review the retry design, Audit the webhook tests", helpers: ["Review the retry design", "Audit the webhook tests"] },
      { state: "working", secs: 12, detail: "Running the test suite" },
      { state: "review", secs: 30, detail: "Webhook retries now back off exponentially. 14 tests pass." },
    ],
  },
  {
    project: "Brain", title: "Inbox triage", cwd: "~/Documents/Brain", offset: 14, cast: 13,
    segments: [
      { state: "working", secs: 10, detail: "Reading 🎯 Efforts/On" },
      { state: "question", secs: 28, detail: "Is this note Dragos-related?" },
      { state: "working", secs: 15, detail: "Appending to the daily note" },
      { state: "review", secs: 20, detail: "Filed 4 inbox notes and linked 2 to their efforts." },
    ],
  },
  {
    project: "infra", title: "Staging Terraform drift", cwd: "~/Code/infra", offset: 7, cast: 9,
    segments: [
      { state: "working", secs: 25, detail: "Running terraform plan (staging)" },
      { state: "error", secs: 22, detail: "API error: overloaded. The turn stopped." },
      { state: "working", secs: 20, detail: "Retrying terraform plan" },
    ],
  },
  {
    project: "the-AI-crowd", title: "Office sprites", cwd: "~/Code.personal/the-AI-crowd", offset: 21, cast: 27,
    segments: [
      { state: "working", secs: 15, detail: "Drawing the red phone", helpers: ["Explore"] },
      { state: "permission", secs: 14, detail: "Edit prototype/index.html?" },
      { state: "working", secs: 12, detail: "Wiring the SSE stream" },
      { state: "review", secs: 12, detail: "The red phone now rings on every urgent desk." },
      { state: "ended", secs: 10, detail: "Session ended" },
    ],
  },
  {
    project: "silly-science-facts", title: "Octopus facts batch", cwd: "~/Code.personal/silly-science-facts", offset: 30, cast: 5,
    segments: [
      { state: "idle", secs: 60, detail: "Added 12 facts about octopuses, each with a source.", padMin: 95 },
    ],
  },
  {
    project: "mobile-app", title: "Dark mode toggle", cwd: "~/Code/mobile-app", offset: 5, cast: 144,
    flag: { rank: 2, reason: "Answer: which theme did design agree on?" },
    segments: [
      { state: "question", secs: 32, detail: "Should dark mode follow the system setting by default?" },
      { state: "working", secs: 12, detail: "Editing src/theme/ThemeProvider.tsx" },
      { state: "background", secs: 25, detail: "1 helper: Check CI on PR #212", helpers: ["Check CI on PR #212"] },
      { state: "working", secs: 8, detail: "Reading the CI results" },
    ],
  },
  {
    project: "data-pipeline", title: "Nightly ETL backfill", cwd: "~/Code/data-pipeline", offset: 2, cast: 3,
    segments: [
      { state: "idle", secs: 60, detail: "Backfilled 31 days of events", padMin: 128 },
    ],
  },
  {
    project: "auth-gateway", title: "Token refresh race", cwd: "~/Code/auth-gateway", offset: 40, cast: 7,
    segments: [
      { state: "working", secs: 12, detail: "Reproducing the double refresh" },
      { state: "error", secs: 25, detail: "API error: rate_limit. The turn stopped." },
      { state: "working", secs: 15, detail: "Adding a lock around the refresh" },
      { state: "review", secs: 20, detail: "Refreshes now share one in-flight request." },
    ],
  },
  // Two turns that end with a background shell still out: one the session waits on, one it doesn't.
  {
    project: "preview-env", title: "Preview environment", cwd: "~/Code/preview-env", offset: 9, cast: 61,
    segments: [
      { state: "working", secs: 10, detail: "Starting the preview deploy" },
      { state: "review", secs: 40, detail: "The box is still building. I'll pick up when it finishes.", shells: ["Wait for the preview deploy to finish"] },
      { state: "working", secs: 15, detail: "Importing the sample data" },
      { state: "review", secs: 20, detail: "The preview is up at preview-212.example.dev." },
    ],
  },
  {
    project: "marketing-site", title: "Pricing page copy", cwd: "~/Code/marketing-site", offset: 17, cast: 40,
    segments: [
      { state: "working", secs: 12, detail: "Editing src/pages/pricing.astro", shells: ["Start the dev server"] },
      { state: "review", secs: 45, detail: "The pricing page shows the new tiers. The dev server is up at :4321.", shells: ["Start the dev server"] },
    ],
  },
];

const BOOT = Date.now();

// only: show just these states, each desk frozen in one segment, so you don't wait for a state to
// come round. "shells" picks the segments with a background shell running, "flagged" each flagged desk once.
function frozen(only: Set<string>): Script[] {
  return SCRIPTS.flatMap((s) => s.segments
    .filter((g, i) => only.has(g.state) || (only.has("shells") && g.shells?.length) || (only.has("flagged") && s.flag && i === 0))
    .map((g, i): Script => ({ ...s, cast: s.cast + i, segments: [g] })));
}

export function demoAgents(now: number, only?: Set<string>): Agent[] {
  return (only ? frozen(only) : SCRIPTS).map((s, seat) => {
    const cycle = s.segments.reduce((n, g) => n + g.secs, 0);
    const elapsed = (now - BOOT) / 1000 + s.offset;
    const round = Math.floor(elapsed / cycle);
    let t = elapsed - round * cycle;
    let start = BOOT + (round * cycle - s.offset) * 1000;
    let seg = s.segments[0];
    for (const g of s.segments) {
      if (t < g.secs) { seg = g; break; }
      t -= g.secs;
      start += g.secs * 1000;
    }
    // A one-line script never changes, so its wait clock runs from the start instead of each cycle.
    if (s.segments.length === 1) start = BOOT - s.offset * 1000;
    // A session that ends comes back as a new session, so it gets a new character.
    const endsPerCycle = s.segments.some((g) => g.state === "ended") ? 1 : 0;
    const id = `demo-${s.project}-${s.cast}-${round * endsPerCycle}`;
    return {
      id,
      source: "demo",
      title: s.title,
      project: s.project,
      cwd: s.cwd,
      state: seg.state,
      since: start - (seg.padMin ?? 0) * 60_000,
      detail: seg.detail,
      helpers: (seg.helpers ?? []).map((label, i) => ({ id: `${id}-h${i}`, label })),
      shells: (seg.shells ?? []).map((label, i) => ({ id: `${id}-s${i}`, label })),
      manager: s.manager,
      flag: s.flag && { todo: `todo-${s.project}`, ...s.flag },
      seat,
    };
  });
}

// The demo's to-do list: one todo per flagged desk, at its rank, then one not tied to a session, which is
// the active one with its detail open, one waiting on another team, and one done a minute ago. Built from
// the desks on show, so ?only= keeps the list in step with the office.
const todo = (id: string, text: string, agentId: string | null, order: number | null, doneAt: number | null = null, waitingOn: WaitingOn | null = null): ListedTodo =>
  ({ id, text, agentId, kind: waitingOn ? "external" : "ask", detail: null, waitingOn, done: doneAt !== null, createdAt: BOOT, updatedAt: BOOT, doneAt, activeAt: null, order });
const CERT_DETAIL = "The staging certificate expires **Friday 09:00 UTC**. Renew it in the cloud console:\n\n" +
  "- Certificates, `staging.example.dev`, Renew\n- Then check the load balancer picked it up";

export function demoTodos(agents: Agent[], now: number): ListedTodo[] {
  const linked = agents.flatMap((a) => (a.flag ? [todo(a.flag.todo, a.flag.reason, a.id, a.flag.rank)] : [])).toSorted((x, y) => (x.order ?? 0) - (y.order ?? 0));
  return [
    ...linked,
    { ...todo("todo-cert", "Renew: the staging TLS certificate before Friday", null, (linked.at(-1)?.order ?? 0) + 1), detail: CERT_DETAIL, activeAt: BOOT },
    todo("todo-legal", "Hear back: legal on the license wording", null, (linked.at(-1)?.order ?? 0) + 2, null, { who: "Legal", since: now - 3 * 3600_000 }),
    todo("todo-refunds", "Tell: the payments team the refund fix ships today", null, null, now - 60_000),
  ];
}
