// "Send to Shraga" from an artifact page: wake the session's agent with the reviewer's message.
// Saves themselves never wake the agent (a turn costs model usage; a page may save on every
// keystroke) — only an explicit notify does, throttled per artifact.
import { getSession } from '../sessions.ts';
import { deliverToSession, wakeReady, wakeSession } from '../wake.ts';

const PREFIX = '[artifact-notify]';
const MIN_INTERVAL_MS = 10_000;
const last = new Map<string, number>();

export type NotifyResult = { status: 'queued' | 'throttled' | 'no-session' };

export function notifyFromArtifact(i: { sessionId: string; artifactId: string; by: string; message: string; minIntervalMs?: number }): NotifyResult {
  const meta = getSession(i.sessionId);
  if (!meta) return { status: 'no-session' };
  const k = `${i.sessionId}/${i.artifactId}`;
  const now = Date.now();
  if (now - (last.get(k) ?? 0) < (i.minIntervalMs ?? MIN_INTERVAL_MS)) return { status: 'throttled' };
  last.set(k, now);

  const prompt = [
    `[Artifact ${i.artifactId}] ${i.by} sent this from the page:`,
    i.message.slice(0, 4000),
    '',
    `Read the page's saved data (ranks, picks, comments…): curl -s -H "x-internal-token: $INTERNAL_API_TOKEN" "http://localhost:$PORT/api/artifacts/${i.sessionId}/${i.artifactId}/data" (external callers: shraga MCP get_artifacts_data). Act on it, then reply.`,
  ].join('\n');

  // Fire and forget: the HTTP caller (the page) only needs "queued". The wake runner itself waits
  // (bounded) for a busy session; if it can't run a turn, the message is still delivered raw.
  void (async () => {
    try {
      if (!wakeReady()) throw new Error('wake not ready');
      const outcome = await wakeSession({ sessionId: i.sessionId, uid: meta.uid, userEmail: meta.userEmail, prompt, channel: 'artifact', title: 'Artifact feedback', unreadFallback: 'Artifact feedback received' });
      console.log(`${PREFIX} ${k} from ${i.by}: ${outcome}`);
    } catch (e) {
      console.error(`${PREFIX} ${k} wake failed, delivering raw:`, (e as Error).message);
      await deliverToSession({ sessionId: i.sessionId, uid: meta.uid, text: prompt, title: 'Artifact feedback' })
        .catch((err) => console.error(`${PREFIX} raw deliver failed:`, (err as Error).message));
    }
  })();
  return { status: 'queued' };
}
