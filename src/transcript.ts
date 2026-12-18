// Reads the tail of a Claude Code session transcript (~/.claude/projects/<cwd>/<id>.jsonl):
// its AI title, the latest tool call, the latest assistant text, and the background tasks still open.

import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, isAbsolute } from "node:path";

const PROJECTS_DIR = join(homedir(), ".claude", "projects");
const TAIL_BYTES = 512 * 1024;

// A JSON object from the transcript. The format is undocumented, so every field is unknown until checked.
export type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

type ToolUse = { id: string; name: string; input: Rec; pending: boolean };
// A helper the session will hear back from: a background agent or a workflow. Monitors and background
// shells are left out: they only listen, and what they listen for may be CI, a reviewer, or you.
export type Task = { id: string; label: string; at: number };
// promptAt: when you last typed a prompt (a "user" record or a queued_command attachment with origin.kind
// "human"); promptUuid and promptText
// are that record's uuid and the start of what you typed.
// shells: background shells still running, labeled with the description Claude gave the command.
// model: the model of the latest reply. branch: the git branch of the latest record.
// queued: messages waiting in the session's queue for its next step; oldestQueuedAt: when the oldest joined it.
export type Transcript = {
  title: string; tool?: ToolUse; lastText: string; promptAt?: number; promptUuid?: string; promptText?: string;
  tasks?: Task[]; shells?: Task[]; model?: string; branch?: string; queued?: number; oldestQueuedAt?: number;
};

const cache = new Map<string, Transcript & { mtimeMs: number }>();

export const transcriptPath = (cwd: string, sessionId: string) =>
  join(PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);

async function readTail(path: string, size: number, most = TAIL_BYTES): Promise<string> {
  const fh = await open(path, "r");
  try {
    const len = Math.min(size, most);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    await fh.close();
  }
}

export async function readTranscript(path: string): Promise<Transcript> {
  try {
    const st = await stat(path);
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit;
    const out = { mtimeMs: st.mtimeMs, ...parseTail(await readTail(path, st.size)) };
    cache.set(path, out);
    return out;
  } catch {
    return { title: "", lastText: "" };
  }
}

function records(text: string): Rec[] {
  const recs: Rec[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try { recs.push(obj(JSON.parse(line))); } catch { /* partial first line */ }
  }
  return recs;
}

export function parseTail(text: string): Transcript {
  const recs = records(text);
  return { ...latest(recs), ...openTasks(recs), ...queueOf(recs) };
}

// One message of a conversation. A user message says who sent it: you (human), another session (peer,
// named in from), or a background task that finished. truncated: how many bytes were cut from the end.
export type Turn = {
  role: "user" | "assistant"; at: number | null; text: string;
  source?: "human" | "peer" | "task-notification"; from?: string; truncated?: number;
};
const TURN_BYTES = 16_384;
const LAST_TAIL_BYTES = 4 * 1024 * 1024;

export async function readLastTurns(path: string, exchanges: number): Promise<Turn[] | undefined> {
  try {
    const st = await stat(path);
    return lastTurns(await readTail(path, st.size, LAST_TAIL_BYTES), exchanges);
  } catch {
    return undefined;
  }
}

// The last few exchanges: each prompt, then the last thing the assistant said in reply, which is its report.
// Its narration between tool calls is left out. An exchange the tail cut in two has no prompt.
export function lastTurns(text: string, exchanges: number): Turn[] {
  const out: { prompt?: Turn; reply?: Turn; replyId?: string }[] = [];
  for (const rec of records(text)) {
    if (rec.isSidechain) continue;
    // A task that finished mid-turn is queued, and the turn goes on: it starts no exchange.
    const prompt = promptOf(rec);
    if (prompt && !(queuedOf(rec) && prompt.source === "task-notification")) { out.push({ prompt }); continue; }
    if (rec.type !== "assistant") continue;
    const said = contentOf(rec).flatMap((c) => (c.type === "text" && str(c.text)?.trim() ? [str(c.text) ?? ""] : []));
    if (!said.length) continue;
    let ex = out.at(-1);
    if (!ex) out.push((ex = {}));
    // Claude Code writes each block of a reply as its own record, all with the reply's message id.
    const id = str(obj(rec.message).id);
    if (ex.reply && id && ex.replyId === id) ex.reply.text += `\n\n${said.join("\n\n")}`;
    else ex.reply = { role: "assistant", at: timeOf(rec) || null, text: said.join("\n\n") };
    ex.replyId = id;
  }
  return out.slice(-exchanges).flatMap((ex) => [ex.prompt, ex.reply]).filter((t): t is Turn => t !== undefined).map(capTurn);
}

// A prompt sent while the session works reaches it mid-turn, recorded as a queued_command attachment
// that carries its own origin and text, not as a user record.
const queuedOf = (rec: Rec): Rec | undefined =>
  rec.type === "attachment" && obj(rec.attachment).type === "queued_command" ? obj(rec.attachment) : undefined;
// Who sent a prompt, as Claude Code marks it: human, peer, task-notification, or undefined when unmarked.
const originOf = (rec: Rec): string | undefined => str(obj((queuedOf(rec) ?? rec).origin).kind);
const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map(obj).map((c) => (c.type === "text" ? str(c.text) ?? "" : "")).join("\n") : "";

function promptOf(rec: Rec): Turn | undefined {
  const queued = queuedOf(rec);
  if (rec.type !== "user" && !queued) return undefined;
  const origin = obj((queued ?? rec).origin);
  const kind = str(origin.kind);
  const text = textOf(queued ? queued.prompt : obj(rec.message).content);
  const at = timeOf(rec) || null;
  if (kind === "peer") return { role: "user", at, source: "peer", from: str(origin.name), text: str(origin.body) ?? text };
  if (kind === "human" || kind === "task-notification") return { role: "user", at, source: kind, text };
  // Older transcripts mark no origin: a prompt is then a user message that isn't a tool result or meta text.
  // An unmarked queued command could be anyone's, so it isn't one.
  if (kind || queued || rec.isMeta || contentOf(rec).some((c) => c.type === "tool_result") || !text.trim()) return undefined;
  return { role: "user", at, source: "human", text };
}

function capTurn<T extends { text: string; truncated?: number }>(t: T): T {
  const bytes = Buffer.from(t.text);
  if (bytes.length <= TURN_BYTES) return t;
  const cut = bytes.length - TURN_BYTES;
  // Cutting mid-character leaves a replacement character, so drop it.
  return { ...t, text: `${bytes.subarray(0, TURN_BYTES).toString("utf8").replace(/\uFFFD$/, "")}\n… [cut ${cut} more bytes]`, truncated: cut };
}

// One prompt in a session, with the uuid of its transcript record: what you typed (source human), or what
// another session (peer, named in from) or a finished background task sent. A prompt sent mid-turn counts too.
export type Prompt = {
  uuid: string; at: number | null; text: string; source: "human" | "peer" | "task-notification"; from?: string; truncated?: number;
};

// Every prompt in the whole transcript, oldest first, each cut to 16 KiB. It reads the whole file, since a
// uuid a caller checks may be old: that takes about 100 ms for a 68 MB transcript.
export async function readPrompts(path: string): Promise<Prompt[] | undefined> {
  try {
    return promptsIn(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

// The first prompt you typed, for the scope of a session. It reads lines only until it finds one, so a long
// transcript isn't read whole.
export async function readFirstPrompt(path: string): Promise<string | undefined> {
  const fh = await open(path).catch(() => undefined);
  if (!fh) return undefined;
  try {
    for await (const line of fh.readLines({ autoClose: false })) {
      const p = promptLine(line);
      if (p?.source === "human") return p.text;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await fh.close();
  }
}

// Only records that carry an origin count, so an old transcript that marks none has no prompts here:
// a caller checking your words gets only what Claude Code marked as yours.
export const promptsIn = (text: string): Prompt[] => text.split("\n").flatMap((line) => promptLine(line) ?? []);

function promptLine(line: string): Prompt | undefined {
  // Most lines are replies, tool results, and bookkeeping. Parsing only these keeps a big file fast.
  if (!line.includes('"origin"')) return undefined;
  let rec: Rec;
  try { rec = obj(JSON.parse(line)); } catch { return undefined; }
  const uuid = str(rec.uuid);
  const t = uuid && !rec.isSidechain && originOf(rec) ? promptOf(rec) : undefined;
  return uuid && t?.source ? capTurn({ uuid, at: t.at, text: t.text, source: t.source, ...(t.from && { from: t.from }) }) : undefined;
}

// How often a topic comes up in the transcript tail, when it last did, and the words around that last time.
export type TopicHits = { hits: number; lastAt?: number; snippet: string };

export async function searchTranscript(path: string, topic: RegExp): Promise<TopicHits> {
  let text: string;
  try { text = await readTail(path, (await stat(path)).size); } catch { return { hits: 0, snippet: "" }; }
  return searchTail(text, topic);
}

// topic needs the g flag. Oldest first, so the last match seen is the newest.
export function searchTail(text: string, topic: RegExp): TopicHits {
  const out: TopicHits = { hits: 0, snippet: "" };
  for (const rec of records(text)) {
    for (const s of conversation(rec)) {
      for (const m of s.matchAll(topic)) {
        out.hits++;
        out.lastAt = timeOf(rec) || out.lastAt;
        out.snippet = short(s.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60).replace(/\s+/g, " ").trim(), 140);
      }
    }
  }
  return out;
}

// The conversation in a record: prompts, queued messages, replies, tool calls and their results, PR links.
// Not the request dumps and file snapshots, which repeat the system prompt and whole files.
function conversation(rec: Rec): string[] {
  const out: string[] = [];
  const add = (v: unknown) => { if (typeof v === "string" && v) out.push(v); };
  const content = obj(rec.message).content;
  if (rec.type === "user" || rec.type === "assistant") add(content);
  for (const c of contentOf(rec)) {
    add(c.text);
    if (c.type === "tool_use") add(JSON.stringify(c.input ?? {}));
    if (c.type === "tool_result") {
      add(c.content);
      if (Array.isArray(c.content)) for (const part of c.content) add(obj(part).text);
    }
  }
  if (rec.type === "queue-operation") add(rec.content);
  add(obj(rec.attachment).prompt);
  if (rec.type === "pr-link") { add(rec.prUrl); add(`${str(rec.prRepository) ?? ""}#${String(rec.prNumber ?? "")}`); }
  if (rec.type === "custom-title") add(rec.customTitle);
  if (rec.type === "ai-title") add(rec.aiTitle);
  return out;
}

const contentOf = (rec: Rec): Rec[] => {
  const content = obj(rec.message).content;
  return Array.isArray(content) ? content.map(obj) : [];
};
const timeOf = (rec: Rec) => Date.parse(str(rec.timestamp) ?? "");

// Walks the records newest first. A tool call is pending when no tool_result for it came after.
function latest(recs: Rec[]): Transcript {
  const out: Transcript = { title: "", lastText: "" };
  const answered = new Set<unknown>();
  for (const rec of recs.toReversed()) {
    if (out.title && out.tool && out.lastText && out.promptAt && out.model && out.branch) break;
    if (!out.title && rec.type === "ai-title") out.title = str(rec.aiTitle) ?? "";
    out.branch ??= str(rec.gitBranch) || undefined;
    // A reply Claude Code writes itself, such as an API error, has the model "<synthetic>".
    const model = rec.type === "assistant" ? str(obj(rec.message).model) : undefined;
    if (!out.model && model && model !== "<synthetic>") out.model = model;
    const content = contentOf(rec);
    if (rec.type === "user") for (const c of content) if (c.type === "tool_result") answered.add(c.tool_use_id);
    if (!out.promptAt && originOf(rec) === "human" && (rec.type === "user" || queuedOf(rec))) {
      out.promptAt = timeOf(rec) || undefined;
      out.promptUuid = str(rec.uuid);
      out.promptText = short(promptOf(rec)?.text.trim() ?? "", 200);
    }
    if (rec.type === "assistant") {
      const use = content.findLast((c) => c.type === "tool_use");
      if (!out.tool && use) out.tool = { id: str(use.id) ?? "", name: str(use.name) ?? "", input: obj(use.input), pending: !answered.has(use.id) };
      const said = content.map((c) => (c.type === "text" ? str(c.text) : undefined)).find((t) => t?.trim());
      if (!out.lastText && said) out.lastText = said;
    }
  }
  // HEAD names no branch: the checkout is detached.
  if (out.branch === "HEAD") out.branch = undefined;
  return out;
}

// The session's message queue, oldest first. Claude Code records each change as a queue-operation:
// enqueue adds a message, dequeue takes the oldest for the next step, remove takes a given one out
// (such as one absorbed into the turn already running), and popAll empties the queue. A message from
// another session is enqueued with no content but removed with it, so a remove of one that names no
// waiting message takes the oldest one without content. The tail may start after an enqueue, so a
// dequeue or remove with nothing to take is skipped.
function queueOf(recs: Rec[]): { queued: number; oldestQueuedAt?: number } {
  const waiting: { at: number; content: unknown }[] = [];
  for (const rec of recs) {
    if (rec.type !== "queue-operation") continue;
    if (rec.operation === "enqueue") waiting.push({ at: timeOf(rec) || 0, content: rec.content });
    else if (rec.operation === "dequeue") waiting.shift();
    else if (rec.operation === "remove") {
      const same = waiting.findIndex((w) => w.content === rec.content);
      const peer = typeof rec.content === "string" && rec.content.startsWith("<cross-session-message");
      const i = same >= 0 || !peer ? same : waiting.findIndex((w) => w.content === undefined);
      if (i >= 0) waiting.splice(i, 1);
    } else if (rec.operation === "popAll") waiting.length = 0;
  }
  return { queued: waiting.length, oldestQueuedAt: waiting[0]?.at || undefined };
}

// Walks the records oldest first. Claude Code records each launch in the tool result's toolUseResult,
// and says a task ended with a <task-notification> that carries a <status>, or with a TaskStop result.
// A background shell's launch has a backgroundTaskId instead, and it ends the same way.
function openTasks(recs: Rec[]): { tasks: Task[]; shells: Task[] } {
  const running = new Map<string, Task>();
  const shells = new Map<string, Task>();
  const descriptions = new Map<unknown, string>(); // tool_use id -> the description Claude gave the call
  const end = (id: string) => { running.delete(id); shells.delete(id); };
  for (const rec of recs) {
    const at = timeOf(rec) || 0;
    if (rec.type === "assistant") for (const c of contentOf(rec)) if (c.type === "tool_use") descriptions.set(c.id, str(obj(c.input).description) ?? "");
    if (rec.type === "user") {
      const r = obj(rec.toolUseResult);
      if (r.status === "async_launched" && typeof r.agentId === "string") {
        running.set(r.agentId, { id: r.agentId, label: String(r.description || "a helper"), at });
      } else if (r.status === "async_launched" && r.taskType === "local_workflow" && typeof r.taskId === "string") {
        running.set(r.taskId, { id: r.taskId, label: String(r.workflowName || "a workflow"), at });
      } else if (typeof r.backgroundTaskId === "string") {
        const use = contentOf(rec).find((c) => c.type === "tool_result")?.tool_use_id;
        shells.set(r.backgroundTaskId, { id: r.backgroundTaskId, label: descriptions.get(use) || "a shell", at });
      }
      if (typeof r.task_id === "string") end(r.task_id); // TaskStop
    }
    for (const note of notifications(rec)) {
      const id = note.match(/<task-id>(\w+)<\/task-id>/)?.[1];
      if (id && /<status>\w+<\/status>/.test(note)) end(id);
    }
  }
  return { tasks: [...running.values()], shells: [...shells.values()] };
}

// A notification is queued (a queue-operation), then delivered as a queued command or a user message.
function notifications(rec: Rec): string[] {
  const texts = [rec.type === "queue-operation" ? rec.content : undefined, obj(rec.attachment).prompt, rec.type === "user" ? obj(rec.message).content : undefined];
  return texts.filter((t): t is string => typeof t === "string" && t.includes("<task-notification>"));
}

export const short = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function shortPath(p: unknown, cwd: string): string {
  if (typeof p !== "string" || !p) return "";
  const rel = isAbsolute(p) ? relative(cwd, p) : p;
  return rel.startsWith("..") ? p.replace(homedir(), "~") : rel;
}

// Turns a tool call into a short phrase: "Editing src/auth.ts", "Running the tests".
export function describeTool(name: string, i: Rec, cwd: string): string {
  switch (name) {
    case "Bash": return i.description ? short(String(i.description)) : `Running ${short(String(i.command ?? ""), 60)}`;
    case "Edit": case "MultiEdit": return `Editing ${shortPath(i.file_path, cwd)}`;
    case "Write": return `Writing ${shortPath(i.file_path, cwd)}`;
    case "Read": return `Reading ${shortPath(i.file_path, cwd)}`;
    case "Grep": return `Searching for "${short(String(i.pattern ?? ""), 40)}"`;
    case "Glob": return `Finding files ${short(String(i.pattern ?? ""), 40)}`;
    case "Agent": case "Task": return `Delegating: ${short(String(i.description ?? i.subagent_type ?? "a subtask"), 60)}`;
    case "Skill": return `Running the ${String(i.skill)} skill`;
    case "WebFetch": return `Fetching ${short(String(i.url ?? ""), 60)}`;
    case "AskUserQuestion": {
      const question = Array.isArray(i.questions) ? str(obj(i.questions[0]).question) : undefined;
      return short(question ?? "Asking you a question");
    }
  }
  const [, server, tool] = name.match(/^mcp__(.+?)__(.+)$/) ?? [];
  if (server && tool) return `Using ${tool.replace(/_/g, " ")} (${server.replace(/^claude_ai_/, "")})`;
  return `Using ${name}`;
}

export function firstLine(text: string | undefined): string {
  const line = (text ?? "").split("\n").map((l) => l.replace(/^[#>*\-\s]+/, "").replace(/[*`_]/g, "").trim()).find(Boolean) ?? "";
  return short(line, 140);
}
