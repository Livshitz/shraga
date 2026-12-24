// The one way a phone channel (WhatsApp today; SMS or calls later) turns a number into a principal: the contact an owner
// put the number on supplies the email, and the policy resolves that email as it does for Slack and mail.
import * as contacts from '../contacts.ts';
import { fromPhone, type Principal } from './principal.ts';

/** `verified` has no default on purpose: true only when the channel proves the number (WhatsApp), false when it can be
 *  spoofed (SMS, caller id). */
export function phonePrincipal(raw: string, opts: { verified: boolean; channel?: string }): Principal {
  const phone = contacts.normalizePhone(raw) ?? raw;
  return fromPhone(phone, { email: contacts.find({ phone })?.emails[0], ...opts });
}
