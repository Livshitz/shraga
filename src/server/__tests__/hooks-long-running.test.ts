import { describe, test, expect } from 'bun:test';
import { isLongRunningScript } from '../hooks.ts';

describe('isLongRunningScript', () => {
  test.each([
    'bun data/scripts/organic-engine/mine.ts',
    'cd /opt/shraga-circles && bun run data/scripts/x.ts --flag',
    'python3 -u data/scripts/cm_qa.py a b',
    './data/scripts/run.sh',
    '/opt/shraga-circles/data/scripts/run.sh',
    'set -e\nbash data/scripts/a.sh',
    'nohup bun data/scripts/a.ts &',
  ])('executes: %s', (cmd) => expect(isLongRunningScript(cmd)).toBe(true));

  test.each([
    // the 2026-12-07 false positive
    'cd /opt/shraga-circles/data && cat workspace/x.json 2>/dev/null; echo "---"; ls data/scripts/organic-engine/ 2>/dev/null',
    'cat data/scripts/foo.ts',
    'grep -rn x data/scripts/',
    'head -50 /opt/shraga-circles/data/scripts/a.py',
    'bun data/scripts/totp.ts',
  ])('does not: %s', (cmd) => expect(isLongRunningScript(cmd)).toBe(false));
});
