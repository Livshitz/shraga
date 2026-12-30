import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth } from '../auth.ts';
import { getSession, isSessionVisibleTo } from '../sessions.ts';
import { getArtifact, getArtifactHtml, isConfined, listArtifacts } from './artifacts.service.ts';
import { artifactStore } from './artifact-store.ts';
import { injectBridge } from './artifact-bridge.ts';
import { notifyFromArtifact, pressesOf } from './artifact-notify.ts';
import { parseMeta } from './artifacts.handler.ts';
import { accessOf, clearPageCookie, issuePass, rights, setPageCookie, verifyPass, viewerFor, type PassClaims } from './artifact-access.ts';

export const artifactsRouter = Router();

artifactsRouter.get('/api/artifacts/:sid', requireAuth, (req: Request<{ sid: string }>, res) => {
  const artifacts = listArtifacts(req.params.sid);
  res.json(artifacts);
});

// Serving a page. "signed-in" pages (the default) open ONLY for Shraga users: a viewer without the
// Shraga sign-in cookie is sent to sign in and straight back. Agent/API callers (internal token,
// API key) pass via requireAuth. "public" pages open for anyone. A pass for the viewer is embedded.
artifactsRouter.get('/api/artifacts/:sid/:id', (req: Request<{ sid: string; id: string }>, res, next) => {
  const { sid, id } = req.params;
  const html = getArtifactHtml(sid, id);
  if (!html) return res.sendStatus(404);
  const access = accessOf(html, isConfined(sid, id));
  const viewer = viewerFor(req, res, access);
  const proto = (req.get('x-forwarded-proto') || req.protocol).split(',')[0];
  const signInUrl = `${proto}://${req.get('host')}/?return=${encodeURIComponent(`/api/artifacts/${encodeURIComponent(sid)}/${encodeURIComponent(id)}`)}`;
  if (!viewer && access.mode !== 'public') {
    if (req.get('x-internal-token') || req.get('authorization')) return void requireAuth(req as any, res, () => servePage(req, res, html, access, null, signInUrl));
    res.setHeader('Cache-Control', 'no-store');
    // Inside a frame (Shraga's panel before its sign-in call landed) don't load the whole app in the frame.
    if (req.get('sec-fetch-dest') === 'iframe') return void res.status(401).type('html').send(`<p style="font:14px system-ui;padding:16px">Sign in to Shraga to see this page. <a target="_top" href="${signInUrl}">Sign in</a></p>`);
    return res.redirect(302, signInUrl);
  }
  servePage(req, res, html, access, viewer, signInUrl);
  void next;
});

/** A confined page has everything in its one file. The sandbox alone would leave it the network, and with that a way to send out
 *  what it says and who looks at it. No policy that browsers know covers WebRTC: that stays open to a page made to use it, which
 *  is one more reason why nothing about the viewer is in it. */
const CONFINED = ['sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data: blob:', 'media-src data: blob:',
  "form-action 'none'", "base-uri 'none'"].join('; ');
const escaped = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function serveConfined(req: Request, res: Response, html: string) {
  const host = req.get('host') ?? '';
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off'); // looking up a name would be a way out too
  if (req.get('sec-fetch-dest') !== 'document' || !/^[\w.-]+(:\d+)?$/.test(host)) return void res.setHeader('Content-Security-Policy', CONFINED).type('html').send(html);
  // Alone in a tab. No policy of a page covers where it goes next, only that of the page around it: so it gets one, whose frame
  // opens nothing but artifact pages of this server.
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; frame-src ${host}/api/artifacts/; base-uri 'none'`);
  res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escaped(parseMeta(html)?.title ?? 'Untitled')}</title>
<style>html, body { margin: 0; height: 100%; } iframe { display: block; width: 100%; height: 100%; border: 0; }</style></head>
<body><iframe sandbox="allow-scripts" src="${escaped(req.originalUrl)}"></iframe></body></html>`);
}

function servePage(req: Request, res: Response, html: string, access: ReturnType<typeof accessOf>, viewer: ReturnType<typeof viewerFor>, signInUrl: string) {
  if (access.confined) return serveConfined(req, res, html);
  const { sid, id } = req.params as { sid: string; id: string };
  // Opt-in only ("sandbox": true in the artifact line): a sandboxed page gets an opaque origin, which
  // breaks pages that need the real origin — Google sign-in, localStorage (the App Funnel dashboard broke
  // when this was the default, 0.1.177). The data API works either way (pass-based, CORS-open).
  if (parseMeta(html)?.sandbox === true) res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads');
  res.setHeader('Cache-Control', 'no-store'); // the page carries a per-viewer pass
  res.type('html').send(injectBridge(html, {
    api: `/api/artifacts/${encodeURIComponent(sid)}/${encodeURIComponent(id)}/page`,
    pass: viewer ? issuePass(sid, id, viewer) : null,
    viewer: viewer ? { kind: viewer.kind, who: viewer.who } : null,
    access,
    // After sign-in the app comes straight back to this page (App.tsx honours ?return=/api/artifacts/…).
    signInUrl,
  }));
}

artifactsRouter.get('/api/artifacts/:sid/:id/meta', requireAuth, (req: Request<{ sid: string; id: string }>, res) => {
  const artifact = getArtifact(req.params.sid, req.params.id);
  if (!artifact) return res.sendStatus(404);
  res.json(artifact.meta);
});

// ── Sign-in cookie for artifact pages (the Shraga app calls this after login) ─────
artifactsRouter.post('/api/artifacts-auth/page-cookie', requireAuth, (req, res) => {
  const user = (req as any).user;
  setPageCookie(req, res, { uid: user.uid, email: user.email });
  res.json({ ok: true });
});
artifactsRouter.delete('/api/artifacts-auth/page-cookie', (req, res) => { clearPageCookie(req, res); res.json({ ok: true }); });

// ── Page data API: called by the page itself with its pass (x-page-pass) ─────────
// The page is an opaque origin, so these are cross-origin calls: CORS open, no cookies, the pass is the credential.
type PageReq = Request<{ sid: string; id: string; key?: string }>;
type PageCtx = { pass: PassClaims; r: ReturnType<typeof rights> };

function cors(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-page-pass');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
  next();
}
artifactsRouter.options('/api/artifacts/:sid/:id/page*', cors, (_req, res) => { res.sendStatus(204); });

function page(req: PageReq, res: Response): PageCtx | null {
  const { sid, id } = req.params;
  const pass = verifyPass(req.get('x-page-pass'), sid, id);
  const html = pass && getArtifactHtml(sid, id);
  if (!pass || !html) { res.status(401).json({ error: 'missing or expired page pass — reload the page' }); return null; }
  return { pass, r: rights(pass, accessOf(html, isConfined(sid, id))) };
}

// Anonymous writes: a small per-visitor budget (a public page must not be a free write endpoint).
const anonWrites = new Map<string, number[]>();
function anonBudgetOk(who: string): boolean {
  const now = Date.now();
  const recent = (anonWrites.get(who) ?? []).filter(t => now - t < 60_000);
  if (recent.length >= 60) return false;
  recent.push(now); anonWrites.set(who, recent);
  if (anonWrites.size > 10_000) anonWrites.clear(); // bounded memory
  return true;
}

artifactsRouter.get('/api/artifacts/:sid/:id/page', cors, (req: PageReq, res) => {
  const c = page(req, res); if (!c) return;
  const { sid, id } = req.params;
  const s = artifactStore();
  res.json({
    viewer: { kind: c.pass.kind, who: c.pass.who },
    shared: c.r.readShared ? s.list(sid, id) : undefined,
    responses: c.r.readAllResponses ? s.responses(sid, id) : s.responses(sid, id, c.pass.who),
    mine: s.responses(sid, id, c.pass.who)[0] ?? null,
  });
});

artifactsRouter.put('/api/artifacts/:sid/:id/page/shared/:key', cors, (req: PageReq, res) => {
  const c = page(req, res); if (!c) return;
  if (!c.r.writeShared) return void res.status(403).json({ error: 'signed-in Shraga users only' });
  if (c.pass.kind === 'anon' && !anonBudgetOk(c.pass.who)) return void res.status(429).json({ error: 'too many changes, try again in a minute' });
  try { res.json(artifactStore().set(req.params.sid, req.params.id, req.params.key!, req.body?.value, c.pass.who)); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

artifactsRouter.delete('/api/artifacts/:sid/:id/page/shared/:key', cors, (req: PageReq, res) => {
  const c = page(req, res); if (!c) return;
  if (!c.r.writeShared) return void res.status(403).json({ error: 'signed-in Shraga users only' });
  if (c.pass.kind === 'anon' && !anonBudgetOk(c.pass.who)) return void res.status(429).json({ error: 'too many changes, try again in a minute' });
  res.json({ deleted: artifactStore().delete(req.params.sid, req.params.id, req.params.key, c.pass.who) });
});

artifactsRouter.post('/api/artifacts/:sid/:id/page/submit', cors, (req: PageReq, res) => {
  const c = page(req, res); if (!c) return;
  if (!c.r.submit) return void res.status(403).json({ error: 'responses are closed to you on this page' });
  if (c.pass.kind === 'anon' && !anonBudgetOk(c.pass.who)) return void res.status(429).json({ error: 'too many submissions, try again in a minute' });
  try { res.json(artifactStore().submit(req.params.sid, req.params.id, c.pass.who, c.pass.kind, req.body?.value)); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

artifactsRouter.post('/api/artifacts/:sid/:id/page/notify', cors, (req: PageReq, res) => {
  const c = page(req, res); if (!c) return;
  if (!c.r.notify) return void res.status(403).json({ error: c.pass.kind === 'user' ? 'this page cannot wake Shraga' : 'signed-in Shraga users only' });
  const message = String(req.body?.message ?? '').trim();
  if (!message) return void res.status(400).json({ error: 'message required' });
  res.json(notifyFromArtifact({ sessionId: req.params.sid, artifactId: req.params.id, by: c.pass.who, message }));
});

// ── Agent / API access (session auth): everything, incl. all responses ─────────
type DataReq = Request<{ sid: string; id: string; key?: string }>;

function guard(req: DataReq, res: Response): { by: string } | null {
  const user = (req as any).user;
  const meta = getSession(req.params.sid);
  if (!meta || !isSessionVisibleTo(meta, user.uid, user.isOwner, user.email)) { res.status(404).json({ error: 'not found' }); return null; }
  if (!getArtifact(req.params.sid, req.params.id)) { res.status(404).json({ error: 'artifact not found' }); return null; }
  return { by: user.email || user.uid };
}

artifactsRouter.get('/api/artifacts/:sid/:id/data', requireAuth, (req: DataReq, res) => {
  if (!guard(req, res)) return;
  const s = artifactStore();
  res.json({ entries: s.list(req.params.sid, req.params.id), responses: s.responses(req.params.sid, req.params.id), sends: pressesOf(req.params.sid, req.params.id) });
});

artifactsRouter.get('/api/artifacts/:sid/:id/data/:key', requireAuth, (req: DataReq, res) => {
  if (!guard(req, res)) return;
  const e = artifactStore().get(req.params.sid, req.params.id, req.params.key!);
  if (!e) return void res.status(404).json({ error: 'no such key' });
  res.json(e);
});

artifactsRouter.put('/api/artifacts/:sid/:id/data/:key', requireAuth, (req: DataReq, res) => {
  const g = guard(req, res);
  if (!g) return;
  try {
    res.json(artifactStore().set(req.params.sid, req.params.id, req.params.key!, req.body?.value, g.by));
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

artifactsRouter.delete('/api/artifacts/:sid/:id/data/:key?', requireAuth, (req: DataReq, res) => {
  const g = guard(req, res);
  if (!g) return;
  res.json({ deleted: artifactStore().delete(req.params.sid, req.params.id, req.params.key, g.by) });
});

// PNG export (Puppeteer) is not part of CE. An EE overlay adds the
// `POST /api/artifacts/:sid/:id/export` route and declares the `artifactPngExport` capability flag.
