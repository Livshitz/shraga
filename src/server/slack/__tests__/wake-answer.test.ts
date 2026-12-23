import { afterAll, expect, test } from 'bun:test';
import { initWake, wakeSession } from '../../wake.ts';
import { getOrCreateSession } from '../sessions.ts';
import { loadConversation, type ConvBlock } from '../../sessions.ts';

// A woken turn (background job done, poll closed) posts to the Slack thread itself, outside the
// streamer: it must look the same there: the answer visible, the working notes in a closed box.
const realFetch = globalThis.fetch;
const realToken = process.env.SLACK_BOT_TOKEN;
process.env.SLACK_BOT_TOKEN = 'xoxb-test';
const posted: URLSearchParams[] = [];
globalThis.fetch = (async (url: any, init: any) => {
  if (String(url).endsWith('chat.postMessage')) {
    posted.push(new URLSearchParams(String(init.body)));
  }
  return new Response(JSON.stringify({ ok: true, ts: '1.1' }));
}) as any;
afterAll(() => {
  globalThis.fetch = realFetch;
  if (realToken === undefined) delete process.env.SLACK_BOT_TOKEN; else process.env.SLACK_BOT_TOKEN = realToken;
});

test('a woken turn posts once, answer visible and notes boxed; the transcript keeps the notes', async () => {
  const { sessionId } = getOrCreateSession('CWAKE', '100.1', 'run it');
  const blocks: ConvBlock[] = [
    { type: 'text', text: "I'll read the job's output first." },
    { type: 'tool_use', tool: 'Bash', toolUseId: 't1', input: {} },
    { type: 'tool_result', toolUseId: 't1', output: 'ok' },
    { type: 'text', text: 'The export is ready: 42 rows.' },
  ];
  initWake({ broadcast: () => {}, runTurn: async () => blocks });

  expect(await wakeSession({ sessionId, uid: 'u1', prompt: '[job done]', channel: 'job' })).toBe('woke');
  expect(posted.length).toBe(1);
  expect(posted[0].get('thread_ts')).toBe('100.1');
  const [box, answer] = JSON.parse(posted[0].get('blocks')!);
  expect([box.type, box.title.text, box.default_collapsed]).toEqual(['container', 'How I checked', true]);
  expect(answer.text.text).toBe('The export is ready: 42 rows.');
  expect(JSON.stringify(loadConversation(sessionId))).toContain("I'll read the job's output first.");
});
