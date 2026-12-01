import { useEffect, type RefObject } from 'react';

// Host half of the artifact data bridge (page half: server/artifacts/artifact-bridge.ts).
// The sandboxed artifact posts { type, id, op, key?, value?, message? }; we run it against
// /api/artifacts/:sid/:id/data as the signed-in user and post the reply back. Session + artifact
// come from the panel, never from the page, and only the iframe we rendered is answered.
const MSG = 'shraga-artifact-data';
const REPLY = 'shraga-artifact-data-reply';

export function useArtifactBridge(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  sessionId: string,
  artifactId: string | undefined,
  getToken: () => Promise<string | null>,
) {
  useEffect(() => {
    if (!artifactId) return;
    const base = `/api/artifacts/${sessionId}/${artifactId}`;

    const onMessage = async (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      const d = ev.data;
      if (!win || ev.source !== win || !d || d.type !== MSG) return;
      const reply = (r: { ok: boolean; result?: unknown; error?: string }) => win.postMessage({ type: REPLY, id: d.id, ...r }, '*');
      try {
        const token = await getToken();
        const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
        const key = d.key != null ? `/${encodeURIComponent(String(d.key))}` : '';
        let res: Response;
        switch (d.op) {
          case 'list': res = await fetch(`${base}/data`, { headers }); break;
          case 'get': res = await fetch(`${base}/data${key}`, { headers }); if (res.status === 404) return reply({ ok: true, result: null }); break;
          case 'set': res = await fetch(`${base}/data${key}`, { method: 'PUT', headers, body: JSON.stringify({ value: d.value }) }); break;
          case 'delete': res = await fetch(`${base}/data${key}`, { method: 'DELETE', headers }); break;
          case 'notify': res = await fetch(`${base}/notify`, { method: 'POST', headers, body: JSON.stringify({ message: d.message }) }); break;
          default: return reply({ ok: false, error: `unknown op ${d.op}` });
        }
        const body = await res.json().catch(() => ({}));
        reply(res.ok ? { ok: true, result: body } : { ok: false, error: body?.error || `HTTP ${res.status}` });
      } catch (err) {
        console.error('[artifact-bridge] call failed:', err);
        reply({ ok: false, error: (err as Error).message });
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [iframeRef, sessionId, artifactId, getToken]);
}
