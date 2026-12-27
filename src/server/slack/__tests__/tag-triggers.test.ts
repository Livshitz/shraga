import { describe, expect, test } from 'bun:test';
import { handleTagTrigger, normalize, type TagTriggerConfig, type TagTriggerDeps } from '../tag-triggers.ts';
import { isServerSecretEnv } from '../../security/enforce.ts';

const INTRO = 'C_INTRO', RECAP = 'C_RECAP', YOHNIT = 'U_YOHNIT', TAL = 'U_TAL', OTHER = 'U_OTHER';
const config: TagTriggerConfig = {
  ignorePrefixes: ['intro agent:', 'recap agent:'],
  triggers: [
    { name: 'intro', channel: INTRO, phrase: 'run the intro agent', allowedUsers: [YOHNIT, TAL], cooldownSec: 300, urlEnv: 'INTRO_AGENT_FIRE_URL', tokenEnv: 'INTRO_AGENT_FIRE_TOKEN', headers: { 'anthropic-version': '2026-10-21' } },
    { name: 'recap', channel: RECAP, phrase: 'run the recap agent', allowedUsers: [YOHNIT, TAL], cooldownSec: 300, urlEnv: 'RECAP_AGENT_FIRE_URL', tokenEnv: 'RECAP_AGENT_FIRE_TOKEN' },
  ],
};
const ENV = { INTRO_AGENT_FIRE_URL: 'https://mock/fire/intro', INTRO_AGENT_FIRE_TOKEN: 'tok-intro', RECAP_AGENT_FIRE_URL: 'https://mock/fire/recap', RECAP_AGENT_FIRE_TOKEN: 'tok-recap' };

function harness(opts: { env?: Record<string, string | undefined>; status?: number; throws?: boolean } = {}) {
  let state: Record<string, number> = {};
  let clock = 1_000_000;
  const calls: { url: string; init: any }[] = [];
  const logs: string[] = [];
  const deps: TagTriggerDeps = {
    config, env: opts.env ?? ENV, now: () => clock,
    fetch: (async (url: string, init: any) => {
      calls.push({ url, init });
      if (opts.throws) throw new Error('boom');
      return new Response('{}', { status: opts.status ?? 200 });
    }) as any,
    loadState: () => ({ ...state }), saveState: (s) => { state = s; }, log: (l) => logs.push(l),
  };
  return { deps, calls, logs, advance: (ms: number) => { clock += ms; } };
}
const msg = (channel: string, user: string, text: string, extra: Record<string, unknown> = {}) => ({ channel, user, text, raw: extra, botId: extra.bot_id as string | undefined });

describe('tag triggers', () => {
  test('normalize: mention, case, spaces, final punctuation', () => {
    expect(normalize('<@U07NZ5S8QFJ>   Run  the INTRO agent!! ')).toBe('run the intro agent');
    expect(normalize('<@U1|shraga> run the recap agent.')).toBe('run the recap agent');
  });

  test('right channel + Yohnit -> one POST, started, exact request shape', async () => {
    const h = harness();
    const r = await handleTagTrigger(msg(INTRO, YOHNIT, '<@UBOT> run the intro agent'), h.deps);
    expect(r?.reply).toBe('started');
    expect(h.calls.length).toBe(1);
    expect(h.calls[0].url).toBe('https://mock/fire/intro');
    expect(h.calls[0].init.method).toBe('POST');
    expect(h.calls[0].init.body).toBe('{}');
    expect(h.calls[0].init.headers.Authorization).toBe('Bearer tok-intro');
    expect(h.calls[0].init.headers['anthropic-version']).toBe('2026-10-21');
    expect(h.logs.join('\n')).not.toContain('tok-intro');
  });

  test('Tal works on recap', async () => {
    const h = harness();
    expect((await handleTagTrigger(msg(RECAP, TAL, 'run the recap agent?'), h.deps))?.reply).toBe('started');
    expect(h.calls[0].init.headers.Authorization).toBe('Bearer tok-recap');
  });

  test('wrong channel -> silent drop, no POST', async () => {
    const h = harness();
    const r = await handleTagTrigger(msg(RECAP, TAL, 'run the intro agent'), h.deps);
    expect(r).toEqual({ reply: null, trigger: 'intro', outcome: 'wrong-channel' });
    expect(h.calls.length).toBe(0);
  });

  test('wrong sender -> silent drop, no POST', async () => {
    const h = harness();
    expect((await handleTagTrigger(msg(INTRO, OTHER, 'run the intro agent'), h.deps))?.outcome).toBe('sender-not-allowed');
    expect(h.calls.length).toBe(0);
  });

  test('app-posted under a person (bot_id / app_id / "Sent using") -> silent drop', async () => {
    const h = harness();
    for (const extra of [{ bot_id: 'B1' }, { app_id: 'A1' }, { bot_profile: { id: 'B2' } }]) {
      expect((await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent', extra), h.deps))?.outcome).toBe('app-posted');
    }
    expect((await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent\nSent using Claude'), h.deps))?.outcome).toBe('app-posted');
    expect((await handleTagTrigger(msg(INTRO, TAL, '<@UBOT> run the intro agent\n_Sent using_ <https://claude.ai|Claude>'), h.deps))?.outcome).toBe('app-posted');
    expect(h.calls.length).toBe(0);
  });

  test('"intro agent:" / "recap agent:" messages are dropped in trigger channels only', async () => {
    const h = harness();
    expect((await handleTagTrigger(msg(INTRO, TAL, '<@UBOT> intro agent: done, 3 variants'), h.deps))?.outcome).toBe('ignored-prefix');
    expect((await handleTagTrigger(msg(RECAP, YOHNIT, 'Recap agent: summary'), h.deps))?.outcome).toBe('ignored-prefix');
    expect(await handleTagTrigger(msg('C_ELSEWHERE', TAL, 'intro agent: hi'), h.deps)).toBeNull();
    expect(h.calls.length).toBe(0);
  });

  test('repeat within 5 min -> cooldown, no second POST; after 5 min -> fires again; per agent', async () => {
    const h = harness();
    await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent'), h.deps);
    h.advance(299_000);
    expect((await handleTagTrigger(msg(INTRO, YOHNIT, 'run the intro agent'), h.deps))?.reply).toBe('already started a few minutes ago');
    expect((await handleTagTrigger(msg(RECAP, YOHNIT, 'run the recap agent'), h.deps))?.reply).toBe('started');
    expect(h.calls.length).toBe(2);
    h.advance(2_000);
    expect((await handleTagTrigger(msg(INTRO, YOHNIT, 'run the intro agent'), h.deps))?.reply).toBe('started');
    expect(h.calls.length).toBe(3);
  });

  test('two messages at once -> only one POST', async () => {
    const h = harness();
    const [a, b] = await Promise.all([
      handleTagTrigger(msg(INTRO, TAL, 'run the intro agent'), h.deps),
      handleTagTrigger(msg(INTRO, YOHNIT, 'run the intro agent'), h.deps),
    ]);
    expect([a?.reply, b?.reply].sort()).toEqual(['already started a few minutes ago', 'started']);
    expect(h.calls.length).toBe(1);
  });

  test('missing key or url -> not set up yet, no POST, no cooldown stamp', async () => {
    const h = harness({ env: { ...ENV, INTRO_AGENT_FIRE_TOKEN: undefined } });
    expect((await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent'), h.deps))?.reply).toBe('not set up yet');
    const h2 = harness({ env: { ...ENV, RECAP_AGENT_FIRE_URL: '' } });
    expect((await handleTagTrigger(msg(RECAP, TAL, 'run the recap agent'), h2.deps))?.reply).toBe('not set up yet');
    expect(h.calls.length + h2.calls.length).toBe(0);
  });

  test('error reply / network error -> failed, exactly one POST (no retry)', async () => {
    for (const status of [400, 401, 429, 500, 503]) {
      const h = harness({ status });
      expect((await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent'), h.deps))?.reply).toBe('failed, tal please check');
      expect(h.calls.length).toBe(1);
    }
    const h = harness({ throws: true });
    expect((await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent'), h.deps))?.reply).toBe('failed, tal please check');
    expect(h.calls.length).toBe(1);
  });

  test('anything else in a trigger channel -> normal agent turn', async () => {
    const h = harness();
    for (const t of ['run the intro agent please', 'can you run the intro agent', 'what is the intro agent?', 'hello']) {
      expect(await handleTagTrigger(msg(INTRO, TAL, t), h.deps)).toBeNull();
    }
    expect(h.calls.length).toBe(0);
  });

  test('no config -> no behaviour change', async () => {
    const h = harness();
    expect(await handleTagTrigger(msg(INTRO, TAL, 'run the intro agent'), { ...h.deps, config: null })).toBeNull();
  });

  test('fire URL/token env vars are hidden from agent processes', () => {
    for (const k of ['INTRO_AGENT_FIRE_URL', 'INTRO_AGENT_FIRE_TOKEN', 'RECAP_AGENT_FIRE_URL', 'RECAP_AGENT_FIRE_TOKEN']) expect(isServerSecretEnv(k)).toBe(true);
    expect(isServerSecretEnv('FIREBASE_CONFIG_PROD')).toBe(false);
  });
});
