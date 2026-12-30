// slackFeature — the ServerFeature that mounts Slack in this app. It wires the mcp-slack-use package
// `ingress` (protocol) to the agent-glue (bot.ts) and subscribes the data-sync deploy notifier
// (event bus → owner DMs). Slack ships in this app, so index.ts registers this directly.
import type { ServerFeature, FeatureContext } from '../features.ts';
import { pipeAgentReply, registerSlackIngress, type AgentEvent, type IngressMessage } from 'mcp-slack-use/src/ingress.ts';
import { subscribeEvents } from '../events/bus.ts';
import { postMessage, removeReaction } from './api.ts';
import { outboundMentions } from './mention-rewrite.ts';
import { runAgentTurn, shouldRespond, onReplied, retrySlackSession, setBroadcast } from './bot.ts';
import { handleSlackInteraction } from './questions.ts';
import { registerSlackOAuthRoutes } from './oauth.ts';
import { isSessionLocked, type SessionMeta } from '../sessions.ts';
import { acceptRun, onRunRecovery, type RunHandle } from '../accepted-runs.ts';
import { sessionIdForThread } from './sessions.ts';
import { notWhileStopping } from '../turn-cutoff.ts';

interface DeployNotice { kind: 'deploy'; owners: { name?: string; slackId: string }[]; text: string }

// mountFeatures can run twice in the passive→active promotion path; guard the once-only wiring.
// Slack is told "received" at once and never sends a message again. Until its turn runs (a thread's messages wait for each
// other, and reading the thread takes seconds) it exists only here, so it is written down until the session has taken over.
const waiting = new Map<string, RunHandle<IngressMessage>>();
const keyOf = (msg: IngressMessage) => `slack-${msg.channel}-${msg.ts}`;

function accepted(msg: IngressMessage): void {
  const id = keyOf(msg);
  try { waiting.set(id, acceptRun({ id, kind: 'slack', sessionId: `${msg.channel}:${msg.threadTs}`, payload: msg })); }
  catch (e) { console.error('[slack] could not write the message down:', (e as Error).message); }
}

async function* turnOf(msg: IngressMessage): AsyncGenerator<AgentEvent> {
  const id = keyOf(msg), takenOver = () => { waiting.get(id)?.done(); waiting.delete(id); };
  await notWhileStopping();
  yield* runAgentTurn(msg, takenOver);
  takenOver(); // answered without a turn (refused, busy, nothing in it)
}

let oauthMounted = false;
let ingressMounted = false;
let busSubscribed = false;

export const slackFeature: ServerFeature = {
  name: 'slack',

  register(ctx: FeatureContext): void {
    setBroadcast(ctx.broadcast);

    if (!oauthMounted) { oauthMounted = true; registerSlackOAuthRoutes(ctx.app); }

    // Owner notices arrive on the event bus (see notify-owners.ts — no subsystem couples to Slack);
    // DM owners. Keyed on the notice KIND, not the source: self-upgrade emitted its outcome under
    // its own source and a source-gated subscriber silently dropped every one of them.
    if (!ctx.passive && !busSubscribed) {
      busSubscribed = true;
      subscribeEvents((evt) => {
        const payload = evt.payload as DeployNotice;
        if (payload?.kind !== 'deploy' || !payload.owners?.length) return;
        for (const owner of payload.owners) {
          postMessage(owner.slackId, payload.text)
            .then(() => console.log(`[slack] Notified ${owner.name ?? owner.slackId} via Slack DM`))
            .catch((err) => console.warn(`[slack] Deploy DM to ${owner.name ?? owner.slackId} failed:`, (err as Error).message));
        }
      });
    }

    if (ctx.passive || !process.env.SLACK_SIGNING_SECRET || ingressMounted) return;
    ingressMounted = true;
    onRunRecovery<IngressMessage>('slack', {
      async resume(handle) {
        const msg = { ...handle.run.payload, sessionId: undefined };
        // The turn before it in the thread is being finished first.
        for (let sid; (sid = sessionIdForThread(msg.channel, msg.threadTs)) && isSessionLocked(sid);) await new Promise((r) => setTimeout(r, 2_000));
        waiting.set(keyOf(msg), handle);
        const ts = await pipeAgentReply({ channel: msg.channel, threadTs: msg.threadTs, recipientUserId: msg.user, useUserToken: msg.useUserToken, finalTransform: outboundMentions, boxes: true }, turnOf(msg));
        onReplied(msg, ts);
        await removeReaction(msg.channel, msg.ts, 'hourglass_flowing_sand', msg.useUserToken).catch(() => {});
      },
    });
    registerSlackIngress(ctx.app as any, {
      shouldRespond,
      onMessage: turnOf,
      onAccepted: accepted,
      onReplied,
      // ingress expects a void-returning handler; handleSlackInteraction's boolean is
      // unobserved here, so await it and discard — same execution, no behavior change.
      onInteraction: async (p: any) => { await handleSlackInteraction(p); },
      finalTransform: outboundMentions,
      boxes: true,
    });
  },

  resumeSession(session: unknown, prompt: string): Promise<void> {
    return retrySlackSession(session as SessionMeta, prompt);
  },
};
