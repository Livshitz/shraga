// Per-artifact key/value store: lets an artifact page save state (ranks, picks, comments, form
// answers) that the agent — and any API/MCP caller — reads back later. Artifacts render in a
// sandboxed iframe with no storage and no credentials, so the page writes through the host app
// (postMessage bridge → /api/artifacts/:sid/:id/data), never directly.
//
// bun:sqlite, one table, WAL. Lives under data/sessions/ (already gitignored by data-sync), so
// data sync never commits it. Values are JSON; every write records who made it.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from '../paths.ts';

export interface ArtifactDataEntry {
  key: string;
  value: unknown;
  updatedBy: string;
  updatedAt: number;
}

export interface ArtifactResponse {
  who: string;
  kind: 'user' | 'anon';
  value: unknown;
  updatedAt: number;
}

export type ArtifactDataChange = { sessionId: string; artifactId: string; key: string; deleted: boolean; by: string };

export class ArtifactStoreOptions {
  dbPath = dataPath('sessions/artifact-store.db');
  /** Max bytes of one JSON value — keeps a buggy page from filling the disk. */
  maxValueBytes = 256 * 1024;
}

export class ArtifactStore {
  private db: Database;
  private listeners = new Set<(c: ArtifactDataChange) => void>();

  public constructor(public options?: Partial<ArtifactStoreOptions>) {
    this.options = { ...new ArtifactStoreOptions(), ...options };
    const p = this.options.dbPath!;
    if (p !== ':memory:') mkdirSync(path.dirname(p), { recursive: true });
    this.db = new Database(p, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS artifact_data (
      sid TEXT NOT NULL, aid TEXT NOT NULL, key TEXT NOT NULL,
      value TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (sid, aid, key))`);
    // Responses: one row per respondent (signed-in email or anonymous visitor id), only they can replace it.
    this.db.exec(`CREATE TABLE IF NOT EXISTS artifact_responses (
      sid TEXT NOT NULL, aid TEXT NOT NULL, who TEXT NOT NULL, kind TEXT NOT NULL,
      value TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (sid, aid, who))`);
  }

  public responses(sid: string, aid: string, who?: string): ArtifactResponse[] {
    const rows = (who
      ? this.db.query('SELECT who, kind, value, updated_at FROM artifact_responses WHERE sid = ? AND aid = ? AND who = ?').all(sid, aid, who)
      : this.db.query('SELECT who, kind, value, updated_at FROM artifact_responses WHERE sid = ? AND aid = ? ORDER BY updated_at').all(sid, aid)) as { who: string; kind: string; value: string; updated_at: number }[];
    return rows.map(r => ({ who: r.who, kind: r.kind as ArtifactResponse['kind'], value: JSON.parse(r.value), updatedAt: r.updated_at }));
  }

  public submit(sid: string, aid: string, who: string, kind: ArtifactResponse['kind'], value: unknown): ArtifactResponse {
    if (!who) throw new Error('who required');
    if (value === undefined) throw new Error('value required');
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > this.options!.maxValueBytes!) throw new Error(`value over ${this.options!.maxValueBytes} bytes`);
    const now = Date.now();
    this.db.query(`INSERT INTO artifact_responses (sid, aid, who, kind, value, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (sid, aid, who) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(sid, aid, who, kind, json, now);
    this.emit({ sessionId: sid, artifactId: aid, key: `response:${who}`, deleted: false, by: who });
    return { who, kind, value, updatedAt: now };
  }

  public deleteResponses(sid: string, aid: string, who?: string): number {
    return (who
      ? this.db.query('DELETE FROM artifact_responses WHERE sid = ? AND aid = ? AND who = ?').run(sid, aid, who)
      : this.db.query('DELETE FROM artifact_responses WHERE sid = ? AND aid = ?').run(sid, aid)).changes;
  }

  public list(sid: string, aid: string): ArtifactDataEntry[] {
    const rows = this.db.query('SELECT key, value, updated_by, updated_at FROM artifact_data WHERE sid = ? AND aid = ? ORDER BY key')
      .all(sid, aid) as { key: string; value: string; updated_by: string; updated_at: number }[];
    return rows.map(r => ({ key: r.key, value: JSON.parse(r.value), updatedBy: r.updated_by, updatedAt: r.updated_at }));
  }

  public get(sid: string, aid: string, key: string): ArtifactDataEntry | null {
    return this.list(sid, aid).find(e => e.key === key) ?? null;
  }

  public set(sid: string, aid: string, key: string, value: unknown, by: string): ArtifactDataEntry {
    if (!key) throw new Error('key required');
    if (value === undefined) throw new Error('value required');
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > this.options!.maxValueBytes!) throw new Error(`value over ${this.options!.maxValueBytes} bytes`);
    const now = Date.now();
    this.db.query(`INSERT INTO artifact_data (sid, aid, key, value, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (sid, aid, key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(sid, aid, key, json, by, now);
    this.emit({ sessionId: sid, artifactId: aid, key, deleted: false, by });
    return { key, value, updatedBy: by, updatedAt: now };
  }

  /** Delete one key, or every key of the artifact when `key` is omitted. Returns rows removed. */
  public delete(sid: string, aid: string, key: string | undefined, by: string): number {
    const res = key
      ? this.db.query('DELETE FROM artifact_data WHERE sid = ? AND aid = ? AND key = ?').run(sid, aid, key)
      : this.db.query('DELETE FROM artifact_data WHERE sid = ? AND aid = ?').run(sid, aid);
    if (res.changes) this.emit({ sessionId: sid, artifactId: aid, key: key ?? '*', deleted: true, by });
    return res.changes;
  }

  public onChange(fn: (c: ArtifactDataChange) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public close(): void { this.db.close(); }

  private emit(c: ArtifactDataChange): void {
    for (const fn of this.listeners) {
      try { fn(c); } catch (e) { console.error('[artifact-store] listener failed:', (e as Error).message); }
    }
  }
}

let _store: ArtifactStore | null = null;
/** Process-wide store (lazy, so tests and passive boots that never touch it open no DB). */
export function artifactStore(): ArtifactStore {
  return _store ??= new ArtifactStore();
}
