// Whether Claude Code will ask to trust a folder before it starts there. It keeps the answer in
// ~/.claude.json under projects[<folder>].hasTrustDialogAccepted, and a trusted folder covers the folders
// inside it. This only reads that file: trusting a folder stays a choice you make in the prompt.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// true when the folder or one it sits in is trusted, false when none is, undefined when the file can't be read.
export async function folderTrusted(cwd: string): Promise<boolean | undefined> {
  let projects: Record<string, unknown>;
  try {
    const saved: unknown = JSON.parse(await readFile(join(homedir(), ".claude.json"), "utf8"));
    const p = typeof saved === "object" && saved !== null ? (saved as Record<string, unknown>).projects : undefined;
    if (typeof p !== "object" || p === null) return undefined;
    projects = p as Record<string, unknown>;
  } catch { return undefined; }
  for (let dir = cwd; ; dir = dirname(dir)) {
    const entry = projects[dir];
    if (typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).hasTrustDialogAccepted === true) return true;
    if (dirname(dir) === dir) return false;
  }
}
