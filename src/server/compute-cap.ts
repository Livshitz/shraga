// Compute cap: every command the AGENT runs (Bash tool, durable jobs, scheduled bash) moves its own
// shell into a capped sibling cgroup, so a heavy analysis runs slower instead of starving the server
// and the other sessions. The server + Claude sessions + their MCP servers stay in `main/`, uncapped.
//
//   <service cgroup>/main/           server, claude CLIs, MCP servers
//   <service cgroup>/heavy/          all agent-run commands together: memory.max, swap.max, cpu.max, cpu.weight, pids.max
//   <service cgroup>/heavy/r<pid>/   ONE command: its own memory.max (jobMemoryMax, or the job's declared budget)
//
// One leaf per command, so an oversized command is OOM-killed alone. A single shared `heavy/` with a
// memory.high throttle zone let one 2 GB job (key-metrics snap.ts) hold every neighbour in reclaim stalls
// for an hour: the 09:00 reports sat at zero output until their timeouts (2026-12-17..20, card #577).
// So `heavy/` has no memory.high, only the box-safety ceiling.
//
// The shell joins its leaf by writing its own pid ($$) — no wrapper process, so the Bash tool's cwd/env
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
  /** Ceiling for ALL capped work together (~3.8GB box shared with the sessions). No memory.high: a group-wide
   *  throttle zone stalls every command in the group, not just the one that grew. */
  memoryMax = '2560M';
  /** Default ceiling for ONE command (its leaf); a job may declare its own (capShellPrefix(memoryMax)). */
  jobMemoryMax = '1G';
  /** Swap the capped work may use: unbounded swap is what turned one job into load 43. */
  swapMax = '256M';
  /** `quota period` in µs: 100000 100000 = one full CPU of the box's two. */
  cpuMax = '100000 100000';
  /** Relative to main/'s 100: under contention the sessions win 5:1. */
  cpuWeight = '20';
  pidsMax = '1024';
}

let heavyDir: string | null = null;
let jobMemoryMax = '1G';

/** Move every pid listed in `from` into `to` (pids that exited meanwhile are skipped). */
function movePids(from: string, to: string): void {
  for (const pid of readFileSync(path.join(from, 'cgroup.procs'), 'utf-8').split('\n').filter(Boolean)) {
    try { writeFileSync(path.join(to, 'cgroup.procs'), pid); } catch { /* exited meanwhile */ }
  }
}

/** Build `main/` + `heavy/` under our own (delegated) cgroup. Idempotent; returns null on success or the
 *  reason the cap is off. Must run before the server spawns long-lived children (they are moved anyway). */
export function initComputeCap(options?: Partial<ComputeCapOptions>): string | null {
  const o = { ...new ComputeCapOptions(), ...options };
  heavyDir = null;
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
    movePids(base, main);
    writeFileSync(path.join(base, 'cgroup.subtree_control'), '+cpu +memory +pids');

    // Same rule one level down: leaves hold the pids, so heavy/ must be empty before it hands controllers
    // down. A restart can find adopted jobs still in heavy/ itself (the pre-leaf layout): park them in r0.
    const heavy = path.join(base, 'heavy');
    mkdirSync(heavy, { recursive: true });
    const parked = path.join(heavy, 'r0');
    mkdirSync(parked, { recursive: true });
    movePids(heavy, parked);
    writeFileSync(path.join(heavy, 'cgroup.subtree_control'), '+cpu +memory +pids');
    const limits: Record<string, string> = {
      'memory.high': 'max', 'memory.max': o.memoryMax, 'memory.swap.max': o.swapMax,
      'cpu.max': o.cpuMax, 'cpu.weight': o.cpuWeight, 'pids.max': o.pidsMax,
    };
    for (const [file, value] of Object.entries(limits)) writeFileSync(path.join(heavy, file), value);
    heavyDir = heavy;
    jobMemoryMax = o.jobMemoryMax;
    console.log(`${PREFIX} on: ${heavy} (${Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(', ')}; per command memory.max=${jobMemoryMax})`);
    return null;
  } catch (e) {
    return `setup failed: ${(e as Error).message}`;
  }
}

/** Shell line that moves the running shell (and so everything it starts) into its own leaf of `heavy/`,
 *  capped at `memoryMax` (a job's declared budget, e.g. '2400M') or the default. Empty when the cap is off.
 *  Errors are swallowed: a failed move must never fail the command itself. */
export function capShellPrefix(memoryMax?: string): string {
  if (!heavyDir) return '';
  const mem = memoryMax && /^\d+[KMG]?$/.test(memoryMax) ? memoryMax : jobMemoryMax;
  // Sweep the leaves of commands that ended (rmdir only removes an EMPTY cgroup), then make ours.
  return `{ for d in '${heavyDir}'/r*/; do rmdir "$d"; done; d='${heavyDir}/r'$$; mkdir -p "$d" && echo ${mem} > "$d/memory.max" && echo $$ > "$d/cgroup.procs"; } 2>/dev/null\n`;
}

/** Test hook. */
export function resetComputeCap(): void { heavyDir = null; }
