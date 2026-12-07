import { describe, test, expect, beforeAll, afterAll, mock } from 'bun:test';
import type { Schedule, ScheduleRunSummary } from '../scheduler/types.ts';

// 2026-12-07: a long scheduled pipeline must not end half-done when one turn runs out of steps —
// the runner continues it in place (same session), a bounded number of times.

type StreamEvent = { type: string; [k: string]: unknown };
const prompts: string[] = [];
const sessions: string[] = [];
/** stopReason per successive turn; the last entry repeats. */
let stops: (string | undefined)[] = [];
let declareOnTurn = -1;

const realClaude = { ...(await import('../claude.ts')) };
let stubActive = false;
mock.module('../claude.ts', () => ({
  ...realClaude,
  async *streamChat(opts: Parameters<typeof realClaude.streamChat>[0]) {
    if (!stubActive) { yield* realClaude.streamChat(opts); return; }
    const i = prompts.length;
    prompts.push(opts.prompt);
    sessions.push(opts.sessionId!);
    if (i === declareOnTurn) writeOutcome(opts.sessionId!, { status: 'ok' });
    yield { type: 'text_delta', text: `turn ${i}` } as StreamEvent;
    yield { type: 'done', stopReason: stops[Math.min(i, stops.length - 1)] } as StreamEvent;
  },
}));

let runSchedule: (s: Schedule, onEvent: (ev: object) => void, registerRun: (sid: string, ac: AbortController) => void) => Promise<ScheduleRunSummary>;
let writeOutcome: (sessionId: string, o: unknown) => void;
let MAX: number;

beforeAll(async () => {
  stubActive = true;
  ({ runSchedule, MAX_STEP_CONTINUATIONS: MAX } = await import('../scheduler/runner.ts') as any);
  ({ writeOutcome } = await import('../scheduler/outcome.ts') as any);
});
afterAll(() => { stubActive = false; });

let n = 0;
const makeSchedule = (): Schedule => ({
  id: `cont-test-${++n}`, name: `cont ${n}`, enabled: true,
  trigger: { kind: 'interval', everyMs: 60_000 },
  task: { kind: 'prompt', prompt: 'long pipeline' },
  scope: 'user', createdBy: { uid: 'u1', email: 'u1@example.com' },
  createdAt: Date.now(), updatedAt: Date.now(), runCount: 0,
});
const go = async (s: (string | undefined)[], declare = -1) => {
  prompts.length = 0; sessions.length = 0; stops = s; declareOnTurn = declare;
  return runSchedule(makeSchedule(), () => {}, () => {});
};

describe('scheduled run step-limit continuation', () => {
  test('a normal end runs once', async () => {
    await go(['end_turn']);
    expect(prompts.length).toBe(1);
  });

  test('step limit → continued in the SAME session until it ends', async () => {
    const summary = await go(['max_turns_reached', 'max_turns_reached', 'end_turn']);
    expect(prompts.length).toBe(3);
    expect(new Set(sessions).size).toBe(1);
    expect(sessions[0]).toBe(summary.sessionId);
    expect(prompts[1]).toContain('Continue exactly where you left off');
    expect(summary.status).toBe('ok');
  });

  test('bounded: never more than MAX continuations', async () => {
    await go(['max_turns_reached']);
    expect(prompts.length).toBe(1 + MAX);
  });

  test('a declared verdict stops continuation', async () => {
    await go(['max_turns_reached'], 0);
    expect(prompts.length).toBe(1);
  });
});
