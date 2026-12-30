// A real server for restart-survival.e2e.test.ts, with two stand-ins: the model, and Slack.
//
// The model "books" A, B and C, one row each in bookings.log, STEP_MS apart. It behaves as the real one is told to: when it is
// asked to go on after a restart it looks at what is booked already; asked for the first time, it just books. So a recovery
// that starts the work over, or a second run beside the first, shows as a row too many, and a lost one as a row too few.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createShraga } from '../../../index.ts';
import type { AgentEngine } from '../../engine/types.ts';

const DATA = process.env.DATA_DIR!;
const STEP = Number(process.env.STEP_MS ?? 150);
const log = (file: string, row: object) => appendFileSync(path.join(DATA, file), JSON.stringify(row) + '\n');
const rows = (file: string) => (existsSync(path.join(DATA, file)) ? readFileSync(path.join(DATA, file), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// What the service manager does to the real model's process: it gets the same signal and ends with an error result.
let childKilled = false;
if (process.env.CHILD_DIES === '1') process.on('SIGINT', () => { childKilled = true; });

const booker: AgentEngine = {
  name: 'booker',
  getModels: () => [],
  async *stream(opts) {
    const goesOn = opts.prompt.includes('cut off by a server restart');
    // Told only to go on, it finds what it was asked in the conversation, like the real one.
    const asked = opts.conversation.filter((m) => m.role === 'user').flatMap((m) => m.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])));
    const forWhom = [opts.prompt, ...asked.reverse()].map((t) => /for=(\w+)/.exec(t)?.[1]).find(Boolean) ?? 'unknown';
    log('turns.log', { sessionId: opts.sessionId, forWhom, goesOn });
    yield { type: 'text_delta', text: 'Reading the picks. ' };
    await sleep(STEP);
    for (const pick of ['A', 'B', 'C']) {
      if (childKilled) { yield { type: 'error', message: 'Claude API error: api_error_status=?' }; return; }
      if (goesOn && rows('bookings.log').some((b) => b.pick === pick && b.forWhom === forWhom)) continue;
      const toolUseId = crypto.randomUUID();
      yield { type: 'tool_use', tool: 'book', toolUseId, input: { pick } };
      log('bookings.log', { pick, forWhom });
      await sleep(STEP);
      if (childKilled) { yield { type: 'error', message: 'Claude API error: api_error_status=?' }; return; }
      yield { type: 'tool_result', toolUseId, output: 'ok' };
    }
    await sleep(STEP);
    if (childKilled) { yield { type: 'error', message: 'Claude API error: api_error_status=?' }; return; }
    yield { type: 'text_delta', text: `Booked A, B, C for=${forWhom}.` };
    yield { type: 'done', sessionId: opts.sessionId, stopReason: 'end_turn' };
  },
};

const realFetch = globalThis.fetch;
let ts = Date.now() / 1000;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (!url.includes('slack.com/')) return realFetch(input, init);
  const method = url.split('/api/')[1]?.split('?')[0] ?? '';
  const body = String(init?.body ?? '');
  if (/^chat\./.test(method)) log('slack.log', { method, body });
  return Response.json({ ok: true, ts: (ts += 1).toFixed(6), channel: 'C1', user_id: 'UBOT', bot_id: 'BBOT', user: { id: 'U1', name: 'dana', profile: { email: 'dana@example.com' } }, messages: [], members: [] });
}) as typeof fetch;

const app = createShraga({ port: Number(process.env.PORT), authProvider: 'local' });
app.registerEngine(booker);
app.registerFeature({
  name: 'restart-test',
  register(ctx) {
    ctx.app.post('/test/press', async (req, res) => {
      const { upsertSession } = await import('../../sessions.ts');
      const { notifyFromArtifact } = await import('../../artifacts/artifact-notify.ts');
      upsertSession(req.body.sessionId, 'review page', { uid: 'u1', email: 'u1@example.com' });
      res.json(notifyFromArtifact({ sessionId: req.body.sessionId, artifactId: req.body.artifactId ?? 'art_1', by: 'dana@example.com', message: `ranks for=${req.body.forWhom}` }));
    });
    ctx.app.get('/test/presses', async (req, res) => {
      const { pressesOf } = await import('../../artifacts/artifact-notify.ts');
      res.json(pressesOf(String(req.query.sessionId), 'art_1'));
    });
    ctx.app.post('/test/run-schedule', async (req, res) => {
      const { runNow, fireEvent } = await import('../../scheduler/engine.ts');
      res.json(req.body.event ? fireEvent('test.event', req.body.event) : runNow(req.body.id));
    });
  },
});
await app.start();
console.log('READY');
