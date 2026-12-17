import { describe, expect, test } from 'bun:test';
import { otherMentions, tagsSomeoneElse } from '../addressee.ts';

const base = { channel: 'C1', ts: '2', threadTs: '1', rawThreadTs: '1', isThreadReply: true, isDM: false, isMention: false, textMentionsAgent: false, botUserId: 'UBOT', agentUserId: 'UAGENT' } as any;

describe('addressee gate', () => {
  test('reply tagging another person triggers the check', () => {
    expect(tagsSomeoneElse({ ...base, text: '<@UIRAD> this makes spillover → experts-v4?' })).toBe(true);
  });
  test('reply tagging the agent or nobody does not', () => {
    expect(tagsSomeoneElse({ ...base, text: 'what about BAU?' })).toBe(false);
    expect(tagsSomeoneElse({ ...base, text: '<@UAGENT> check', textMentionsAgent: true })).toBe(false);
    expect(tagsSomeoneElse({ ...base, text: '<@UIRAD> hi', isDM: true })).toBe(false);
    expect(tagsSomeoneElse({ ...base, text: '<@UIRAD> hi', isThreadReply: false })).toBe(false);
  });
  test('otherMentions drops self ids and dedupes', () => {
    expect(otherMentions('<@UIRAD|irad> <@UBOT> <@UIRAD>', ['UBOT', null])).toEqual(['UIRAD']);
  });
});
