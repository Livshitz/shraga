// Work Shraga said yes to, on disk until it is finished.
//
// A turn that starts from a session (web, Slack, a schedule) is marked `running` in the session index and picked up again
// after a restart. Work that arrives any other way had no such mark: a button on a page, a finished background job, a closed
// poll, a mail. It lived in a closure, and a restart lost it without a trace (2026-12-30: a reviewer's "Send to Shraga"
// was cut off by a deploy, and Shraga then said that it had never been pressed).
//
// So: `acceptRun` BEFORE the caller is told "queued", `started` when its turn begins, `done`/`failed` at the end. At boot
// `recoverRuns` hands everything unfinished to the handler of its kind. The file stays for two weeks, so what became of a
// request can be looked up by anyone, also from another conversation (`listRuns`).
//
// One JSON file per run under sessions/runs (the sessions dir is runtime state, never synced). Single writer: this process.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from './paths.ts';

const PREFIX = '[runs]';
const KEEP_MS = 14 * 24 * 3600_000;
/** Starts of one run, the first included. A run that takes the server down with it must not do so for ever. */
const MAX_ATTEMPTS = 4;

/** accepted = waits for its turn; running = its turn has begun, so parts of it may have happened;
 *  answered = the turn is over and its answer stored, only the delivery may be missing. */
export type RunStatus = 'accepted' | 'running' | 'answered' | 'done' | 'failed';

export interface AcceptedRun<P = any> {
  id: string;
  kind: string;
  sessionId: string;
  /** What the kind's handler needs to do it again. Plain JSON. */
  payload: P;
  /** What to look it up by, e.g. the page and who pressed. Never needed to run it. */
  about?: Record<string, string>;
  status: RunStatus;
  acceptedAt: number;
  startedAt?: number;
  endedAt?: number;
  attempts: number;
  error?: string;
}

export interface RunHandle<P = any> {
  readonly run: AcceptedRun<P>;
  started(): void;
  /** The answer is stored; what is left is telling it. */
  answered(patch?: Partial<P>): void;
  done(): void;
  failed(error: string): void;
}

export interface RunHandler<P = any> {
  /** Finish it. `run.status` still says how far it had come. Must end the handle. */
  resume(handle: RunHandle<P>): Promise<void>;
  /** It was started too often and will not be again: say so where the person will see it. */
  giveUp?(run: AcceptedRun<P>): Promise<void>;
}

const dir = () => { const d = dataPath('sessions/runs'); mkdirSync(d, { recursive: true, mode: 0o700 }); return d; };
const safe = (id: string) => id.replace(/[^\w.-]/g, '_').slice(0, 150);
const fileOf = (id: string) => path.join(dir(), `${safe(id)}.json`);
const isOpen = (r: AcceptedRun) => r.status !== 'done' && r.status !== 'failed';

const handlers = new Map<string, RunHandler>();
/** Runs this process works on, so that recovery (also a late handler's) never takes one up twice. */
const mine = new Set<string>();

function save(run: AcceptedRun): void {
  const file = fileOf(run.id), tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(run), { mode: 0o600 });
  renameSync(tmp, file);
}

function read(file: string): AcceptedRun | null {
  try {
    const r = JSON.parse(readFileSync(file, 'utf-8'));
    return r?.id && r.kind ? r : null;
  } catch (e) {
    console.error(`${PREFIX} unreadable ${path.basename(file)}:`, (e as Error).message);
    return null;
  }
}

function handleOf(run: AcceptedRun): RunHandle {
  const set = (patch: Partial<AcceptedRun>) => { Object.assign(run, patch); save(run); };
  const end = (status: 'done' | 'failed', error?: string) => {
    set({ status, endedAt: Date.now(), ...(error ? { error: error.slice(0, 500) } : {}) });
    mine.delete(run.id);
  };
  return {
    run,
    started: () => set({ status: 'running', startedAt: Date.now() }),
    answered: (patch) => set({ status: 'answered', payload: { ...run.payload, ...patch } }),
    done: () => end('done'),
    failed: (error) => { console.warn(`${PREFIX} ${run.id} failed: ${error}`); end('failed', error); },
  };
}

/** Write it down. Throws when that fails: then it is NOT accepted, and the caller must not say that it is. */
export function acceptRun<P>(i: { id?: string; kind: string; sessionId: string; payload: P; about?: Record<string, string> }): RunHandle<P> {
  const id = i.id ?? `${i.kind}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const run: AcceptedRun<P> = { id, kind: i.kind, sessionId: i.sessionId, payload: i.payload, ...(i.about ? { about: i.about } : {}), status: 'accepted', acceptedAt: Date.now(), attempts: 1 };
  save(run);
  mine.add(id);
  return handleOf(run);
}

/** The record under this id, finished or not. A caller with a stable id asks first, so one event is never accepted twice. */
export function getRun(id: string): AcceptedRun | null {
  const f = fileOf(id);
  return existsSync(f) ? read(f) : null;
}

/** Oldest first. */
export function listRuns(where: (r: AcceptedRun) => boolean = () => true): AcceptedRun[] {
  return readdirSync(dir())
    .filter((f) => f.endsWith('.json'))
    .map((f) => read(path.join(dir(), f)))
    .filter((r): r is AcceptedRun => !!r && where(r))
    .sort((a, b) => a.acceptedAt - b.acceptedAt);
}

/** A run of its own finishes what was going on in this session: then the session index must not resume it as well. */
export const hasOpenRun = (sessionId: string): boolean =>
  listRuns((r) => r.sessionId === sessionId && (r.status === 'running' || r.status === 'answered')).length > 0;

/** `kind` can be resumed from now on. After recovery (a feature that connects late) its leftovers are taken up at once. */
export function onRunRecovery<P>(kind: string, handler: RunHandler<P>): void {
  handlers.set(kind, handler as RunHandler);
  if (recovered) takeUp((r) => r.kind === kind);
}

let recovered = false;

/** At boot, once: take up everything the previous process left unfinished, and drop old records. */
export function recoverRuns(): void {
  recovered = true;
  for (const r of listRuns((x) => !isOpen(x) && Date.now() - (x.endedAt ?? x.acceptedAt) > KEEP_MS)) rmSync(fileOf(r.id), { force: true });
  takeUp(() => true);
}

function takeUp(which: (r: AcceptedRun) => boolean): void {
  const left = listRuns((r) => isOpen(r) && !mine.has(r.id) && which(r));
  // In the order they came in within one conversation; different conversations do not wait for each other.
  const bySession = new Map<string, AcceptedRun[]>();
  for (const r of left) bySession.set(r.sessionId, [...(bySession.get(r.sessionId) ?? []), r]);
  for (const runs of bySession.values()) void (async () => { for (const r of runs) await resumeOne(r); })();
}

async function resumeOne(run: AcceptedRun): Promise<void> {
  if (mine.has(run.id)) return;
  const handler = handlers.get(run.kind);
  if (!handler) return console.warn(`${PREFIX} nobody takes up ${run.id} (kind ${run.kind}) yet`);
  mine.add(run.id);
  const handle = handleOf(run);
  try {
    if (run.attempts >= MAX_ATTEMPTS) {
      handle.failed(`cut off by ${run.attempts} restarts`);
      await handler.giveUp?.(run);
      return;
    }
    run.attempts++;
    save(run);
    console.log(`${PREFIX} taking up ${run.id} (${run.status}, attempt ${run.attempts})`);
    await handler.resume(handle);
  } catch (e) {
    if (isOpen(run)) handle.failed((e as Error).message);
    console.error(`${PREFIX} ${run.id} could not be finished:`, (e as Error).message);
  }
}

// ── Last steps ──────────────────────────────────────────────────────────────
// Telling an answer happens after its turn, when nothing holds the session lock any more. A shutdown waits for these too.
const settling = new Set<Promise<unknown>>();

export function settles<T>(p: Promise<T>): Promise<T> {
  settling.add(p);
  const over = () => { settling.delete(p); };
  p.then(over, over);
  return p;
}

export async function settled(maxMs: number): Promise<void> {
  if (settling.size) await Promise.race([Promise.allSettled([...settling]), new Promise((r) => setTimeout(r, maxMs))]);
}

/** For tests: forget what this process works on, as a new process would. */
export function __forgetRunsForTest(): void { mine.clear(); recovered = false; }
