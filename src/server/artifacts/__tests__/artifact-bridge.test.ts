import { describe, expect, test } from 'bun:test';
import { injectBridge } from '../artifact-bridge.ts';
import { accessOf, issuePass, rights, verifyPass } from '../artifact-access.ts';
import { ArtifactStore } from '../artifact-store.ts';

describe('per-page access setting', () => {
  test('defaults to signed-in / own; reads public + publicRead from the artifact line', () => {
    expect(accessOf('<!-- artifact: {"title":"t"} --><p>x</p>')).toEqual({ mode: 'signed-in', publicRead: 'own' });
    expect(accessOf('<!-- artifact: {"title":"t","access":"public"} -->')).toEqual({ mode: 'public', publicRead: 'own' });
    expect(accessOf('<!-- artifact: {"access":"public","publicRead":"all"} -->')).toEqual({ mode: 'public', publicRead: 'all' });
    expect(accessOf('<p>no meta</p>')).toEqual({ mode: 'signed-in', publicRead: 'own' });
  });

  test('rights: signed-in users do everything; anonymous only submit (and read all only when publicRead=all)', () => {
    const user = { sid: 's', aid: 'a', kind: 'user' as const, who: 'e@x' };
    const anon = { sid: 's', aid: 'a', kind: 'anon' as const, who: 'anon:1' };
    expect(rights(user, { mode: 'signed-in', publicRead: 'own' })).toEqual({ readShared: true, writeShared: true, readAllResponses: true, submit: true, notify: true });
    expect(rights(anon, { mode: 'public', publicRead: 'own' })).toEqual({ readShared: false, writeShared: false, readAllResponses: false, submit: true, notify: false });
    expect(rights(anon, { mode: 'public', publicRead: 'all' })).toMatchObject({ readShared: true, readAllResponses: true, writeShared: false, notify: false });
    expect(rights(anon, { mode: 'signed-in', publicRead: 'own' }).submit).toBe(false); // page switched back to private
  });

  test('publicWrite: an open board anyone may edit — only on public pages, never notify', () => {
    const anon = { sid: 's', aid: 'a', kind: 'anon' as const, who: 'anon:1' };
    const open = accessOf('<!-- artifact: {"access":"public","publicWrite":true} -->');
    expect(open).toEqual({ mode: 'public', publicRead: 'own', publicWrite: true });
    expect(rights(anon, open)).toMatchObject({ readShared: true, writeShared: true, notify: false });
    // publicWrite on a signed-in page is ignored
    const closed = accessOf('<!-- artifact: {"publicWrite":true} -->');
    expect(closed).toEqual({ mode: 'signed-in', publicRead: 'own' });
    expect(rights(anon, closed).writeShared).toBe(false);
  });
});

describe('page pass', () => {
  test('is bound to one page, rejects tampering and other pages', () => {
    const p = issuePass('s1', 'a1', { kind: 'anon', who: 'anon:abc' });
    expect(verifyPass(p, 's1', 'a1')).toMatchObject({ kind: 'anon', who: 'anon:abc' });
    expect(verifyPass(p, 's1', 'a2')).toBeNull();
    expect(verifyPass(p, 's2', 'a1')).toBeNull();
    const [body, sig] = p.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), kind: 'user' })).toString('base64url');
    expect(verifyPass(`${forged}.${sig}`, 's1', 'a1')).toBeNull();
    expect(verifyPass(undefined, 's1', 'a1')).toBeNull();
  });
});

describe('responses', () => {
  test('one row per respondent; a resubmit replaces only your own; others untouched', () => {
    const s = new ArtifactStore({ dbPath: ':memory:' });
    s.submit('s', 'a', 'anon:1', 'anon', { vote: 'B' });
    s.submit('s', 'a', 'irad@x', 'user', { vote: 'C' });
    s.submit('s', 'a', 'anon:1', 'anon', { vote: 'D' });
    expect(s.responses('s', 'a').map(r => [r.who, (r.value as any).vote]).sort()).toEqual([['anon:1', 'D'], ['irad@x', 'C']]);
    expect(s.responses('s', 'a', 'anon:1')).toHaveLength(1);
    expect(s.responses('s', 'other')).toEqual([]);
  });
});

describe('sign-in survives a restart', () => {
  test('the claims key is persisted under sessions/ (a pass signed before a restart still verifies after)', async () => {
    const { readFileSync } = await import('node:fs');
    const { dataPath } = await import('../../paths.ts');
    const p = issuePass('s9', 'a9', { kind: 'anon', who: 'anon:z' });
    const key = readFileSync(dataPath('sessions/.claims-secret'), 'utf-8').trim();
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    // Simulate a fresh process: a new module instance reads the same key from disk.
    const fresh = await import(`../artifact-access.ts?restart=${Date.now()}`);
    expect(fresh.verifyPass(p, 's9', 'a9')).toMatchObject({ who: 'anon:z' });
  });
});

describe('sign-in bar', () => {
  const run = (touch: (s: any) => void) => {
    const js = /<script data-shraga-bridge>([\s\S]*?)<\/script>/.exec(injectBridge('<head></head>', { api: '/x', pass: null, viewer: null, access: { mode: 'signed-in', publicRead: 'own' }, signInUrl: '/?return=x' }))![1];
    const inserted: any[] = [];
    const doc: any = { body: { firstChild: null, insertBefore: (el: any) => inserted.push(el) }, createElement: () => ({ setAttribute() {}, style: {} }), addEventListener() {} };
    const win: any = {};
    new Function('window', 'document', 'fetch', js)(win, doc, () => Promise.reject(new Error('no')));
    touch(win.shraga);
    return inserted.length;
  };
  test('stays hidden on pages that never use shraga; shows once when a page checks or calls it', async () => {
    expect(run(() => {})).toBe(0);
    expect(run((s) => s.available)).toBe(1);
    expect(run((s) => { s.load().catch(() => {}); s.save('k', 1).catch(() => {}); })).toBe(1);
  });
});

describe('injected page config', () => {
  test('config is JSON-escaped so a value cannot close the script tag; no redirect into the app', () => {
    const out = injectBridge('<head></head>', { api: '/x', pass: 'p', viewer: { kind: 'user', who: '</script><b>x' }, access: { mode: 'signed-in', publicRead: 'own' }, signInUrl: '/' });
    expect(out.match(/<\/script>/g)).toHaveLength(1);
    expect(out).not.toContain('location.replace');
  });
});
