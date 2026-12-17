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
    expect(readFileSync(path.join(svc, 'heavy', 'memory.max'), 'utf-8')).toBe('1G');
    expect(readFileSync(path.join(svc, 'heavy', 'cpu.max'), 'utf-8')).toBe('100000 100000');
    expect(capShellPrefix()).toContain(`echo $$ > '${path.join(svc, 'heavy', 'cgroup.procs')}'`);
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

  test('the prefix moves the shell for real and never fails the command', () => {
    const { root, svc, selfCgroup } = fakeCgroup(['101']);
    initComputeCap({ root, selfCgroup });
    const r = Bun.spawnSync(['/bin/sh', '-c', capShellPrefix() + 'echo $$; exit 7']);
    expect(r.exitCode).toBe(7);
    expect(readFileSync(path.join(svc, 'heavy', 'cgroup.procs'), 'utf-8').trim()).toBe(r.stdout.toString().trim());
    // Unwritable target: silent, command still runs.
    chmodSync(path.join(svc, 'heavy', 'cgroup.procs'), 0o444);
    const r2 = Bun.spawnSync(['/bin/sh', '-c', capShellPrefix() + 'echo ok']);
    expect(r2.stdout.toString()).toBe('ok\n');
    expect(r2.stderr.toString()).toBe('');
  });
});
