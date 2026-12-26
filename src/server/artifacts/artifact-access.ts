// Who is using an artifact page, and what they may do with its data.
//
// A page is served sandboxed (opaque origin: it can't read the Shraga app's login on this domain), so
// it can't carry cookies or call authenticated APIs itself. Instead, when the page is SERVED the server
// works out the viewer and embeds a short-lived pass scoped to that one page + viewer; the page sends it
// with every data call.
//   • Signed-in viewer: the Shraga app sets an httpOnly `shraga_page` cookie after login (POST
//     /api/auth/page-cookie); a top-level or framed page request carries it.
//   • Anonymous viewer (public pages only): a random `shraga_anon` cookie gives a stable visitor id, so a
//     visitor finds their own response again after a reload.
// Per-page settings live in the page's `<!-- artifact: {...} -->` line: access, publicRead, publicWrite.
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { signClaims, userTokenRevoked, verifyClaims } from '../auth.ts';
import { parseMeta } from './artifacts.handler.ts';

export const PAGE_COOKIE = 'shraga_page';
const ANON_COOKIE = 'shraga_anon';
const PASS = 'artifact-pass';
const SIGNIN = 'artifact-signin';
const PASS_TTL = 12 * 3600;
export const PAGE_COOKIE_TTL = 7 * 24 * 3600;

export type Access = { mode: 'signed-in' | 'public'; publicRead: 'own' | 'all'; publicWrite?: boolean; /** See Artifact.confined. */ confined?: true };
export type Viewer = { kind: 'user'; uid: string; email: string; who: string } | { kind: 'anon'; who: string };
export type PassClaims = { sid: string; aid: string; kind: 'user' | 'anon'; who: string; uid?: string };

/** `confined` comes from the index and wins over everything the page says about itself. */
export function accessOf(html: string, confined = false): Access {
  if (confined) return { mode: 'signed-in', publicRead: 'own', confined: true };
  const m = parseMeta(html) ?? {};
  const mode = m.access === 'public' ? 'public' : 'signed-in';
  return { mode, publicRead: m.publicRead === 'all' ? 'all' : 'own', ...(mode === 'public' && m.publicWrite === true ? { publicWrite: true } : {}) };
}

export function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookieAttrs(req: Request, maxAge: number): string {
  const secure = (req.get('x-forwarded-proto') || req.protocol).startsWith('https') ? '; Secure' : '';
  // SameSite=Lax: sent on a top-level visit; Path limits it to artifact routes.
  return `; Path=/api/artifacts; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** The Shraga app calls this (authenticated) after sign-in so artifact pages can recognise the user. */
export function setPageCookie(req: Request, res: Response, user: { uid: string; email: string }): void {
  const v = signClaims(SIGNIN, { uid: user.uid, email: user.email }, PAGE_COOKIE_TTL);
  res.append('Set-Cookie', `${PAGE_COOKIE}=${encodeURIComponent(v)}${cookieAttrs(req, PAGE_COOKIE_TTL)}`);
}

export function clearPageCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', `${PAGE_COOKIE}=${cookieAttrs(req, 0)}`);
}

/** Resolve the viewer of a page request; may set the anonymous-visitor cookie. null = not allowed. */
export function viewerFor(req: Request, res: Response, access: Access): Viewer | null {
  const cookies = parseCookies(req);
  const signin = verifyClaims<{ uid: string; email: string }>(SIGNIN, cookies[PAGE_COOKIE]);
  if (signin && !userTokenRevoked(signin.uid, signin.email, signin.iat)) {
    return { kind: 'user', uid: signin.uid, email: signin.email, who: signin.email || signin.uid };
  }
  if (access.mode !== 'public') return null;
  let anon = cookies[ANON_COOKIE];
  if (!anon || !/^[a-f0-9]{16}$/.test(anon)) {
    anon = randomBytes(8).toString('hex');
    res.append('Set-Cookie', `${ANON_COOKIE}=${anon}${cookieAttrs(req, 365 * 24 * 3600)}`);
  }
  return { kind: 'anon', who: `anon:${anon}` };
}

export function issuePass(sid: string, aid: string, v: Viewer): string {
  return signClaims(PASS, { sid, aid, kind: v.kind, who: v.who, ...(v.kind === 'user' ? { uid: v.uid } : {}) } satisfies PassClaims, PASS_TTL);
}

export function verifyPass(token: string | undefined, sid: string, aid: string): PassClaims | null {
  const c = verifyClaims<PassClaims>(PASS, token);
  return c && c.sid === sid && c.aid === aid ? c : null;
}

/** What a pass holder may do on a page with this access setting. */
export function rights(c: PassClaims, a: Access) {
  const user = c.kind === 'user';
  return {
    readShared: user || a.publicRead === 'all' || !!a.publicWrite,
    writeShared: user || (a.mode === 'public' && !!a.publicWrite),
    readAllResponses: user || a.publicRead === 'all',
    submit: user || a.mode === 'public',
    notify: user && !a.confined, // waking the agent costs a model turn: signed-in users only
  };
}
