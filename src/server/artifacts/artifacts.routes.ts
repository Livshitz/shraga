import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../auth.ts';
import { getSession, isSessionVisibleTo } from '../sessions.ts';
import { getArtifact, getArtifactHtml, listArtifacts } from './artifacts.service.ts';
import { artifactStore } from './artifact-store.ts';
import { injectBridge } from './artifact-bridge.ts';
import { notifyFromArtifact } from './artifact-notify.ts';

export const artifactsRouter = Router();

artifactsRouter.get('/api/artifacts/:sid', requireAuth, (req: Request<{ sid: string }>, res) => {
  const artifacts = listArtifacts(req.params.sid);
  res.json(artifacts);
});

// No auth — served as iframe src (session IDs are unguessable UUIDs)
artifactsRouter.get('/api/artifacts/:sid/:id', (req: Request<{ sid: string; id: string }>, res) => {
  const html = getArtifactHtml(req.params.sid, req.params.id);
  if (!html) return res.sendStatus(404);
  res.type('html').send(injectBridge(html));
});

artifactsRouter.get('/api/artifacts/:sid/:id/meta', requireAuth, (req: Request<{ sid: string; id: string }>, res) => {
  const artifact = getArtifact(req.params.sid, req.params.id);
  if (!artifact) return res.sendStatus(404);
  res.json(artifact.meta);
});

// ── Artifact data (page state the agent reads back) ─────────────────────────────
// Same visibility rule as the session's messages: whoever can see the session can read/write its
// artifacts' data. The page never calls these itself (sandboxed, no credentials) — the host app does,
// via the postMessage bridge, as the signed-in user.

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
  res.json({ entries: artifactStore().list(req.params.sid, req.params.id) });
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

/** The page's "Send to Shraga" — wakes the session's agent with a message (data is already saved). */
artifactsRouter.post('/api/artifacts/:sid/:id/notify', requireAuth, (req: DataReq, res) => {
  const g = guard(req, res);
  if (!g) return;
  const message = String(req.body?.message ?? '').trim();
  if (!message) return void res.status(400).json({ error: 'message required' });
  res.json(notifyFromArtifact({ sessionId: req.params.sid, artifactId: req.params.id, by: g.by, message }));
});

// PNG export (Puppeteer) is not part of CE. An EE overlay adds the
// `POST /api/artifacts/:sid/:id/export` route and declares the `artifactPngExport` capability flag.
