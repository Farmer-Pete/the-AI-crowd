// How full a session's context is, and what it has cost today, from the usage Claude Code records
// with every reply. A transcript only grows, so each file is read once and then only its new bytes.
// Subagents write their own transcripts (<session>/subagents/agent-*.jsonl); their cost counts too.

import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type Usage = { contextTokens: number | null; contextWindow: number | null; contextPercent: number | null; costTodayUsd: number | null };

// API list prices in USD per million tokens: input, output, cache read. Cache writes cost 1.25x input for
// the 5-minute TTL and 2x for the 1-hour TTL, and fast mode doubles every rate. A model missing here
// has no known price, so a day it ran on has no cost.
const PRICES: Record<string, [input: number, output: number, cacheRead: number]> = {
  "claude-fable-5-2": [8, 40, 0.2], "claude-mythos-5-2": [8, 40, 0.2],
  "claude-fable-5-1": [10, 50, 0.25], "claude-mythos-5-1": [10, 50, 0.25],
  "claude-fable-5": [10, 50, 1], "claude-mythos-5": [10, 50, 1],
  "claude-opus-5-5": [4, 20, 0.2], "claude-opus-5": [5, 25, 0.5], "claude-opus-4-8": [5, 25, 0.5],
  "claude-sonnet-5-5": [2, 10, 0.1], "claude-sonnet-5": [2, 10, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
};
// Claude Haiku 5.5 charges 5x for a prompt over 100K tokens. A web search costs $10 per 1,000.
const HAIKU_LONG_PROMPT = 100_000;
const WEB_SEARCH_USD = 0.01;

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const num = (v: unknown) => (typeof v === "number" ? v : 0);

// The cost of one reply, or undefined when its model has no known price.
export function replyCost(model: string, u: Rec): number | undefined {
  const price = PRICES[model];
  if (!price) return undefined;
  const prompt = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
  const k = (u.speed === "fast" ? 2 : 1) * (model === "claude-haiku-5-5" && prompt > HAIKU_LONG_PROMPT ? 5 : 1);
  const [input, output, cacheRead] = price.map((p) => (p * k) / 1e6) as [number, number, number];
  const writes = obj(u.cache_creation);
  const hour = num(writes.ephemeral_1h_input_tokens);
  const fiveMin = "ephemeral_5m_input_tokens" in writes ? num(writes.ephemeral_5m_input_tokens) : num(u.cache_creation_input_tokens) - hour;
  return num(u.input_tokens) * input + num(u.output_tokens) * output + num(u.cache_read_input_tokens) * cacheRead
    + fiveMin * input * 1.25 + hour * input * 2 + num(obj(u.server_tool_use).web_search_requests) * WEB_SEARCH_USD;
}

// The local calendar day of a timestamp, as YYYY-MM-DD.
const dayOf = (ms: number) => new Date(ms).toLocaleDateString("sv");

type FileState = {
  offset: number;
  rest: string; // a line still being written
  replies: Set<string>; // Claude Code writes each reply once per content block, all with the same usage
  cost: Map<string, number>; // day -> USD
  unpriced: Set<string>; // days with a reply from a model that has no price
  context?: { tokens: number; model: string };
};
const files = new Map<string, FileState>();

// Reads what the file gained since the last call and adds it to its totals.
async function scanFile(path: string): Promise<FileState | undefined> {
  let size: number;
  try { size = (await stat(path)).size; } catch { return undefined; }
  let s = files.get(path);
  if (!s || size < s.offset) files.set(path, (s = { offset: 0, rest: "", replies: new Set(), cost: new Map(), unpriced: new Set() }));
  if (size === s.offset) return s;
  const fh = await open(path, "r");
  let text: string;
  try {
    const buf = Buffer.alloc(size - s.offset);
    await fh.read(buf, 0, buf.length, s.offset);
    text = s.rest + buf.toString("utf8");
  } finally {
    await fh.close();
  }
  s.offset = size;
  const lines = text.split("\n");
  s.rest = lines.pop() ?? "";
  for (const line of lines) if (line.includes(`"usage"`) && line.includes(`"assistant"`)) addReply(s, line);
  return s;
}

function addReply(s: FileState, line: string) {
  let rec: Rec;
  try { rec = obj(JSON.parse(line)); } catch { return; }
  const message = obj(rec.message);
  const model = typeof message.model === "string" ? message.model : "";
  if (rec.type !== "assistant" || !model || model === "<synthetic>") return;
  const u = obj(message.usage);
  if (!rec.isSidechain) s.context = { tokens: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens), model };
  const key = String(rec.requestId ?? message.id ?? "");
  if (!key || s.replies.has(key)) return;
  s.replies.add(key);
  const day = dayOf(Date.parse(String(rec.timestamp ?? "")) || 0);
  const cost = replyCost(model, u);
  if (cost === undefined) s.unpriced.add(day);
  else s.cost.set(day, (s.cost.get(day) ?? 0) + cost);
}

// Context windows by model, from the catalog Claude Code caches. Undocumented, so read defensively.
const CATALOG_DIR = join(homedir(), ".claude", "cache", "model-catalog");
let windows: { at: number; map: Map<string, number> } = { at: 0, map: new Map() };
async function contextWindow(model: string): Promise<number | undefined> {
  if (Date.now() - windows.at > 60_000) {
    const map = new Map<string, number>();
    try {
      for (const f of (await readdir(CATALOG_DIR)).filter((n) => n.endsWith(".json"))) {
        const models = obj(obj(obj(JSON.parse(await readFile(join(CATALOG_DIR, f), "utf8"))).catalog).config).models;
        for (const m of Array.isArray(models) ? models.map(obj) : []) {
          const max = obj(m.runtime).max_input_tokens;
          if (typeof m.id === "string" && typeof max === "number") map.set(m.id, max);
        }
      }
    } catch { /* no catalog: windows stay unknown */ }
    windows = { at: Date.now(), map };
  }
  return windows.map.get(model);
}

// path: the session's transcript. Its subagents' transcripts sit in a folder named after it.
export async function readUsage(path: string, now = Date.now()): Promise<Usage> {
  const main = await scanFile(path);
  let subs: string[] = [];
  try { subs = (await readdir(path.replace(/\.jsonl$/, "/subagents"))).filter((f) => f.endsWith(".jsonl")); } catch { /* no subagents */ }
  const all = [main, ...(await Promise.all(subs.map((f) => scanFile(path.replace(/\.jsonl$/, `/subagents/${f}`)))))];
  const today = dayOf(now);
  const states = all.filter((s): s is FileState => s !== undefined);
  const spent = states.some((s) => s.unpriced.has(today)) || !main ? null : states.reduce((n, s) => n + (s.cost.get(today) ?? 0), 0);
  const ctx = main?.context;
  const window = ctx ? (await contextWindow(ctx.model)) ?? null : null;
  return {
    contextTokens: ctx?.tokens ?? null,
    contextWindow: window,
    contextPercent: ctx && window ? Math.round((ctx.tokens / window) * 1000) / 10 : null,
    costTodayUsd: spent === null ? null : Math.round(spent * 100) / 100,
  };
}
