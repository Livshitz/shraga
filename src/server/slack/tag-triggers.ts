// Slack tag triggers: a fixed phrase, said by an allowed person in one channel, fires one HTTPS POST
// (e.g. a Claude Code routine's /fire URL) and gets a one-line thread reply. No agent turn runs, so the
// checks are code, not judgment. Config is per deployment: dataPath('slack-tag-triggers.json').
// Secrets come from env only (names are in the config); values are never logged, stored or echoed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from '../paths.ts';

export interface TagTrigger {
  name: string;
  channel: string;
  phrase: string;
  allowedUsers: string[];
  cooldownSec: number;
  urlEnv: string;
  tokenEnv: string;
  headers?: Record<string, string>;
}
export interface TagTriggerConfig {
  triggers: TagTrigger[];
  /** Messages starting with one of these (after the mention) are dropped silently in trigger channels. */
  ignorePrefixes?: string[];
  replies?: Partial<Record<'started' | 'cooldown' | 'notSetUp' | 'failed', string>>;
  timeoutMs?: number;
}
export interface TagTriggerInput {
  channel: string;
  user?: string;
  text: string;
  botId?: string;
  raw?: Record<string, unknown>;
}
/** `null` = not ours, run the normal agent turn. `{ reply: null }` = ours, drop silently. */
export type TagTriggerResult = null | { reply: string | null; trigger?: string; outcome: string };

const DEFAULT_REPLIES = {
  started: 'started',
  cooldown: 'already started a few minutes ago',
  notSetUp: 'not set up yet',
  failed: 'failed, tal please check',
};

export interface TagTriggerDeps {
  config: TagTriggerConfig | null;
  env: Record<string, string | undefined>;
  now: () => number;
  fetch: typeof fetch;
  loadState: () => Record<string, number>;
  saveState: (s: Record<string, number>) => void;
  log: (line: string) => void;
}

export function normalize(text: string): string {
  return text
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/gi, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.!?,;:…_*~\-–—]+$/u, '')
    .trim();
}

export function isAppPosted(m: TagTriggerInput): boolean {
  const r = m.raw || {};
  return !!(m.botId || r.bot_id || r.app_id || r.bot_profile || /sent using/i.test(m.text || ''));
}

export async function handleTagTrigger(m: TagTriggerInput, d: TagTriggerDeps): Promise<TagTriggerResult> {
  const cfg = d.config;
  if (!cfg?.triggers?.length) return null;
  // Match on the text before any "Sent using …" footer, so an app-posted copy of the phrase is caught below.
  const text = normalize((m.text || '').split(/sent using/i)[0]);
  const inTriggerChannel = cfg.triggers.some(t => t.channel === m.channel);
  const ignored = (cfg.ignorePrefixes || []).some(p => text.startsWith(normalize(p)));
  if (inTriggerChannel && ignored) return { reply: null, outcome: 'ignored-prefix' };

  const t = cfg.triggers.find(x => normalize(x.phrase) === text);
  if (!t) return null;
  const drop = (outcome: string): TagTriggerResult => { d.log(`[tag-trigger] ${t.name}: ${outcome}`); return { reply: null, trigger: t.name, outcome }; };
  if (isAppPosted(m)) return drop('app-posted');
  if (m.channel !== t.channel) return drop('wrong-channel');
  if (!m.user || !t.allowedUsers.includes(m.user)) return drop('sender-not-allowed');

  const replies = { ...DEFAULT_REPLIES, ...cfg.replies };
  const answer = (outcome: keyof typeof DEFAULT_REPLIES): TagTriggerResult => {
    d.log(`[tag-trigger] ${t.name}: ${outcome} (user=${m.user})`);
    return { reply: replies[outcome], trigger: t.name, outcome };
  };
  const url = d.env[t.urlEnv];
  const token = d.env[t.tokenEnv];
  if (!url || !token) return answer('notSetUp');
  if (!/^https:\/\//i.test(url)) return answer('notSetUp');

  // Check + stamp before any await, so two messages arriving together cannot both fire.
  const state = d.loadState();
  const now = d.now();
  if (state[t.name] && now - state[t.name] < t.cooldownSec * 1000) return answer('cooldown');
  state[t.name] = now;
  d.saveState(state);

  try {
    const res = await d.fetch(url, {
      method: 'POST',
      headers: { ...(t.headers || {}), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 15_000),
    });
    if (res.ok) return answer('started');
    d.log(`[tag-trigger] ${t.name}: POST returned HTTP ${res.status}`);
    return answer('failed');
  } catch (err) {
    d.log(`[tag-trigger] ${t.name}: POST error ${(err as Error).name}`);
    return answer('failed');
  }
}

// ── Live wiring ───────────────────────────────────────────────────────────────
const CONFIG_PATH = () => dataPath('slack-tag-triggers.json');
const STATE_PATH = () => dataPath('state', 'slack-tag-triggers.json');

function readJson<T>(p: string): T | null {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, 'utf-8')) as T : null; }
  catch (err) { console.warn(`[tag-trigger] unreadable ${path.basename(p)}:`, (err as Error).message); return null; }
}

export function liveDeps(): TagTriggerDeps {
  return {
    config: readJson<TagTriggerConfig>(CONFIG_PATH()),
    env: process.env,
    now: Date.now,
    fetch: globalThis.fetch,
    loadState: () => readJson<Record<string, number>>(STATE_PATH()) || {},
    saveState: (s) => { mkdirSync(path.dirname(STATE_PATH()), { recursive: true }); writeFileSync(STATE_PATH(), JSON.stringify(s)); },
    log: (l) => console.log(l),
  };
}
