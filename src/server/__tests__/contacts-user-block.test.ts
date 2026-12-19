import { describe, expect, test } from 'bun:test';
import { formatUserBlock } from '../contacts.ts';

describe('formatUserBlock', () => {
  test('no contact and no caller → unknown', () => {
    expect(formatUserBlock(null)).toBe('<current_user>unknown</current_user>');
  });

  test('policy-only caller (not a contact) is identified by email + access role, not "unknown"', () => {
    const b = formatUserBlock(null, { email: 'analyst@example.com', accessRole: 'analyst' });
    expect(b).not.toContain('unknown');
    expect(b).toContain('email: analyst@example.com');
    expect(b).toContain('access role: analyst');
    expect(b).toContain('ROUTING');
  });

  test('contact keeps its own fields and gains the access role', () => {
    const b = formatUserBlock(
      { id: 'c1', name: 'Op', emails: ['op@x.com'], slackIds: [], isOperator: true } as any,
      { email: 'other@x.com', accessRole: 'operator' },
    );
    expect(b).toContain('name: Op');
    expect(b).toContain('email: op@x.com');
    expect(b).toContain('access role: operator');
  });

  test('access role wins over a stale contact operator flag', () => {
    const b = formatUserBlock(
      { id: 'c2', name: 'P', emails: ['p@gmail.com'], slackIds: [], isOperator: true } as any,
      { email: 'p@gmail.com', accessRole: 'analyst' },
    );
    expect(b).not.toContain('role: operator');
    expect(b).toContain('access role: analyst');
  });

  test('no access role → legacy contact flag still shown', () => {
    expect(formatUserBlock({ id: 'c3', name: 'O', emails: ['o@x.com'], slackIds: [], isOperator: true } as any)).toContain('role: operator');
  });
});
