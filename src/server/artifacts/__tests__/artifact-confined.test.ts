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
const LOCKED = { stranger: 302, viewer: 200, policy: 'sandbox allow-scripts', notify: 403, anon: 403 };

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

  test('an index that cannot be read is taken as confined; a page nobody confined is served as before', () => {
    const { sid, id } = setup(true), free = setup(false);
    expect([isConfined(sid, id), isConfined(free.sid, free.id), isConfined('no-such-conversation', id)]).toEqual([true, false, false]);
    writeFileSync(dataPath(`sessions/${sid}/artifacts/_index.json`), '{"artifacts": [');
    expect(isConfined(sid, id)).toBe(true);
  });
});
