// "Send to Shraga" from an artifact page: wake the session's agent with the reviewer's message.
// Saves themselves never wake the agent (a turn costs model usage; a page may save on every
// keystroke) — only an explicit notify does, throttled per artifact.
import { getSession } from '../sessions.ts';
import { getRun, listRuns, type RunStatus } from '../accepted-runs.ts';
import { deliverToSession, wakeReady, wakeSession } from '../wake.ts';

const PREFIX = '[artifact-notify]';
const MIN_INTERVAL_MS = 10_000;
const last = new Map<string, number>();
/** A press waits this long for a conversation that is busy (a long render): longer than any other wake, a person sent it. */
const WAIT_MS = 2 * 3600_000;

/** Every press on a page and what became of it, oldest first. `status`: accepted = received and waiting, running = being worked
 *  on, answered/done = finished, failed = not finished (`error` says why). Kept for two weeks. Not listed = nothing arrived. */
export interface Press { at: number; by: string; status: RunStatus; startedAt?: number; endedAt?: number; error?: string }
export const pressesOf = (sessionId: string, artifactId: string): Press[] =>
  listRuns((r) => r.about?.artifact === `${sessionId}/${artifactId}`)
    .map(({ acceptedAt, about, status, startedAt, endedAt, error }) => ({ at: acceptedAt, by: about!.by!, status, startedAt, endedAt, error }));

export type NotifyResult = { status: 'queued' | 'throttled' | 'no-session' | 'failed' };

export function notifyFromArtifact(i: { sessionId: string; artifactId: string; by: string; message: string }): NotifyResult {
  const meta = getSession(i.sessionId);
  if (!meta) return { status: 'no-session' };
  const k = `${i.sessionId}/${i.artifactId}`;
  const now = Date.now();
  if (now - (last.get(k) ?? 0) < MIN_INTERVAL_MS) return { status: 'throttled' };
  last.set(k, now);

  const prompt = [
    `[Artifact ${i.artifactId}] ${i.by} sent this from the page:`,
    i.message.slice(0, 4000),
    '',
    `Read the page's saved data (ranks, picks, comments…): curl -s -H "x-internal-token: $INTERNAL_API_TOKEN" "http://localhost:$PORT/api/artifacts/${i.sessionId}/${i.artifactId}/data" (external callers: shraga MCP get_artifacts_data). Act on it, then reply.`,
  ].join('\n');

  // The HTTP caller (the page) only needs "queued", and that is true once the press is on disk: from then on it is finished
  // whatever happens to this process. If it can't run a turn, the message is still delivered raw.
  const id = `press-${now.toString(36)}-${i.artifactId}`;
  void (async () => {
    try {
      if (!wakeReady()) throw new Error('wake not ready');
      const outcome = await wakeSession({ sessionId: i.sessionId, uid: meta.uid, userEmail: meta.userEmail, prompt, channel: 'artifact', title: 'Artifact feedback', unreadFallback: 'Artifact feedback received', id, waitMs: WAIT_MS, about: { artifact: k, by: i.by } });
      console.log(`${PREFIX} ${k} from ${i.by}: ${outcome}`);
    } catch (e) {
      console.error(`${PREFIX} ${k} wake failed, delivering raw:`, (e as Error).message);
      await deliverToSession({ sessionId: i.sessionId, uid: meta.uid, text: prompt, title: 'Artifact feedback' })
        .catch((err) => console.error(`${PREFIX} raw deliver failed:`, (err as Error).message));
    }
  })();
  return { status: getRun(id) ? 'queued' : 'failed' }; // written down before the first await above
}
