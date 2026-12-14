import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./config";

export type Result = { code: number; stdout: string; stderr: string };

/** How long a `gh` call may take when its caller gives no `timeoutMs`. */
export const GH_TIMEOUT_MS = 60_000;

/** The limit for a command whose caller gives none: GH_TIMEOUT_MS for `gh`, none for anything else. Tests shorten it (never lengthen it) with AGENT_GH_TIMEOUT_MS. */
export function defaultTimeoutMs(cmd: string[]): number | undefined {
  if (cmd[0] !== "gh") return undefined;
  const ms = process.env.AGENT_GH_TIMEOUT_MS ?? "";
  return /^[1-9]\d*$/.test(ms) ? Math.min(Number(ms), GH_TIMEOUT_MS) : GH_TIMEOUT_MS;
}

/**
 * Run a command and wait for it. This blocks the whole process (no timer, heartbeat or deadline runs meanwhile), so
 * anything that talks to the network needs a limit: `gh` always has one (defaultTimeoutMs), other commands get it from
 * `timeoutMs`. A command its limit ended returns code 124, whatever it exited with, and a stderr that starts with
 * `timed out after <n> s`: first, since most callers keep only the first line.
 */
export function run(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): Result {
  const timeout = opts.timeoutMs ?? defaultTimeoutMs(cmd);
  const p = Bun.spawnSync(cmd, {
    cwd: opts.cwd,
    stdin: opts.input !== undefined ? Buffer.from(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    // spawnSync waits on for a process that ignores the signal. `gh` leaves nothing to clean up, so it can't; git gets to
    // remove its lock files.
    killSignal: cmd[0] === "gh" ? "SIGKILL" : "SIGTERM",
  });
  const stdout = p.stdout.toString();
  const stderr = p.stderr.toString();
  if (p.exitedDueToTimeout) return { code: 124, stdout, stderr: `timed out after ${timeout! / 1000} s${stderr && `\n${stderr}`}` };
  return { code: p.exitCode ?? 124, stdout, stderr };
}

export function runOk(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}): string {
  const r = run(cmd, opts);
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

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
