// Work that was accepted is finished exactly once, whenever the server is restarted.
//
// A real server process is stopped in the middle of a run and started again on the same data. Every case runs the same work
// (book A, B, C) through another door, and is cut at an early, a middle and a late point. See fixtures/restart-server.ts.
//
// By default each door gets each point and each way to die once (3 of the 9 pairs). RESTART_FULL=1 runs all of them: before a
// release that touches runs, shutdown or recovery.
import { afterAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FIXTURE = path.join(import.meta.dir, 'fixtures/restart-server.ts');
const STEP = 350;
const dirs: string[] = [];
/** RESTART_TEST_LOG=1, with one case picked by -t: what the servers said, next to the failure. */
const boxes: { out: string }[] = [];
const logs = () => boxes.map((b) => b.out.split('\n').filter((l) => /recovery|runs\]|server\]|interrupt|error/i.test(l)).join('\n')).join('\n---\n');
const alive = new Set<ReturnType<typeof Bun.spawn>>();
afterAll(() => {
  for (const p of alive) p.kill('SIGKILL');
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer();
  s.listen(0, () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

async function until<T>(what: string, look: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) { const v = await look(); if (v) return v as NonNullable<T>; }
  throw new Error(`timed out waiting for ${what}\n${logs()}`);
}

interface Schedule { id: string; task: object; trigger?: object; onMissed?: string }

class Box {
  public root = mkdtempSync(path.join(tmpdir(), 'shraga-restart-'));
  public data = path.join(this.root, 'data');
  public port = 0;
  public out = '';
  private proc?: ReturnType<typeof Bun.spawn>;

  public constructor(private env: Record<string, string> = {}, schedules: Schedule[] = []) {
    dirs.push(this.root);
    if (process.env.RESTART_TEST_LOG) boxes.push(this);
    mkdirSync(this.data, { recursive: true });
    writeFileSync(path.join(this.data, 'agent-config.json'), JSON.stringify({ engine: 'booker' }));
    writeFileSync(path.join(this.data, 'schedules.json'), JSON.stringify(schedules.map((s) => ({
      name: s.id, enabled: true, trigger: { kind: 'interval', everyMs: 3_600_000 }, scope: 'user',
      createdBy: { uid: 'u1', email: 'u1@example.com' }, createdAt: Date.now(), updatedAt: Date.now(), runCount: 0, ...s,
    }))));
  }

  public async start(): Promise<void> {
    this.port ||= await freePort();
    const { PATH, HOME, TMPDIR } = process.env as Record<string, string>;
    const proc = Bun.spawn(['bun', FIXTURE], {
      cwd: this.root, stdout: 'pipe', stderr: 'pipe',
      env: { PATH: PATH!, HOME: HOME!, TMPDIR: TMPDIR ?? '/tmp', DATA_DIR: this.data, PORT: String(this.port), STEP_MS: String(STEP), SHRAGA_DRAIN_MS: '1', DATA_SYNC_SCHEDULER_ACTIVE: 'true', SCHEDULER_CATCHUP_DELAY_MS: '50', INTERNAL_API_TOKEN: 'internal', ...this.env },
    });
    this.proc = proc;
    alive.add(proc);
    void proc.exited.then(() => alive.delete(proc));
    for (const s of [proc.stdout, proc.stderr]) void (async () => { for await (const c of s as any) this.out += new TextDecoder().decode(c); })();
    const from = this.out.length;
    await until('the server', () => this.out.slice(from).includes('READY') || (proc.exitCode !== null && Promise.reject(new Error(this.out.slice(-3000)))));
  }

  public async stop(signal: 'SIGINT' | 'SIGKILL' = 'SIGINT'): Promise<void> { this.proc!.kill(signal); await this.proc!.exited; }

  public post = async (url: string, body: object, headers: Record<string, string> = {}) =>
    (await fetch(`http://127.0.0.1:${this.port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': 'internal', ...headers }, body: JSON.stringify(body) })).text();
  public get = async (url: string) => (await fetch(`http://127.0.0.1:${this.port}${url}`)).json();

  public rows(file: string): any[] {
    const f = path.join(this.data, file);
    return existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  }
  /** The session index reaches the disk 250 ms after a change, at once in a shutdown (sessions.ts). A hard kill inside that
   *  window loses the run; that is known, and not what is tested here. */
  public indexed = () => until('the record of the run', () => {
    const f = path.join(this.data, 'sessions.json'), runs = path.join(this.data, 'sessions/runs');
    return (existsSync(f) && readFileSync(f, 'utf-8').includes('"runStatus":"running"'))
      || (existsSync(runs) && readdirSync(runs).some((r) => r.endsWith('.json') && readFileSync(path.join(runs, r), 'utf-8').includes('"status":"running"')));
  });
  public booked = (forWhom: string) => this.rows('bookings.log').filter((b) => b.forWhom === forWhom).map((b) => b.pick).join('');
  public transcript = (sessionId: string) => readFileSync(path.join(this.data, 'conversations', `${sessionId}.jsonl`), 'utf-8');
  /** The answer that says it is finished, in any conversation. */
  public answers(forWhom: string): number {
    const dir = path.join(this.data, 'conversations');
    return !existsSync(dir) ? 0 : readdirSync(dir).filter((f) => f.endsWith('.jsonl')).flatMap((f) => readFileSync(path.join(dir, f), 'utf-8').split('\n'))
      .filter((l) => l.includes('"role":"assistant"') && l.includes(`Booked A, B, C for=${forWhom}.`)).length;
  }
}

/** Where the restart hits: before anything is booked, in the middle, with all of it booked and only the answer missing. */
const POINTS = { early: '', middle: 'AB', late: 'ABC' } as const;
const cutAt = (box: Box, whom: string, point: keyof typeof POINTS) =>
  until(`the ${point} point`, () => (point === 'early' ? box.rows('turns.log').some((t) => t.forWhom === whom) : box.booked(whom) === POINTS[point]));

const DOORS: Record<string, { schedules?: Schedule[]; env?: Record<string, string>; ask: (b: Box) => Promise<unknown> }> = {
  'a press on a page': { ask: (b) => b.post('/test/press', { sessionId: 'page-1', forWhom: 'work' }) },
  'a request through the API': { ask: (b) => b.post('/api/chat', { prompt: 'book for=work', sync: false }) },
  'a scheduled run that must not be made up for': {
    schedules: [{ id: 'daily', onMissed: 'skip', trigger: { kind: 'cron', expr: '0 0 1 1 *' }, task: { kind: 'prompt', prompt: 'book for=work' } }],
    ask: (b) => b.post('/test/run-schedule', { id: 'daily' }),
  },
};

for (const [door, { ask, schedules, env }] of Object.entries(DOORS)) {
  describe(`${door} survives a restart`, () => {
    for (const [p, point] of (Object.keys(POINTS) as (keyof typeof POINTS)[]).entries()) {
      // The model's process gets the signal too (systemd's default), or only the server does, or everything is gone at once.
      for (const [h, how] of (['signal to all', 'signal to the server', 'hard kill'] as const).entries()) {
        if (!process.env.RESTART_FULL && (p + h + Object.keys(DOORS).indexOf(door)) % 3) continue;
        test.concurrent(`${point}, ${how}`, async () => {
          const box = new Box({ ...env, ...(how === 'signal to all' ? { CHILD_DIES: '1', SHRAGA_DRAIN_MS: '3000' } : {}) }, schedules);
          await box.start();
          await ask(box);
          await cutAt(box, 'work', point);
          if (how === 'hard kill') await box.indexed();
          await box.stop(how === 'hard kill' ? 'SIGKILL' : 'SIGINT');
          expect(box.answers('work')).toBe(0); // it was cut off, not finished before the end
          await box.start();
          await until('the answer', () => box.answers('work'));
          await Bun.sleep(STEP * 3); // time for a second run to show
          expect(box.booked('work')).toBe('ABC');
          expect(box.answers('work')).toBe(1);
          expect(box.rows('turns.log')).toHaveLength(2);
          await box.stop('SIGKILL');
        }, 90_000);
      }
    }
  });
}

test.concurrent('a turn that ends while the server shuts down is over: not done again', async () => {
  const box = new Box({ SHRAGA_DRAIN_MS: '10000' });
  await box.start();
  await box.post('/test/press', { sessionId: 'page-1', forWhom: 'work' });
  await cutAt(box, 'work', 'middle');
  await box.stop();
  expect(box.answers('work')).toBe(1);
  await box.start();
  await Bun.sleep(STEP * 6);
  expect(box.booked('work')).toBe('ABC');
  expect(box.rows('turns.log')).toHaveLength(1);
  await box.stop('SIGKILL');
}, 90_000);

test.concurrent('presses that wait for a busy conversation are all done, in order, and can be looked up', async () => {
  const box = new Box();
  await box.start();
  await box.post('/test/press', { sessionId: 'page-1', forWhom: 'first' });
  await box.post('/test/press', { sessionId: 'page-1', artifactId: 'art_2', forWhom: 'second' });
  await cutAt(box, 'first', 'middle');
  expect((await box.get('/test/presses?sessionId=page-1')).map((p: any) => [p.by, p.status])).toEqual([['dana@example.com', 'running']]);
  await box.stop();
  await box.start();
  await until('both answers', () => box.answers('first') && box.answers('second'));
  expect([box.booked('first'), box.booked('second')]).toEqual(['ABC', 'ABC']);
  expect(box.rows('bookings.log').map((b) => b.forWhom).join()).toBe('first,first,first,second,second,second');
  await until('the state', async () => (await box.get('/test/presses?sessionId=page-1'))[0].status === 'done');
  await box.stop('SIGKILL');
}, 90_000);

test.concurrent('a run that is cut off again and again is given up, and says so', async () => {
  const box = new Box();
  await box.start();
  await box.post('/test/press', { sessionId: 'page-1', forWhom: 'work' });
  for (let turn = 1; turn <= 4; turn++) {
    await until(`turn ${turn}`, () => box.rows('turns.log').length === turn);
    await box.stop('SIGKILL');
    await box.start();
  }
  await until('the word', () => box.transcript('page-1').includes('cut off by several restarts'));
  expect((await box.get('/test/presses?sessionId=page-1'))[0]).toMatchObject({ status: 'failed', error: 'cut off by 4 restarts' });
  await box.stop('SIGKILL');
}, 120_000);

for (const how of ['dies with the server', 'outlives the server'] as const) {
  test.concurrent(`a script started by an event ${how}: done once, and the event behind it is not lost`, async () => {
    const command = 'echo "$SHRAGA_EVENT resumed=$SHRAGA_RESUMED" >> "$DATA_DIR/job.log"; sleep 2; echo "{\\"over\\":1}" >> "$DATA_DIR/over.log"';
    const box = new Box({}, [{ id: 'on-event', trigger: { kind: 'event', source: 'test.event' }, onMissed: 'skip', task: { kind: 'job', command } }]);
    await box.start();
    await box.post('/test/run-schedule', { event: { n: 1 } });
    await box.post('/test/run-schedule', { event: { n: 2 } });
    const seen = () => { const f = path.join(box.data, 'job.log'); return existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').map((l) => `${/"n":(\d)/.exec(l)?.[1]}${l.endsWith('=1') ? ' again' : ''}`) : []; };
    await until('the script', () => seen().length === 1);
    const { pid } = JSON.parse(readFileSync(path.join(box.data, 'scheduler/running/on-event.json'), 'utf-8'));
    await box.indexed();
    await box.stop('SIGKILL');
    if (how === 'dies with the server') process.kill(pid, 'SIGKILL');
    await box.start();
    await until('both scripts', () => box.rows('over.log').length >= 2);
    await Bun.sleep(STEP);
    expect(seen()).toEqual(how === 'dies with the server' ? ['1', '1 again', '2'] : ['1', '2']);
    expect(box.rows('over.log')).toHaveLength(2);
    await box.stop('SIGKILL');
  }, 90_000);
}

describe('a Slack message survives a restart', () => {
  const SECRET = 'signing';
  const say = (box: Box, forWhom: string, ts: string) => {
    const body = { type: 'event_callback', authorizations: [{ is_bot: true, user_id: 'UBOT' }], event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', ts, thread_ts: '1700000000.000001', text: `book for=${forWhom}` } };
    const at = String(Math.floor(Date.now() / 1000));
    return box.post('/api/slack/events', body, { 'x-slack-request-timestamp': at, 'x-slack-signature': `v0=${createHmac('sha256', SECRET).update(`v0:${at}:${JSON.stringify(body)}`).digest('hex')}` });
  };
  for (const how of ['signal to all', 'hard kill'] as const) {
    test.concurrent(`the one being answered and the one waiting behind it, ${how}`, async () => {
      const box = new Box({ SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: 'xoxb-test', ...(how === 'signal to all' ? { CHILD_DIES: '1', SHRAGA_DRAIN_MS: '3000' } : {}) });
      await box.start();
      await say(box, 'first', '1700000000.000002');
      await say(box, 'second', '1700000000.000003');
      await cutAt(box, 'first', 'middle');
      await box.stop(how === 'hard kill' ? 'SIGKILL' : 'SIGINT');
      await box.start();
      await until('both answers', () => box.answers('first') && box.answers('second'));
      await Bun.sleep(STEP * 3);
      expect([box.booked('first'), box.booked('second')]).toEqual(['ABC', 'ABC']);
      const sent = readFileSync(path.join(box.data, 'slack.log'), 'utf-8');
      expect(sent).toContain('Booked');
      expect(sent).not.toContain('api_error_status');
      if (how === 'signal to all') expect(sent).toMatch(/being(%20|\+| )restarted/);
      await box.stop('SIGKILL');
    }, 120_000);
  }
});
