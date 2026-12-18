// Which session made an API request. A manager runs curl from its Bash tool, so the request's TCP
// connection leads to the curl process, and its parent processes lead up to a Claude Code process the
// registry lists. lsof finds the process on the other end of the connection; ps gives the parents.
// About 0.1 s, so the server asks only for writes and waits, never on the page's hot path. Both tools are
// called by their full paths, since the server's PATH may lack /usr/sbin.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Caller } from "./events.ts";

const run = promisify(execFile);

// clientPort: the request's remote port. sessions: each registered Claude Code pid and its session.
export async function findCaller(clientPort: number | undefined, sessions: Map<number, { id: string; name: string | null }>): Promise<Caller | null> {
  if (!clientPort) return null;
  let pid: number | undefined;
  try {
    const { stdout } = await run("/usr/sbin/lsof", ["-nP", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fp"], { timeout: 2000 });
    pid = stdout.split("\n").filter((l) => l.startsWith("p")).map((l) => Number(l.slice(1))).find((p) => p !== process.pid);
  } catch { return null; }
  if (!pid) return null;
  const parents = new Map<number, number>();
  try {
    const { stdout } = await run("/bin/ps", ["-A", "-o", "pid=,ppid="], { timeout: 2000 });
    for (const line of stdout.trim().split("\n")) {
      const [p, pp] = line.trim().split(/\s+/).map(Number);
      if (p && pp !== undefined) parents.set(p, pp);
    }
  } catch { /* no parents: the caller is just its pid */ }
  for (let p: number | undefined = pid, hops = 0; p && p > 1 && hops < 32; p = parents.get(p), hops++) {
    const s = sessions.get(p);
    if (s) return { pid, agent: s.id, name: s.name };
  }
  return { pid, agent: null, name: null };
}
