import { test, expect, describe, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initComputeCap, capShellPrefix, resetComputeCap } from '../compute-cap.ts';
import { buildHooks } from '../hooks.ts';

/** A fake cgroup v2 tree: <root>/svc with the given pids, and a /proc/self/cgroup pointing at it. */
function fakeCgroup(pids: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'cg-'));
  const svc = path.join(root, 'svc');
  mkdirSync(svc);
  writeFileSync(path.join(svc, 'cgroup.procs'), pids.join('\n') + '\n');
  writeFileSync(path.join(svc, 'cgroup.subtree_control'), '');
  // heavy/ as a pre-leaf restart finds it: one adopted job still in it
  mkdirSync(path.join(svc, 'heavy'));
  writeFileSync(path.join(svc, 'heavy', 'cgroup.procs'), '201\n');
  const selfCgroup = path.join(root, 'self');
  writeFileSync(selfCgroup, '0::/svc\n');
  return { root, svc, selfCgroup };
}

async function bashInput(command: string) {
  for (const m of buildHooks({ offload: undefined }).PreToolUse!) {
    if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test('Bash')) continue;
    for (const h of m.hooks) {
      const r: any = await h({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as any, undefined, { signal: new AbortController().signal });
      if (r?.hookSpecificOutput?.updatedInput) return r.hookSpecificOutput.updatedInput.command;
    }
  }
  return null;
}

afterEach(() => resetComputeCap());

describe('compute cap', () => {
  test('delegated: builds main/ + heavy/, moves our pids out of the root, writes the limits', () => {
    const { root, svc, selfCgroup } = fakeCgroup(['101', '102']);
    expect(initComputeCap({ root, selfCgroup })).toBeNull();
    expect(readFileSync(path.join(svc, 'cgroup.subtree_control'), 'utf-8')).toBe('+cpu +memory +pids');
    // A plain file stands in for cgroup.procs, so the last write wins: the last pid moved.
    expect(readFileSync(path.join(svc, 'main', 'cgroup.procs'), 'utf-8')).toBe('102');
    expect(readFileSync(path.join(svc, 'heavy', 'memory.max'), 'utf-8')).toBe('2560M');
    // no group-wide throttle zone: it stalled every neighbour of one big job (#577)
    expect(readFileSync(path.join(svc, 'heavy', 'memory.high'), 'utf-8')).toBe('max');
    expect(readFileSync(path.join(svc, 'heavy', 'cpu.max'), 'utf-8')).toBe('100000 100000');
    // heavy/ hands controllers to its leaves, so its own pids were parked in r0 first
    expect(readFileSync(path.join(svc, 'heavy', 'cgroup.subtree_control'), 'utf-8')).toBe('+cpu +memory +pids');
    expect(readFileSync(path.join(svc, 'heavy', 'r0', 'cgroup.procs'), 'utf-8')).toBe('201');
  });

  test('a second init from inside main/ resolves the same service cgroup', () => {
    const { root, svc, selfCgroup } = fakeCgroup(['101']);
    expect(initComputeCap({ root, selfCgroup })).toBeNull();
    writeFileSync(selfCgroup, '0::/svc/main\n');
    expect(initComputeCap({ root, selfCgroup })).toBeNull();
    expect(existsSync(path.join(svc, 'main', 'main'))).toBe(false);
  });

  test('not delegated: reports why, prefix stays empty, Bash is untouched', async () => {
    const { root, svc, selfCgroup } = fakeCgroup(['101']);
    chmodSync(path.join(svc, 'cgroup.subtree_control'), 0o444);
    expect(initComputeCap({ root, selfCgroup })).toContain('Delegate=yes');
    expect(capShellPrefix()).toBe('');
    expect(await bashInput('python3 an.py')).toBeNull();
  });

  test('no cgroup v2 (macOS): off', () => {
    expect(initComputeCap({ selfCgroup: '/nonexistent/cgroup' })).toContain('setup failed');
    expect(capShellPrefix()).toBe('');
  });

  test('on: every Bash command joins heavy/ first, original command intact', async () => {
    const { root, selfCgroup } = fakeCgroup(['101']);
    initComputeCap({ root, selfCgroup });
    const cmd = await bashInput('python3 an.py');
    expect(cmd).toBe(capShellPrefix() + 'python3 an.py');
  });

  test('each command gets its own leaf with its own memory.max; the command never fails', () => {
    const { root, svc, selfCgroup } = fakeCgroup(['101']);
    initComputeCap({ root, selfCgroup });
    const r = Bun.spawnSync(['/bin/sh', '-c', capShellPrefix() + 'echo $$; exit 7']);
    expect(r.exitCode).toBe(7);
    const leaf = path.join(svc, 'heavy', 'r' + r.stdout.toString().trim());
    expect(readFileSync(path.join(leaf, 'cgroup.procs'), 'utf-8').trim()).toBe(r.stdout.toString().trim());
    expect(readFileSync(path.join(leaf, 'memory.max'), 'utf-8').trim()).toBe('1G');
    // a job's declared budget wins; a malformed one falls back to the default (never reaches the shell)
    const big = Bun.spawnSync(['/bin/sh', '-c', capShellPrefix('2400M') + 'echo $$']);
    expect(readFileSync(path.join(svc, 'heavy', 'r' + big.stdout.toString().trim(), 'memory.max'), 'utf-8').trim()).toBe('2400M');
    expect(capShellPrefix('1G; rm -rf /')).toBe(capShellPrefix());
    // Unwritable heavy/: silent, command still runs.
    chmodSync(path.join(svc, 'heavy'), 0o555);
    const r2 = Bun.spawnSync(['/bin/sh', '-c', capShellPrefix() + 'echo ok']);
    chmodSync(path.join(svc, 'heavy'), 0o755);
    expect(r2.stdout.toString()).toBe('ok\n');
    expect(r2.stderr.toString()).toBe('');
  });
});
