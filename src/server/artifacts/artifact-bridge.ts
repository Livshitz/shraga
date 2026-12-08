// The page-side `shraga` object, injected into every served artifact. A page is standalone: it talks
// to /api/artifacts/:sid/:id/page directly with the pass the server embedded when it served the page
// (see artifact-access.ts). Works the same as a bare link and inside Shraga's side panel.
//
//   shraga.available / shraga.viewer {kind:'user'|'anon', who} / shraga.access {mode, publicRead}
//   await shraga.load()              → { key: value }  shared values (signed-in; or public pages with publicRead:'all')
//   await shraga.entries()           → [{ key, value, updatedBy, updatedAt }]
//   await shraga.save(key, value) / shraga.remove(key)        shared values (signed-in users)
//   writes take an optional last arg { toast: false } to skip the save toast (e.g. silent click tracking)
//   await shraga.submit(value)       → this viewer's response (one per person; resubmitting replaces it)
//   await shraga.mine()              → this viewer's response value, or undefined
//   await shraga.responses()         → all responses (signed-in; or publicRead:'all'), else only own
//   await shraga.notify("message")   → wakes the agent in this conversation (signed-in users)
import type { Access, Viewer } from './artifact-access.ts';

export type BridgeConfig = { api: string; pass: string | null; viewer: Pick<Viewer, 'kind' | 'who'> | null; access: Access; signInUrl: string };

const BRIDGE_JS = `(function(){
if (window.shraga) return;
var C = window.__SHRAGA__ || {}; try { delete window.__SHRAGA__; } catch (e) {}
// The sign-in bar appears only when the page actually tries to use its data (checks shraga.available or
// calls a method) without a sign-in, so pages that never use shraga (dashboards) are untouched.
var signinShown = false;
function needSignin() {
  if (signinShown || C.pass || !C.access || C.access.mode === 'public') return;
  signinShown = true;
  var show = function () {
    var b = document.createElement('div');
    b.setAttribute('data-shraga-signin', '');
    b.style.cssText = 'position:sticky;top:0;z-index:2147483647;padding:10px 14px;background:#1f2937;color:#fff;font:14px system-ui,sans-serif';
    b.innerHTML = 'This page is for Shraga users. <a target="_top" style="color:#93c5fd" href="' + C.signInUrl + '">Sign in to respond</a>';
    document.body.insertBefore(b, document.body.firstChild);
  };
  document.body ? show() : document.addEventListener('DOMContentLoaded', show);
}
function call(method, path, body, okMsg, opts) {
  if (!C.pass) { needSignin(); return Promise.reject(new Error('sign in to Shraga to use this page')); }
  var o = { method: method, headers: { 'x-page-pass': C.pass } };
  if (body !== undefined) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
  var p = fetch(C.api + path, o).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; });
  });
  if (method !== 'GET' && !(opts && opts.toast === false)) p.then(function () { toast(okMsg || 'Saved ✓', false); }, function (e) { toast('Not saved: ' + e.message, true); });
  return p;
}
// A small built-in save indicator, so every page shows that changes were kept.
var tEl, tTimer;
function toast(msg, bad) {
  if (!document.body) return;
  if (!tEl) { tEl = document.createElement('div'); tEl.setAttribute('data-shraga-toast', ''); document.body.appendChild(tEl); }
  tEl.textContent = msg;
  tEl.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:6px 12px;border-radius:999px;font:13px system-ui,sans-serif;color:#fff;background:' + (bad ? '#b91c1c' : '#15803d') + ';opacity:1;transition:opacity .4s';
  clearTimeout(tTimer); tTimer = setTimeout(function () { tEl.style.opacity = '0'; }, bad ? 5000 : 1500);
}
var enc = encodeURIComponent;
window.shraga = {
  get available() { if (!C.pass) needSignin(); return !!C.pass; },
  viewer: C.viewer || null, access: C.access || null, signInUrl: C.signInUrl,
  entries: function () { return call('GET', '').then(function (r) { return r.shared || []; }); },
  load: function () { return this.entries().then(function (es) { var o = {}; es.forEach(function (e) { o[e.key] = e.value; }); return o; }); },
  save: function (key, value, opts) { return call('PUT', '/shared/' + enc(key), { value: value }, null, opts); },
  remove: function (key, opts) { return call('DELETE', '/shared/' + enc(key), undefined, null, opts); },
  // An anonymous response is stored only; it never wakes the agent (it reads responses on its own schedule).
  submit: function (value, opts) { return call('POST', '/submit', { value: value }, C.viewer && C.viewer.kind === 'user' ? 'Saved ✓' : 'Saved ✓ — Shraga will read it on its next check', opts); },
  mine: function () { return call('GET', '').then(function (r) { return r.mine ? r.mine.value : undefined; }); },
  responses: function () { return call('GET', '').then(function (r) { return r.responses || []; }); },
  notify: function (message) { return call('POST', '/notify', { message: message }); }
};
})();`;

function tag(cfg: BridgeConfig): string {
  // JSON in a <script>: escape '<' so a value can never close the tag.
  const json = JSON.stringify(cfg).replace(/</g, '\\u003c');
  return `<script data-shraga-bridge>window.__SHRAGA__=${json};${BRIDGE_JS}</script>`;
}

/** Insert the bridge before the page's own scripts run: right after <head>, else <html>, else the
 *  doctype — never before a doctype (that would drop the page into quirks mode). */
export function injectBridge(html: string, cfg: BridgeConfig): string {
  if (html.includes('data-shraga-bridge')) return html;
  const t = tag(cfg);
  const m = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + t + html.slice(m.index + m[0].length);
  return t + html;
}
