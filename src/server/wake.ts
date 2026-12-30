// Waking a session from out-of-band work — "something finished while nobody was in the turn,
// tell the user, wherever that session speaks".
//
// Every async subsystem that resolves after its turn is over needs the SAME tail: persist the
// trigger as a user-channel message, run one agent turn on it, persist + broadcast the reply,
// mark it unread, and relay to the Slack thread when the session has one. polls.ts grew it first
// ("close then report"); background-jobs.ts needs it verbatim, so it lives here instead of twice.
//
// Decoupled from claude.ts via injected runners (see initWake) — same IoC polls.ts used, for the
// same reason (claude.ts ← → subsystem import cycle).
//
// Every wake is written down before anything else (accepted-runs.ts) and finished after a restart, wherever it was cut off.
import { appendMessage, clearPartial, getSession, readPartial, type ConvBlock } from './sessions.ts';
import { acceptRun, getRun, onRunRecovery, settles, type RunHandle } from './accepted-runs.ts';
import { RESUME_PROMPT } from './turn-cutoff.ts';
import { addUnread } from './unread.ts';
import { postMessage } from './slack/api.ts';
import { findSlackSessionBySessionId } from './slack/sessions.ts';
import { outboundMentions } from './slack/mention-rewrite.ts';
import { pipeAgentReply, type AgentEvent } from 'mcp-slack-use/src/ingress.ts';

const PREFIX = '[wake]';

export type TurnRunner = (args: {
  prompt: string; sessionId: string; uid: string; userEmail?: string;
  /** The session is ours and the turn begins. */
  onStart?: () => void;
  /** How long to wait for a busy session. */
  waitMs?: number;
}) => Promise<ConvBlock[]>;

let runTurn: TurnRunner | null = null;
let broadcastFn: ((ev: object) => void) | null = null;

export function initWake(deps: { runTurn: TurnRunner; broadcast: (ev: object) => void }): void {
  runTurn = deps.runTurn;
  broadcastFn = deps.broadcast;
  onRunRecovery<WakePayload>('wake', {
    async resume(handle) {
      const { run } = handle, { sessionId, payload } = run;
      if (run.status === 'answered') { await tell(handle, payload.answer ?? []); return; }
      let prompt = payload.prompt;
      if (run.status === 'running') {
        const partial = (readPartial(sessionId) ?? []).flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
        clearPartial(sessionId);
        appendMessage(sessionId, { id: crypto.randomUUID(), role: 'assistant', blocks: [{ type: 'text', text: `${partial ? `${partial}\n\n` : ''}[...response interrupted by server restart]` }] });
        prompt = `${RESUME_PROMPT}\n\nWhat you were asked:\n${payload.prompt}`;
      }
      if ((await finish(handle, prompt)) === 'no-output') await sorry(run.sessionId, payload, 'ran, but gave no answer');
    },
    giveUp: (run) => sorry(run.sessionId, run.payload, 'was cut off by several restarts and is not finished'),
  });
}

interface WakePayload {
  uid: string; userEmail?: string; prompt: string; title?: string; unreadFallback?: string; waitMs?: number;
  /** Stored once the turn is over, for the case that only the telling is missing. */
  answer?: ConvBlock[];
}

/** Never silent: whoever waits for this learns that it did not work out. */
const sorry = (sessionId: string, p: WakePayload, what: string) =>
  deliverToSession({ sessionId, uid: p.uid, title: p.title, text: `This ${what}. Please check it, and ask again if it is still needed:\n\n${p.prompt.slice(0, 600)}` });

/** True once boot has wired a turn runner. Callers that can degrade (deliver raw text instead of
 *  running a turn) check this rather than silently dropping their report. */
export function wakeReady(): boolean { return !!runTurn; }

export function broadcastSessionChanged(sessionId: string): void {
  broadcastFn?.({ type: 'session_messages_changed', sessionId });
}

/**
 * Put `text` into the session as an assistant message and push it to every surface that session
 * speaks on (web stream + unread badge, and the Slack thread when one is mapped).
 *
 * This is the delivery half on its own: used directly when we must report WITHOUT running a turn
 * (no runner wired, or the session stayed busy past the defer cap) so the outcome is still visible
 * rather than silently dropped.
 */
export async function deliverToSession(i: { sessionId: string; uid: string; text: string; title?: string }): Promise<void> {
  const text = i.text.trim();
  if (!text) return;
  appendMessage(i.sessionId, { id: crypto.randomUUID(), role: 'assistant', blocks: [{ type: 'text', text }] });
  broadcastSessionChanged(i.sessionId);
  addUnread(i.uid, i.sessionId, text.slice(0, 120), 'proactive', i.title);
  const slack = findSlackSessionBySessionId(i.sessionId);
  if (slack) await postMessage(slack.channel, text, slack.threadTs, slack.useUserToken)
    .catch((e) => console.error(`${PREFIX} slack deliver failed:`, (e as Error)?.message));
}

/** A finished turn as the events a live Slack reply is made of, so a woken reply looks the same. */
async function* slackEvents(blocks: ConvBlock[]): AsyncGenerator<AgentEvent> {
  for (const b of blocks) {
    if (b.type === 'text') yield { type: 'text_delta', text: b.text };
    else if (b.type === 'tool_use') yield { type: 'tool_use', tool: b.tool };
  }
}

export type WakeOutcome = 'woke' | 'no-session' | 'not-ready' | 'no-output';

/**
 * Run one agent turn on `prompt` in an existing session and deliver whatever it says.
 *
 * The caller is responsible for NOT calling this while a turn is already streaming in that
 * session (see isSessionLocked) — two concurrent turns would interleave into one transcript.
 */
export async function wakeSession(i: {
  sessionId: string; uid: string; userEmail?: string;
  prompt: string;
  /** Message channel tag for the injected trigger (e.g. 'poll', 'job') — shows provenance in the thread. */
  channel: string;
  /** Unread-badge title. */
  title?: string;
  /** Badge text to use when the turn ran but produced no TEXT block. Without it such a turn is
   *  reported as 'no-output' and raises no badge — but a turn whose only block is `{type:'error'}`
   *  is precisely when the user most needs telling. Callers that can degrade some other way (jobs
   *  fall back to a raw report) leave this unset and handle 'no-output' themselves. */
  unreadFallback?: string;
  /** One event = one id. A wake that was accepted under it before, also by the process before this one, is not run again. */
  id?: string;
  /** What it can be looked up by (accepted-runs.ts). */
  about?: Record<string, string>;
  /** How long it may wait for a busy session. Default: the runner's. */
  waitMs?: number;
}): Promise<WakeOutcome> {
  if (!runTurn) { console.warn(`${PREFIX} no turn runner; cannot wake ${i.sessionId}`); return 'not-ready'; }
  if (!getSession(i.sessionId)) { console.warn(`${PREFIX} session ${i.sessionId} gone; skipping wake`); return 'no-session'; }

  if (i.id && getRun(i.id)) { console.log(`${PREFIX} ${i.id} was accepted before; not again`); return 'woke'; }

  const { uid, userEmail, prompt, title, unreadFallback, waitMs } = i;
  const handle = acceptRun<WakePayload>({ id: i.id, kind: 'wake', sessionId: i.sessionId, about: { channel: i.channel, ...i.about }, payload: { uid, userEmail, prompt, title, unreadFallback, waitMs } });
  appendMessage(i.sessionId, { id: crypto.randomUUID(), role: 'user', blocks: [{ type: 'text', text: prompt }], channel: i.channel });
  broadcastSessionChanged(i.sessionId);
  return finish(handle, prompt);
}

async function finish(handle: RunHandle<WakePayload>, prompt: string): Promise<WakeOutcome> {
  const { sessionId, payload: { uid, userEmail, waitMs } } = handle.run;
  let blocks: ConvBlock[];
  try { blocks = await runTurn!({ prompt, sessionId, uid, userEmail, waitMs, onStart: () => handle.started() }); }
  catch (e) { handle.failed((e as Error)?.message ?? String(e)); throw e; }
  if (!blocks.length) {
    handle.failed(handle.run.status === 'accepted' ? 'the conversation stayed busy' : 'the turn gave no answer');
    return 'no-output';
  }
  appendMessage(sessionId, { id: crypto.randomUUID(), role: 'assistant', blocks });
  broadcastSessionChanged(sessionId);
  handle.answered({ answer: blocks.filter((b) => b.type === 'text' || b.type === 'error') });
  return settles(tell(handle, blocks));
}

/** The turn is over and stored: raise the badge and say it in the Slack thread. */
async function tell(handle: RunHandle<WakePayload>, blocks: ConvBlock[]): Promise<WakeOutcome> {
  const { sessionId, payload: { uid, title, unreadFallback } } = handle.run;
  const text = blocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n\n').trim();
  // An answer that ends in an error is told like any other, but the run did not do what it was asked.
  const error = blocks.find((b): b is { type: 'error'; text: string } => b.type === 'error')?.text;
  const over = () => (error ? handle.failed(error) : handle.done());
  if (!text && !unreadFallback) { over(); return 'no-output'; }
  addUnread(uid, sessionId, text.slice(0, 120) || unreadFallback!, 'proactive', title);
  const slack = findSlackSessionBySessionId(sessionId);
  // Nothing to say out loud when there is no text — but the badge above still went up.
  if (slack && text) await pipeAgentReply({ ...slack, finalTransform: outboundMentions, boxes: true, live: false }, slackEvents(blocks))
    .catch((e) => console.error(`${PREFIX} slack deliver failed:`, (e as Error)?.message));
  over();
  return text ? 'woke' : 'no-output';
}
