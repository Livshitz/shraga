// Confined pages: the host's limits hold whatever the page says about itself, and through every way a page can change.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { dataPath } from '../../paths.ts';
import { issuePass, setPageCookie } from '../artifact-access.ts';
import { createArtifactTap, handleArtifactToolUse } from '../artifacts.handler.ts';
import { artifactsRouter } from '../artifacts.routes.ts';
import { isConfined, listArtifacts } from '../artifacts.service.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'confined-'));
const USER = { uid: 'u1', email: 'u1@team.test' };
let server: any, base = '', n = 0;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post('/test-sign-in', (req, res) => { setPageCookie(req, res, USER); res.json({}); });
  app.use(artifactsRouter);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

/** The page asks for everything it can ask for. */
const WANTS = '<!-- artifact: {"title": "T", "access": "public", "publicRead": "all", "publicWrite": true, "sandbox": false} -->';
const setup = (confined: boolean) => {
  const sid = `confined-${process.pid}-${++n}`, file = path.join(dir, `${n}.html`);
  const write = (html: string, tap: (ev: any) => void) => {
    writeFileSync(file, html);
    tap({ type: 'tool_use', tool: 'Write', toolUseId: 'w', input: { file_path: file, content: html } });
    tap({ type: 'tool_result', toolUseId: 'w', output: '' });
  };
  write(`${WANTS}<p>one</p>`, createArtifactTap(sid, () => {}, confined ? { confined: true } : undefined));
  return { sid, file, write, id: listArtifacts(sid)[0]!.id };
};
const cookie = async () => (await fetch(`${base}/test-sign-in`, { method: 'POST' })).headers.get('set-cookie')!.split(';')[0]!;
/** What a stranger gets, what a signed-in viewer gets, and what the page can do with its pass. */
const seen = async (sid: string, id: string) => {
  const url = `${base}/api/artifacts/${sid}/${id}`;
  const stranger = await fetch(url, { redirect: 'manual' }), viewer = await fetch(url, { headers: { cookie: await cookie() } });
  const notify = await fetch(`${url}/page/notify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-page-pass': issuePass(sid, id, { kind: 'user', who: USER.email, ...USER }) }, body: '{"message":"do this"}' });
  const anon = await fetch(`${url}/page/submit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-page-pass': issuePass(sid, id, { kind: 'anon', who: 'anon:1' }) }, body: '{"value":1}' });
  return { stranger: stranger.status, viewer: viewer.status, policy: viewer.headers.get('content-security-policy'), notify: notify.status, anon: anon.status, body: await viewer.text() };
};
const LOCKED = { stranger: 302, viewer: 200, policy: expect.stringMatching(/^sandbox allow-scripts; default-src 'none';/), notify: 403, anon: 403 };
const page = async (sid: string, id: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}/api/artifacts/${sid}/${id}`, { redirect: 'manual', headers: { cookie: await cookie(), ...headers } });
  return { status: res.status, policy: res.headers.get('content-security-policy'), body: await res.text() };
};

describe('a confined page', () => {
  test('is sandboxed, for signed-in viewers only, and cannot wake the agent; the same page without it gets all it asks for', async () => {
    const locked = setup(true), free = setup(false);
    expect(await seen(locked.sid, locked.id)).toMatchObject(LOCKED);
    expect(await seen(free.sid, free.id)).toMatchObject({ stranger: 200, viewer: 200, policy: null, notify: 200, anon: 200 });
  });

  test('stays confined after an edit, a rewrite, a rewrite by id, and later turns that register without the option', async () => {
    const { sid, file, write, id } = setup(true), plain = createArtifactTap(sid, () => {});
    writeFileSync(file, readFileSync(file, 'utf-8').replace('one', 'two'));
    plain({ type: 'tool_use', tool: 'Edit', toolUseId: 'e', input: { file_path: file } });
    plain({ type: 'tool_result', toolUseId: 'e', output: '' });
    expect(await seen(sid, id)).toMatchObject({ ...LOCKED, body: expect.stringContaining('<p>two</p>') });
    write(`${WANTS}<p>three</p>`, plain);
    expect(await seen(sid, id)).toMatchObject({ ...LOCKED, body: expect.stringContaining('<p>three</p>') });
    handleArtifactToolUse(sid, 'Write', { file_path: path.join(dir, 'other.html'), content: `<!-- artifact: {"title": "T", "id": "${id}", "access": "public"} --><p>four</p>` });
    expect(await seen(sid, id)).toMatchObject({ ...LOCKED, body: expect.stringContaining('<p>four</p>') });
    expect(listArtifacts(sid)).toHaveLength(1);
  });

  test('stays confined when the index is lost, damaged, or damaged and written anew; pages that are listed are as before', async () => {
    for (const harm of ['lost', 'damaged', 'written anew']) {
      const { sid, id, file } = setup(true), free = setup(false), index = dataPath(`sessions/${sid}/artifacts/_index.json`);
      if (harm === 'lost') rmSync(index); else writeFileSync(index, '{"artifacts": [');
      if (harm === 'written anew') handleArtifactToolUse(sid, 'Write', { file_path: `${file}.other.html`, content: '<!-- artifact: {"title": "Other"} --><p>other</p>' });
      expect([harm, await seen(sid, id)]).toMatchObject([harm, LOCKED]);
      expect([isConfined(free.sid, free.id), (await page(free.sid, free.id)).policy]).toEqual([false, null]);
      if (harm === 'written anew') expect(listArtifacts(sid).map((a) => [a.title, isConfined(sid, a.id)])).toEqual([['Other', false]]);
    }
  });

  test('has no other address, on any route', async () => {
    const { sid, id } = setup(true), headers = { cookie: await cookie() };
    const pass = (s: string, i: string) => issuePass(decodeURIComponent(s), decodeURIComponent(i), { kind: 'user', who: USER.email, ...USER });
    const odd: [string, string][] = [
      ...['.%2F', '.%2F.%2F', '%2F', 'x%2F..%2F', '..%2Fartifacts%2F', '.%5C', '..%5Cartifacts%5C', '.%252F', 'x%252F..%252F', '%2E%2F', '%20', '%00', '%0A', '%EF%BB%BF'].map((p): [string, string] => [sid, p + id]),
      ...['.', '%20', '%2F', '%2F.', '%00', '%00.html', '.html', '%2520', '..', '%E2%80%8B'].map((s): [string, string] => [sid, id + s]),
      ...['.%2F', 'x%2F..%2F', '..%2Fsessions%2F', '.%5C', '.%252F', '%20', '%00'].map((p): [string, string] => [p + sid, id]),
      ...['.', '%20', '%2F', '%2F.', '%00', '%5C'].map((s): [string, string] => [sid + s, id]),
      ['other', `..%2F..%2F${sid}%2Fartifacts%2F${id}`], [`${sid}%2Fartifacts%2F..`, id], [sid, '..%2F..'], ['..%2F..', 'x'],
    ];
    const open: string[] = [];
    for (const [s, i] of odd) {
      const url = `${base}/api/artifacts/${s}/${i}`;
      const get = await fetch(url, { headers, redirect: 'manual' }), head = await fetch(url, { method: 'HEAD', headers, redirect: 'manual' });
      if (get.status !== 404 || head.status !== 404) open.push(`${s}/${i} → ${get.status}/${head.status}, policy ${get.headers.get('content-security-policy')}`);
      for (const [method, end] of [['GET', '/page'], ['PUT', '/page/shared/k'], ['POST', '/page/submit'], ['POST', '/page/notify'], ['GET', '/meta'], ['GET', '/data'], ['PUT', '/data/k']] as const) {
        const res = await fetch(url + end, { method, headers: { ...headers, 'content-type': 'application/json', 'x-page-pass': pass(s, i) }, ...(method !== 'GET' && { body: '{"value":1,"message":"x"}' }) });
        if (res.status < 400) open.push(`${method} ${s}/${i}${end} → ${res.status}`);
      }
    }
    // Where the disk does not tell capitals apart, these open the page, but never without its limits.
    for (const [s, i] of [[sid, id.toUpperCase()], [sid.toUpperCase(), id], [sid.toUpperCase(), id.toUpperCase()]] as const) {
      const got = await page(s, i);
      if (got.status !== 404 && !got.policy?.startsWith('sandbox allow-scripts; ')) open.push(`${s}/${i} → ${got.status}, policy ${got.policy}`);
    }
    expect(open).toEqual([]);
  });

  test('is given no network and nothing about its viewer; alone in a tab it sits in a frame that opens only such pages', async () => {
    const { sid, id } = setup(true), free = setup(false);
    const inFrame = await page(sid, id, { 'sec-fetch-dest': 'iframe' }), alone = await page(sid, id, { 'sec-fetch-dest': 'document' });
    for (const rule of ["default-src 'none'", "form-action 'none'", "base-uri 'none'"]) expect(inFrame.policy).toContain(rule);
    expect(inFrame.policy).not.toMatch(/https?:|\*|'self'|allow-(?!scripts)/);
    expect(inFrame.body).toBe(`${WANTS}<p>one</p>`); // no pass, no address, no `shraga`
    expect(alone.body).toContain(`<iframe sandbox="allow-scripts" src="/api/artifacts/${sid}/${id}">`);
    expect(alone.body).not.toMatch(/<p>one|u1@team|<script/);
    expect(alone.policy).toBe(`default-src 'none'; style-src 'unsafe-inline'; frame-src ${base.slice(7)}/api/artifacts/; base-uri 'none'`);
    for (const dest of ['document', 'iframe']) expect((await page(free.sid, free.id, { 'sec-fetch-dest': dest })).body).toMatch(/data-shraga-bridge[^]*u1@team\.test[^]*<p>one/);
  });
});

describe('the ids of a page', () => {
  test('every kind of conversation that is in use opens as before', async () => {
    const uuid = crypto.randomUUID();
    for (const sid of [uuid, `api-${uuid}`, `sched-${uuid}-1789509088823`, 'sched-builtin-daily-kickoff-1789509088823', 'gmail-19af00c2d3e4-mu37ih23', 'whatsapp-1x2y3z-2', 'lane-daily-20261225-1100-ab12', 'my.agent_1', 'team:thread 1', 'שיחה-1']) {
      handleArtifactToolUse(sid, 'Write', { file_path: path.join(dir, 'kind.html'), content: `${WANTS}<p>kind</p>` });
      const got = await page(encodeURIComponent(sid), listArtifacts(sid)[0]!.id);
      expect([sid, got.status, got.policy, got.body.includes('<p>kind</p>')]).toEqual([sid, 200, null, true]);
      rmSync(dataPath('sessions', sid), { recursive: true, force: true });
    }
  });

  test('a conversation whose id cannot be a folder keeps no page', () => {
    for (const sid of ['../up', '.hidden', 'a/b', 'a\\b', 'end.', '']) {
      expect(handleArtifactToolUse(sid, 'Write', { file_path: '/x.html', content: `${WANTS}x` })).toBeNull();
      expect([listArtifacts(sid), isConfined(sid, 'art_1_a')]).toEqual([[], true]);
    }
  });
});
