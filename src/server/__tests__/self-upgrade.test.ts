import { describe, test, expect, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SelfUpgrade } from '../self-upgrade/index.ts';

// The preflight is the safety of this feature: once the supervisor is detached it will happily
// rewrite package.json and bounce the service, so every "don't" has to be caught BEFORE the
// hand-off. These tests drive the real blocker logic against real directory layouts.

const made: string[] = [];
function deployment(pkg: Record<string, unknown>, opts: { link?: boolean; nodeModules?: boolean } = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'shraga-upgrade-'));
  made.push(root);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2));
  if (opts.link || opts.nodeModules) {
    mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    const target = path.join(root, 'node_modules', 'shraga');
    if (opts.link) {
      const real = mkdtempSync(path.join(tmpdir(), 'shraga-checkout-'));
      made.push(real);
      symlinkSync(real, target);
    } else {
      mkdirSync(target, { recursive: true });
    }
  }
  return root;
}

function subject(appRoot: string, over: Record<string, unknown> = {}) {
  return new SelfUpgrade({
    appRoot,
    restartCmd: 'true',
    reportFile: path.join(appRoot, '.self-upgrade', 'report.json'),
    lockFile: path.join(appRoot, '.self-upgrade', 'in-flight.json'),
    ...over,
  });
}

afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('SelfUpgrade preflight', () => {
  test('reads the pinned version, ignoring a range prefix', () => {
    const root = deployment({ dependencies: { shraga: '^0.1.33' } });
    expect(subject(root).currentVersion()).toBe('0.1.33');
  });

  test('a clean npm consumer has no blockers', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    expect(subject(root).blockers()).toEqual([]);
  });

  test('refuses a source checkout (shraga is not a dependency of itself)', () => {
    const root = deployment({ name: 'shraga', version: '0.1.33' });
    expect(subject(root).blockers().join()).toContain('not a declared dependency');
  });

  test('refuses when node_modules/shraga is a dev symlink', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { link: true });
    expect(subject(root).blockers().join()).toContain('symlink');
  });

  test('refuses without a restart command — an installed version would never run', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    expect(subject(root, { restartCmd: '' }).blockers().join()).toContain('restart command');
  });

  test('refuses while another upgrade is in flight, but ignores an abandoned marker', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const lockFile = path.join(root, 'in-flight.json');
    writeFileSync(lockFile, JSON.stringify({ target: '0.1.40', startedAt: 'now', at: Date.now() }));
    expect(subject(root, { lockFile }).blockers().join()).toContain('already in flight');

    writeFileSync(lockFile, JSON.stringify({ target: '0.1.40', startedAt: 'old', at: Date.now() - 60 * 60 * 1000 }));
    expect(subject(root, { lockFile }).blockers()).toEqual([]);
  });

  test('refuses when the supervisor script is missing — a detached spawn fails invisibly', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const blockers = subject(root, { supervisorScript: path.join(root, 'nope.sh') }).blockers();
    expect(blockers.join()).toContain('supervisor missing');
  });

  test('refuses when python3 is unavailable — the supervisor edits package.json with it', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const blockers = subject(root, { hasPython3: () => false }).blockers();
    expect(blockers.join()).toContain('python3');
  });

  test('start() refuses a blocked deployment without spawning anything', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { link: true });
    const s = subject(root);
    const plan = await s.start({ version: '0.1.40' });
    expect(plan.started).toBe(false);
    expect(plan.reason).toContain('symlink');
    expect(existsSync(path.join(root, '.self-upgrade', 'in-flight.json'))).toBe(false);
  });

  test('start() is a no-op when already on the requested version', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const plan = await subject(root).start({ version: '0.1.33' });
    expect(plan.started).toBe(false);
    expect(plan.reason).toContain('already on 0.1.33');
  });
});

describe('SelfUpgrade vs running jobs', () => {
  test('refuses while a scheduled job is mid-run — the restart would kill it', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const s = subject(root, { runningJobs: () => ['morning-social-recon'] });

    expect(s.blockers().join(' ')).toContain('morning-social-recon');
    const plan = await s.start({ version: '0.1.99' });
    expect(plan.started).toBe(false);
    expect(plan.reason).toContain('kill them mid-flight');
  });

  test('force overrides it — an owner may still want the upgrade now', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const s = subject(root, { runningJobs: () => ['morning-social-recon'] });

    expect(s.blockers({ force: true }).join(' ')).not.toContain('morning-social-recon');
  });

  test('an idle scheduler blocks nothing', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    expect(subject(root, { runningJobs: () => [] }).blockers()).toEqual([]);
  });

  // The scheduler check above never saw a Slack/web turn, so upgrades cut live replies off
  // mid-sentence (`exited with code 143`). Interactive turns are held session locks, not jobs.
  test('refuses while an interactive turn is in flight — the restart would cut the reply off', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const s = subject(root, { runningJobs: () => [], runningTurns: () => 1 });

    expect(s.blockers().join(' ')).toContain('agent turn(s) in flight');
    const plan = await s.start({ version: '0.1.99' });
    expect(plan.started).toBe(false);
    expect(plan.reason).toContain('cut the reply off mid-stream');
  });

  test('force overrides the in-flight-turn block too', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const s = subject(root, { runningJobs: () => [], runningTurns: () => 3 });

    expect(s.blockers({ force: true }).join(' ')).not.toContain('agent turn');
  });
});

describe('SelfUpgrade report delivery', () => {
  test('delivers a report exactly once — a second boot has nothing left to announce', () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const reportFile = path.join(root, 'report.json');
    writeFileSync(reportFile, JSON.stringify({
      status: 'reverted', detail: 'failed verification', from: '0.1.33', target: '0.1.34',
      installed: '0.1.33', package: 'shraga', log: '/tmp/x.log', finishedAt: '2026-08-16T00:00:00Z',
    }));
    const s = subject(root, { reportFile });

    expect(s.deliverPendingReport()?.status).toBe('reverted');
    expect(s.deliverPendingReport()).toBeNull();
  });

  // The real sequence on a SUCCESSFUL upgrade: supervisor restarts us, we boot and look for a
  // report that does not exist yet, and only then (after the soak) does the supervisor write it.
  // Boot-time delivery alone therefore never fires, and the in-flight marker blocks retries until
  // it ages out. Delivery must keep watching while the marker is live.
  test('a report written AFTER boot is still delivered, and clears the in-flight marker', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const reportFile = path.join(root, '.self-upgrade', 'report.json');
    const lockFile = path.join(root, '.self-upgrade', 'in-flight.json');
    mkdirSync(path.dirname(reportFile), { recursive: true });
    writeFileSync(lockFile, JSON.stringify({ target: '0.1.34', startedAt: new Date().toISOString(), at: Date.now() }));
    const s = subject(root, { reportFile, lockFile, reportPollMs: 10 });

    expect(s.deliverPendingReport()).toBeNull();   // nothing to announce yet — the watch starts here
    expect(s.inFlight()).not.toBeNull();

    writeFileSync(reportFile, JSON.stringify({
      status: 'ok', detail: 'upgraded to 0.1.34 and verified for 60s', from: '0.1.33', target: '0.1.34',
      installed: '0.1.34', package: 'shraga', log: '/tmp/x.log', finishedAt: '2026-08-21T00:00:00Z',
    }));
    await new Promise((r) => setTimeout(r, 120));

    expect(existsSync(reportFile)).toBe(false);    // consumed => the owner was told
    expect(s.inFlight()).toBeNull();               // and a further upgrade is not blocked
  });

  // Seen on feedox (0.1.170): boot found a LEFTOVER report from the previous upgrade (0.1.168),
  // delivered it, kept the live 0.1.170 marker (correct) — but never watched for the 0.1.170 report,
  // so that marker blocked every retry until it aged out.
  test('after delivering a leftover report, it still watches for the live upgrade\'s report', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const reportFile = path.join(root, '.self-upgrade', 'report.json');
    const lockFile = path.join(root, '.self-upgrade', 'in-flight.json');
    mkdirSync(path.dirname(reportFile), { recursive: true });
    const rep = (v: string) => JSON.stringify({ status: 'ok', detail: `upgraded to ${v}`, from: '0.1.32', target: v, installed: v, package: 'shraga', log: '/tmp/x.log', finishedAt: '2026-08-21T00:00:00Z' });
    writeFileSync(reportFile, rep('0.1.33'));
    writeFileSync(lockFile, JSON.stringify({ target: '0.1.34', startedAt: new Date().toISOString(), at: Date.now() }));
    const s = subject(root, { reportFile, lockFile, reportPollMs: 10 });

    expect(s.deliverPendingReport()?.target).toBe('0.1.33');   // the leftover
    expect(s.inFlight()?.target).toBe('0.1.34');               // live marker kept

    writeFileSync(reportFile, rep('0.1.34'));
    await new Promise((r) => setTimeout(r, 120));
    expect(existsSync(reportFile)).toBe(false);
    expect(s.inFlight()).toBeNull();
  });

  // A failed install never restarts the service, so no boot ever looks for the report. The process
  // that started the upgrade must collect it itself, or the marker blocks every retry for 30m.
  test('a failed install (no restart) clears the in-flight marker in the process that started it', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const registry = Bun.serve({ port: 0, fetch: () => Response.json({ version: '0.1.34' }) });
    const supervisorScript = path.join(root, 'fake-supervisor.sh');
    writeFileSync(supervisorScript, `printf '{"status":"failed","detail":"install failed","from":"0.1.33","target":"0.1.34","installed":"0.1.33","package":"shraga","log":"x","finishedAt":"t"}' > "$REPORT"`);
    try {
      const s = subject(root, { supervisorScript, registry: `http://127.0.0.1:${registry.port}`, reportPollMs: 10, hasPython3: () => true, runningJobs: () => [], runningTurns: () => 0 });
      expect((await s.start({ version: '0.1.34' })).started).toBe(true);
      expect(s.inFlight()).not.toBeNull();
      for (let i = 0; i < 100 && s.inFlight(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(s.inFlight()).toBeNull();
      expect(s.blockers()).toEqual([]);
    } finally { registry.stop(true); }
  });
});

// The supervisor is a shell script that runs detached, so it is exercised the only honest way:
// by running it, against a fake deployment and a fake health endpoint we control.
describe('supervisor.sh', () => {
  const script = path.join(import.meta.dir, '..', 'self-upgrade', 'supervisor.sh');

  // A shared CI runner is slower than any dev machine, and every knob here is a REAL wall-clock
  // wait inside a shell script. CI stretches the scheduler tests the same way (SCHED_TEST_SCALE in
  // ci.yml); these were never wired into it, so a runner that lost a 5s probe race reported
  // "revert-failed" for a revert that was merely slow. Scale the script's waits AND each test's
  // budget by the same factor, so the ratios the assertions depend on stay identical.
  const SCALE = Math.max(1, parseInt(process.env.SCHED_TEST_SCALE || '1', 10) || 1);
  const secs = (n: number) => String(n * SCALE);
  const budget = (ms: number) => ms * SCALE;

  async function runSupervisor(env: Record<string, string>, healthVersion: () => string | null, killMs = budget(25_000)): Promise<string> {
    const server = Bun.serve({
      port: 0,
      fetch() {
        const v = healthVersion();
        return v === null ? new Response('down', { status: 503 }) : Response.json({ version: v });
      },
    });
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      proc = Bun.spawn(['bash', script], {
        env: { ...process.env, PROBE_EVERY: '0.5', HEALTH_URL: `http://127.0.0.1:${server.port}/api/version`, ...env },
        stdout: 'pipe', stderr: 'pipe',
      });
      // The child MUST NOT outlive the test. When bun's per-test timeout fires it abandons this
      // await, afterEach deletes the temp root, and the abandoned continuation then throws ENOENT
      // as an "Unhandled error between tests" — which poisons every LATER file in the run. Measured
      // 2026-09-08: two slow supervisor tests turned into 52 failures across the suite. Bounding it
      // here means a slow supervisor fails its own assertion with its own log, and nothing else.
      const kill = setTimeout(() => proc?.kill("SIGKILL"), killMs);
      try { await proc.exited; } finally { clearTimeout(kill); }
    } finally { server.stop(true); }
    // The script's only diagnostic channel. Without it a CI-only "revert-failed" is unfalsifiable.
    const log = `${env.REPORT.replace(/\.json$/, '')}.log`;
    return existsSync(log) ? readFileSync(log, 'utf8') : '(no supervisor log)';
  }

  /** Read the report, printing the supervisor's own log first when it is not what we expected. */
  function readReport(file: string, log: string): Record<string, string> {
    if (!existsSync(file)) { console.error(log); throw new Error(`supervisor wrote no report at ${file}`); }
    const r = JSON.parse(readFileSync(file, 'utf8'));
    if (r.status !== 'ok' && r.status !== 'reverted') console.error(log);
    return r;
  }

  test('reverts package.json when the new version never reports in', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    // `bun install` is stubbed with `true` and the "service" never flips version: the upgrade must
    // fail verification and the pin must come back to where it started.
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: 'true', REPORT: report, BUN: 'true', BOOT_TIMEOUT: secs(5), SOAK: '1',
    }, () => '0.1.33');

    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies.shraga).toBe('0.1.33');
    expect(readReport(report, log).status).toBe('reverted');
  }, budget(30_000));

  test('reports ok and leaves the new pin in place when the version flips and soaks', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: 'true', REPORT: report, BUN: 'true', BOOT_TIMEOUT: secs(15), SOAK: '1',
    }, () => '0.1.99');

    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies.shraga).toBe('0.1.99');
    const r = readReport(report, log);
    expect(r.status).toBe('ok');
    expect(r.installed).toBe('0.1.99');
  }, budget(30_000));

  // A single dropped probe on a busy box is not a crash-loop. Zero tolerance here reverted a
  // perfectly healthy 0.1.48 on a production deployment while the process stayed up the whole time.
  test('a single missed probe mid-soak does not revert a healthy upgrade', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    let hits = 0;
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: 'true', REPORT: report, BUN: 'true', BOOT_TIMEOUT: secs(15), SOAK: secs(4),
    }, () => (++hits === 3 ? null : '0.1.99'));   // one 503 partway through the soak
    expect(hits).toBeGreaterThan(3);   // the soak went on past the miss

    expect(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies.shraga).toBe('0.1.99');
    expect(readReport(report, log).status).toBe('ok');
  }, budget(60_000));

  test('but a version that stops answering for good still reverts', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    let hits = 0;
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: 'true', REPORT: report, BUN: 'true', BOOT_TIMEOUT: secs(15), SOAK: '60',
      // dies during the soak (3 consecutive misses = the limit), then the reverted old version
      // answers again — the sequence a real rollback produces.
    }, () => { hits++; if (hits <= 2) return '0.1.99'; if (hits <= 7) return null; return '0.1.33'; }, budget(55_000)); // real probes: must stay under this test's own budget, not the 25s default

    expect(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies.shraga).toBe('0.1.33');
    expect(readReport(report, log).status).toBe('reverted');
  }, budget(60_000));

  test('refuses to edit an ambiguous package.json rather than guessing which pin is the dep', async () => {
    // The same name under both dependencies and overrides: a first-match text edit would silently
    // rewrite whichever came first. Nothing may be touched, and nothing may be restarted.
    const root = deployment({
      dependencies: { shraga: '0.1.33' },
      overrides: { shraga: '0.1.33' },
    }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    const restartMarker = path.join(root, 'restarted');
    const before = readFileSync(path.join(root, 'package.json'), 'utf8');

    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: `touch ${restartMarker}`, REPORT: report, BUN: 'true', BOOT_TIMEOUT: secs(5), SOAK: '1',
    }, () => '0.1.33');

    expect(readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(before);
    expect(existsSync(restartMarker)).toBe(false);
    expect(readReport(report, log).status).toBe('failed');
  }, budget(30_000));

  test('refuses when package.json does not hold the version it was told to expect', async () => {
    // Guards a stale plan: something else moved the pin between the preflight and the hand-off.
    const root = deployment({ dependencies: { shraga: '0.1.40' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: 'true', REPORT: report, BUN: 'true', BOOT_TIMEOUT: secs(5), SOAK: '1',
    }, () => '0.1.40');

    expect(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies.shraga).toBe('0.1.40');
    expect(readReport(report, log).status).toBe('failed');
  }, budget(30_000));

  // A version published minutes ago is missing from bun's cached manifest ("No version matching
  // ... but package exists"). The install must bypass that cache and retry while the registry lags.
  test('a just-published version installs: fresh manifest + retry on "No version matching"', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    const calls = path.join(root, 'calls');
    const fakeBun = path.join(root, 'fake-bun.sh');
    writeFileSync(fakeBun, [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${calls}"`,
      `[ "$(wc -l < "${calls}")" -ge 2 ] && exit 0`,
      `echo 'error: No version matching "0.1.34" found for specifier "shraga" (but package exists)'; exit 1`,
    ].join('\n'), { mode: 0o755 });
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.34', FROM: '0.1.33', INSTALL_RETRY_SLEEP: '0',
      RESTART_CMD: 'true', REPORT: report, BUN: fakeBun, BOOT_TIMEOUT: secs(5), SOAK: '1',
    }, () => '0.1.34');

    expect(readReport(report, log).status).toBe('ok');
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['install --no-cache', 'install --no-cache']);
  }, budget(30_000));

  test('a failed install reverts and never restarts a half-installed tree', async () => {
    const root = deployment({ dependencies: { shraga: '0.1.33' } }, { nodeModules: true });
    const report = path.join(root, 'report.json');
    const restartMarker = path.join(root, 'restarted');
    const log = await runSupervisor({
      APP_ROOT: root, PKG: 'shraga', TARGET: '0.1.99', FROM: '0.1.33',
      RESTART_CMD: `touch ${restartMarker}`, REPORT: report, BUN: 'false', BOOT_TIMEOUT: secs(5), SOAK: '1',
    }, () => '0.1.33');

    expect(existsSync(restartMarker)).toBe(false);
    expect(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies.shraga).toBe('0.1.33');
    expect(readReport(report, log).status).toBe('failed');
  }, budget(30_000));
});

// Route wiring: proves the endpoints are actually mounted and gated. The preflight tests above run
// the class directly, which would still pass if the routes were never registered.
describe('self-upgrade routes', () => {
  test('both routes exist and refuse an unauthenticated caller', async () => {
    const { __resetExtensionsForTest } = await import('../extensions.ts');
    const { __resetEventBusForTest } = await import('../events/bus.ts');
    __resetExtensionsForTest();
    __resetEventBusForTest();
    const { createShraga } = await import('../../index.ts');

    const port = await new Promise<number>((resolve, reject) => {
      const s = require('node:net').createServer();
      s.once('error', reject);
      s.listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); });
    });

    const app = createShraga({ port, authProvider: 'local', passive: true, installSignalHandlers: false });
    await app.start();
    try {
      for (const init of [undefined, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }]) {
        const res = await fetch(`http://localhost:${port}/api/self-upgrade`, init as RequestInit);
        expect(res.status).not.toBe(404);      // mounted
        expect(res.status).toBeGreaterThanOrEqual(400);  // and not open
      }
    } finally { await app.stop(); }
  }, 60_000);
});
