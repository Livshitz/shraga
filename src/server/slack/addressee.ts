// Addressee check: a reply in a thread the agent follows that @tags someone else (but not the agent)
// is usually meant for that person. A cheap model reads the recent thread and decides whether the
// agent should still step in (#562). Fails closed: on error/timeout the agent stays silent.
import { runTextQuery } from '../sdk-utils.ts';
import { getThreadMessages, getUserName } from './api.ts';
import type { IngressMessage } from 'mcp-slack-use/src/ingress.ts';

const OTHER_MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

/** User ids @tagged in the text, minus the agent's own identities. */
export function otherMentions(text: string, selfIds: (string | null)[]): string[] {
  const self = new Set(selfIds.filter(Boolean));
  return [...new Set([...text.matchAll(OTHER_MENTION)].map((m) => m[1]))].filter((id) => !self.has(id));
}

/** True when the message tags someone else but not the agent, so the addressee check applies. */
export function tagsSomeoneElse(msg: IngressMessage): boolean {
  if (msg.isDM || msg.isMention || msg.textMentionsAgent || !msg.isThreadReply) return false;
  return otherMentions(msg.text, [msg.botUserId, msg.agentUserId]).length > 0;
}

export class AddresseeCheckOptions {
  model = 'haiku';
  /** How people call the agent in chat. Default: the bot's Slack display name. */
  name = '';
  timeoutMs = 20_000;
  contextMessages = 6;
}

export class AddresseeCheck {
  public constructor(public options?: Partial<AddresseeCheckOptions>) {
    this.options = { ...new AddresseeCheckOptions(), ...options };
  }

  /** Should the agent answer a thread reply that tags someone else? */
  async shouldStepIn(msg: IngressMessage): Promise<boolean> {
    const o = this.options as AddresseeCheckOptions;
    const self = new Set([msg.botUserId, msg.agentUserId].filter(Boolean));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), o.timeoutMs);
    try {
      const thread = msg.rawThreadTs ? await getThreadMessages(msg.channel, msg.rawThreadTs).catch((err) => {
        console.warn('[slack-addressee] thread read failed:', (err as Error).message);
        return [];
      }) : [];
      const name = o.name || (msg.botUserId && await getUserName(msg.botUserId).catch(() => null)) || 'the agent';
      const lines = thread.filter((m) => m.ts !== msg.ts).slice(-o.contextMessages).map((m) => {
        const who = (m.user && self.has(m.user)) || m.bot_id ? 'AGENT' : `<@${m.user}>`;
        return `${who}: ${(m.text || '').slice(0, 600)}`;
      });
      const prompt = [
        `You are the AGENT, an AI assistant in a Slack thread. Your name is "${name}": any "${name}" in a message means you.`,
        'A new reply tags another person (written <@ID>) but does not tag you.',
        'Decide who the reply is addressed to. Answer YES if any part of it asks the AGENT to do or answer',
        `something (e.g. "${name}, please...", "can you revert it" right after the agent's message), even if`,
        'it also tags or mentions someone else. Answer NO if it is only for the tagged person: a question, FYI',
        'or request to them, even one about the agent\'s work or that names the agent in passing.',
        '', 'Recent thread:', ...lines, '', `New reply from <@${msg.user}>: ${msg.text.slice(0, 1500)}`,
        '', 'Reply with exactly YES or NO.',
      ].join('\n');
      const out = await runTextQuery({ prompt, model: o.model, abortController: ac });
      const yes = /^\W*YES\b/i.test(out);
      console.log(`[slack-addressee] ${msg.channel}:${msg.ts} tags someone else → ${yes ? 'step in' : 'stay silent'} (${out.trim().slice(0, 20)})`);
      return yes;
    } catch (err) {
      console.warn('[slack-addressee] check failed, staying silent:', (err as Error).message);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

export const addresseeCheck = new AddresseeCheck();
