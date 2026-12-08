import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";

export type Result = { code: number; stdout: string; stderr: string };

export function run(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): Result {
  const p = Bun.spawnSync(cmd, {
    cwd: opts.cwd,
    stdin: opts.input !== undefined ? Buffer.from(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs,
  });
  return { code: p.exitCode ?? 124, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

export function runOk(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): string {
  const r = run(cmd, opts);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/**
 * Keep URLs and long output out of state.json, the digest and the dashboard: URLs become <url>, whitespace runs one
 * space, and past `max` chars only the end is kept (where a command's error usually is).
 */
export const clean = (s: string, max = 300) => {
  const t = s.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
};

export function log(msg: string) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.error(line);
  try {
    mkdirSync(PATHS.logs, { recursive: true });
    appendFileSync(join(PATHS.logs, "pump.log"), line + "\n");
  } catch {}
}

export function memAvailableMb(): number {
  const text = require("node:fs").readFileSync("/proc/meminfo", "utf8") as string;
  const m = text.match(/^MemAvailable:\s+(\d+) kB/m);
  return m ? Math.round(Number(m[1]) / 1024) : 0;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every live process descending from `pid`, from /proc (Linux), found before any of them is signalled. */
function descendants(pid: number): number[] {
  const kids = new Map<number, number[]>();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8");
      // "pid (comm) state ppid …"; comm may hold spaces or parentheses, so read after its last ")".
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
    } catch {}
  }
  const out: number[] = [];
  for (const stack = [pid]; stack.length; ) for (const c of kids.get(stack.pop()!) ?? []) out.push(c), stack.push(c);
  return out;
}

/**
 * Signal `pid` and everything under it, whatever process group each one put itself in. The deepest go first, so a
 * parent (such as the flock holding a lock) is never signalled before the processes it is waiting for.
 */
export function killTree(pid: number, signal: NodeJS.Signals) {
  for (const p of [...descendants(pid)].reverse().concat(pid)) {
    try {
      process.kill(p, signal);
    } catch {}
  }
}
