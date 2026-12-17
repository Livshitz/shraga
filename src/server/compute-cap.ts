// Compute cap: every command the AGENT runs (Bash tool, durable jobs, scheduled bash) moves its own
// shell into a capped sibling cgroup, so a heavy analysis runs slower instead of starving the server
// and the other sessions. The server + Claude sessions + their MCP servers stay in `main/`, uncapped.
//
//   <service cgroup>/main/   server, claude CLIs, MCP servers
//   <service cgroup>/heavy/  agent-run commands: memory.high/max, swap.max, cpu.max, cpu.weight, pids.max
//
// The shell joins `heavy/` by writing its own pid ($$) — no wrapper process, so the Bash tool's cwd/env
// persistence, kill-by-pid and job adoption all work unchanged; children inherit the cgroup.
// Needs the unit to delegate its cgroup (`Delegate=yes`): systemd then hands the subtree to the
// service user. Without it (dev Mac, undelegated unit) init reports why and every prefix is empty.
import { readFileSync, writeFileSync, mkdirSync, accessSync, constants } from 'node:fs';
import path from 'node:path';

const PREFIX = '[compute-cap]';

export class ComputeCapOptions {
  /** cgroup v2 mount point. */
  root = '/sys/fs/cgroup';
  /** Where to read this process's cgroup from. */
  selfCgroup = '/proc/self/cgroup';
  /** Throttle above this: the job crawls (reclaim + swap-in stalls) but lives. ~3.8GB box shared with the sessions. */
  memoryHigh = '768M';
  /** OOM-kill inside `heavy/` only, above this. */
  memoryMax = '1G';
  /** Swap the capped work may use: unbounded swap is what turned one job into load 43. */
  swapMax = '256M';
  /** `quota period` in µs: 100000 100000 = one full CPU of the box's two. */
  cpuMax = '100000 100000';
  /** Relative to main/'s 100: under contention the sessions win 5:1. */
  cpuWeight = '20';
  pidsMax = '1024';
}

let procsFile: string | null = null;

/** Build `main/` + `heavy/` under our own (delegated) cgroup. Idempotent; returns null on success or the
 *  reason the cap is off. Must run before the server spawns long-lived children (they are moved anyway). */
export function initComputeCap(options?: Partial<ComputeCapOptions>): string | null {
  const o = { ...new ComputeCapOptions(), ...options };
  procsFile = null;
  try {
    const line = readFileSync(o.selfCgroup, 'utf-8').split('\n').find((l) => l.startsWith('0::'));
    if (!line) return 'no cgroup v2 entry (not Linux / hybrid hierarchy)';
    let base = path.join(o.root, line.slice(3).trim());
    // Restarted in-place (or init called twice): we already live in main/, the service cgroup is its parent.
    if (path.basename(base) === 'main') base = path.dirname(base);
    try { accessSync(path.join(base, 'cgroup.subtree_control'), constants.W_OK); }
    catch { return `cgroup ${base} not delegated to us (unit needs Delegate=yes)`; }

    // "No internal processes": a cgroup that hands controllers down may hold no pids itself.
    const main = path.join(base, 'main');
    mkdirSync(main, { recursive: true });
    const pids = readFileSync(path.join(base, 'cgroup.procs'), 'utf-8').split('\n').filter(Boolean);
    for (const pid of pids) {
      try { writeFileSync(path.join(main, 'cgroup.procs'), pid); } catch { /* exited meanwhile */ }
    }
    writeFileSync(path.join(base, 'cgroup.subtree_control'), '+cpu +memory +pids');

    const heavy = path.join(base, 'heavy');
    mkdirSync(heavy, { recursive: true });
    const limits: Record<string, string> = {
      'memory.high': o.memoryHigh, 'memory.max': o.memoryMax, 'memory.swap.max': o.swapMax,
      'cpu.max': o.cpuMax, 'cpu.weight': o.cpuWeight, 'pids.max': o.pidsMax,
    };
    for (const [file, value] of Object.entries(limits)) writeFileSync(path.join(heavy, file), value);
    procsFile = path.join(heavy, 'cgroup.procs');
    console.log(`${PREFIX} on: ${heavy} (${Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(', ')})`);
    return null;
  } catch (e) {
    return `setup failed: ${(e as Error).message}`;
  }
}

/** Shell line that moves the running shell (and so everything it starts) into `heavy/`. Empty when the
 *  cap is off. Errors are swallowed: a failed move must never fail the command itself. */
export function capShellPrefix(): string {
  return procsFile ? `{ echo $$ > '${procsFile}'; } 2>/dev/null\n` : '';
}

/** Test hook. */
export function resetComputeCap(): void { procsFile = null; }
