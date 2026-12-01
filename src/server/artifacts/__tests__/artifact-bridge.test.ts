import { describe, expect, test } from 'bun:test';
import { injectBridge } from '../artifact-bridge.ts';

describe('bare artifact link', () => {
  test('a top-level visit redirects into Shraga with ?session&artifact; iframe / headless / ?raw=1 do not', () => {
    const js = /<script data-shraga-bridge>([\s\S]*?)<\/script>/.exec(injectBridge('<head></head>'))![1];
    const run = (o: { top: boolean; webdriver?: boolean; search?: string }) => {
      let replaced = null as string | null;
      const win: any = { location: { pathname: '/api/artifacts/api-s1/art_x', search: o.search ?? '', replace: (u: string) => { replaced = u; } }, addEventListener() {} };
      win.parent = o.top ? win : {};
      new Function('window', 'location', 'navigator', js)(win, win.location, { webdriver: !!o.webdriver });
      return { replaced, hasApi: !!win.shraga };
    };
    expect(run({ top: true }).replaced).toBe('/?session=api-s1&artifact=art_x');
    expect(run({ top: false })).toEqual({ replaced: null, hasApi: true });
    expect(run({ top: true, webdriver: true }).replaced).toBeNull();
    expect(run({ top: true, search: '?raw=1' }).replaced).toBeNull();
  });
});
