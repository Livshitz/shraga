import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { pipeAgentReply } from 'mcp-slack-use/src/ingress.ts';
import { getAll } from '../../contacts.ts';
import { outboundMentions } from '../mention-rewrite.ts';

const NAME = 'Test Person-Q7';
const ID = 'U0TESTQ7AA';
const realFetch = globalThis.fetch;
const env = { bot: process.env.SLACK_BOT_TOKEN, user: process.env.SLACK_USER_TOKEN };
let calls: { method: string; body: any }[] = [];

beforeEach(() => {
  calls = [];
  // In-memory only: pushing on the live array never writes contacts.json.
  getAll().push({ slackIds: [ID], emails: [], name: NAME, isOperator: true } as any);
  process.env.SLACK_BOT_TOKEN = 'xoxb-test';
  process.env.SLACK_USER_TOKEN = 'xoxp-test';
  globalThis.fetch = (async (url: any, init: any) => {
    const method = String(url).split('/api/')[1]?.split('?')[0] ?? '';
    let body: any = init?.body;
    try { body = JSON.parse(body); } catch { body = Object.fromEntries(new URLSearchParams(String(body ?? ''))); }
    calls.push({ method, body });
    return Response.json({ ok: true, ts: '1.1', team_id: 'T1', user_id: 'UBOT', user: { real_name: NAME, profile: {} } });
  }) as any;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  const i = getAll().findIndex((c) => c.slackIds.includes(ID));
  if (i >= 0) getAll().splice(i, 1);
  for (const [k, v] of [['SLACK_BOT_TOKEN', env.bot], ['SLACK_USER_TOKEN', env.user]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

async function reply(text: string): Promise<string> {
  await pipeAgentReply({ channel: 'C1', threadTs: '1.0', finalTransform: outboundMentions }, (async function* () {
    yield { type: 'text_delta', text } as any;
  })());
  return calls.filter((c) => c.method === 'chat.update').at(-1)?.body.text;
}

describe('tags in a streamed thread reply', () => {
  test('a real tag the agent wrote is posted as a tag', async () => {
    expect(await reply(`<@${ID}> quick one`)).toBe(`<@${ID}> quick one`);
  });
  test('the display form becomes a tag', async () => {
    expect(await reply(`@${NAME} (operator) quick one`)).toBe(`<@${ID}> quick one`);
  });
  test('unknown names and broadcasts stay text', async () => {
    expect(await reply('@Nobody Known and @here')).toBe('@Nobody Known and @here');
  });
});
