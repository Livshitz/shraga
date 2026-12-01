import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ArtifactStore } from '../artifact-store.ts';
import { injectBridge } from '../artifact-bridge.ts';
const CFG = { api: '/x', pass: null, viewer: null, access: { mode: 'signed-in' as const, publicRead: 'own' as const }, signInUrl: '/' };

describe('ArtifactStore', () => {
  test('set/get/list/delete round-trip, scoped per session + artifact, records the writer', () => {
    const s = new ArtifactStore({ dbPath: ':memory:' });
    s.set('s1', 'a1', 'rank', { A: 2, B: 1 }, 'elya@x');
    s.set('s1', 'a1', 'comment:B', 'hook angrier', 'irad@x');
    s.set('s1', 'a2', 'rank', 'other artifact', 'elya@x');
    s.set('s2', 'a1', 'rank', 'other session', 'elya@x');

    expect(s.list('s1', 'a1').map(e => e.key)).toEqual(['comment:B', 'rank']);
    expect(s.get('s1', 'a1', 'rank')?.value).toEqual({ A: 2, B: 1 });
    expect(s.get('s1', 'a1', 'comment:B')?.updatedBy).toBe('irad@x');

    s.set('s1', 'a1', 'rank', { A: 1 }, 'irad@x'); // upsert
    expect(s.get('s1', 'a1', 'rank')).toMatchObject({ value: { A: 1 }, updatedBy: 'irad@x' });

    expect(s.delete('s1', 'a1', 'rank', 'elya@x')).toBe(1);
    expect(s.get('s1', 'a1', 'rank')).toBeNull();
    expect(s.delete('s1', 'a1', undefined, 'elya@x')).toBe(1);
    expect(s.list('s1', 'a1')).toEqual([]);
    expect(s.list('s1', 'a2')).toHaveLength(1);
    expect(s.list('s2', 'a1')).toHaveLength(1);
  });

  test('rejects missing key/value and oversized values', () => {
    const s = new ArtifactStore({ dbPath: ':memory:', maxValueBytes: 10 });
    expect(() => s.set('s', 'a', '', 1, 'u')).toThrow();
    expect(() => s.set('s', 'a', 'k', undefined, 'u')).toThrow();
    expect(() => s.set('s', 'a', 'k', 'x'.repeat(20), 'u')).toThrow(/bytes/);
  });

  test('onChange fires on writes and deletes', () => {
    const s = new ArtifactStore({ dbPath: ':memory:' });
    const seen: string[] = [];
    s.onChange(c => seen.push(`${c.key}:${c.deleted}:${c.by}`));
    s.set('s', 'a', 'k', 1, 'u');
    s.delete('s', 'a', 'k', 'u');
    s.delete('s', 'a', 'missing', 'u'); // no row → no event
    expect(seen).toEqual(['k:false:u', 'k:true:u']);
  });

  test('persists across instances on disk (concurrent writers keep every write)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'artstore-'));
    const dbPath = path.join(dir, 'store.db');
    try {
      const a = new ArtifactStore({ dbPath });
      const b = new ArtifactStore({ dbPath });
      await Promise.all(Array.from({ length: 50 }, (_, i) => Promise.resolve().then(() => (i % 2 ? a : b).set('s', 'x', `k${i}`, i, 'u'))));
      a.close(); b.close();
      const c = new ArtifactStore({ dbPath });
      expect(c.list('s', 'x')).toHaveLength(50);
      c.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('injectBridge', () => {
  test('goes inside <head>, never before the doctype, and only once', () => {
    const html = '<!-- artifact: {"title":"t"} -->\n<!DOCTYPE html><html><head><title>x</title></head><body></body></html>';
    const out = injectBridge(html, CFG);
    expect(out.indexOf('data-shraga-bridge')).toBeGreaterThan(out.indexOf('<head>'));
    expect(out.indexOf('data-shraga-bridge')).toBeLessThan(out.indexOf('<title>'));
    expect(injectBridge(out, CFG)).toBe(out);
  });
  test('no <head>: after <html>, else after doctype', () => {
    expect(injectBridge('<!doctype html><html><body>x</body></html>', CFG)).toMatch(/^<!doctype html><html><script data-shraga-bridge>/);
    expect(injectBridge('<!doctype html><body>x</body>', CFG)).toMatch(/^<!doctype html><script data-shraga-bridge>/);
    expect(injectBridge('<div>x</div>', CFG)).toMatch(/^<script data-shraga-bridge>/);
  });
  test('does not match <header>', () => {
    const out = injectBridge('<!doctype html><header>h</header>', CFG);
    expect(out).toMatch(/^<!doctype html><script data-shraga-bridge>/);
  });
});

describe('createArtifactTap (API / wake turns register artifacts too)', () => {
  test('a Write with artifact meta registers + emits; late tool_use_input is resolved by toolUseId', async () => {
    const { createArtifactTap } = await import('../artifacts.handler.ts');
    const { listArtifacts } = await import('../artifacts.service.ts');
    const sid = `api-test-${Date.now()}`;
    const emitted: any[] = [];
    const tap = createArtifactTap(sid, (e) => emitted.push(e));
    const html = '<!-- artifact: {"title": "Review", "dimensions": [800, 600]} --><html><body>hi</body></html>';
    tap({ type: 'tool_use', tool: 'Write', toolUseId: 't1', input: {} });          // partial input
    tap({ type: 'tool_use_input', toolUseId: 't1', input: { file_path: '/tmp/x-review.html', content: html } });
    expect(emitted).toHaveLength(0);                                                 // registers on the result, once
    tap({ type: 'tool_result', toolUseId: 't1', output: 'ok' });
    tap({ type: 'tool_use', tool: 'Bash', toolUseId: 't2', input: { command: 'ls' } }); // ignored
    tap({ type: 'tool_result', toolUseId: 't2', output: '' });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: 'artifact', sessionId: sid, title: 'Review', dimensions: [800, 600] });
    expect(listArtifacts(sid).map((a: any) => a.title)).toEqual(['Review']);
  });

  test('an Edit is served with ITS change (not one edit behind); a re-Write of the same file updates, never duplicates', async () => {
    const { writeFileSync, readFileSync } = await import('node:fs');
    const { createArtifactTap } = await import('../artifacts.handler.ts');
    const { listArtifacts, getArtifactHtml } = await import('../artifacts.service.ts');
    const dir = mkdtempSync(path.join(tmpdir(), 'arttap-'));
    const file = path.join(dir, 'page.html');
    const sid = `api-edit-${Date.now()}`;
    const tap = createArtifactTap(sid, () => {});
    try {
      const v1 = '<!-- artifact: {"title": "P", "dimensions": [10, 10]} --><p>one</p>';
      writeFileSync(file, v1);
      tap({ type: 'tool_use', tool: 'Write', toolUseId: 'w1', input: { file_path: file, content: v1 } });
      tap({ type: 'tool_result', toolUseId: 'w1', output: 'ok' });
      const id = listArtifacts(sid)[0].id;

      // Edit: the stream announces it BEFORE the tool writes the file; the write lands, then the result.
      tap({ type: 'tool_use', tool: 'Edit', toolUseId: 'e1', input: { file_path: file, old_string: 'one', new_string: 'two' } });
      writeFileSync(file, readFileSync(file, 'utf-8').replace('one', 'two'));
      tap({ type: 'tool_result', toolUseId: 'e1', output: 'updated' });
      expect(getArtifactHtml(sid, id)).toContain('<p>two</p>');

      const v3 = v1.replace('one', 'three');
      writeFileSync(file, v3);
      tap({ type: 'tool_use', tool: 'Write', toolUseId: 'w2', input: { file_path: file, content: v3 } });
      tap({ type: 'tool_result', toolUseId: 'w2', output: 'ok' });
      expect(listArtifacts(sid)).toHaveLength(1);
      expect(getArtifactHtml(sid, id)).toContain('<p>three</p>');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
