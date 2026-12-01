// The page-side `shraga` object, injected into every served artifact. A page is standalone: it talks
// to /api/artifacts/:sid/:id/page directly with the pass the server embedded when it served the page
// (see artifact-access.ts). Works the same as a bare link and inside Shraga's side panel.
//
//   shraga.available / shraga.viewer {kind:'user'|'anon', who} / shraga.access {mode, publicRead}
//   await shraga.load()              → { key: value }  shared values (signed-in; or public pages with publicRead:'all')
//   await shraga.entries()           → [{ key, value, updatedBy, updatedAt }]
//   await shraga.save(key, value) / shraga.remove(key)        shared values (signed-in users)
//   await shraga.submit(value)       → this viewer's response (one per person; resubmitting replaces it)
//   await shraga.mine()              → this viewer's response value, or undefined
//   await shraga.responses()         → all responses (signed-in; or publicRead:'all'), else only own
//   await shraga.notify("message")   → wakes the agent in this conversation (signed-in users)
import type { Access, Viewer } from './artifact-access.ts';

export type BridgeConfig = { api: string; pass: string | null; viewer: Pick<Viewer, 'kind' | 'who'> | null; access: Access; signInUrl: string };

const BRIDGE_JS = `(function(){
if (window.shraga) return;
var C = window.__SHRAGA__ || {}; try { delete window.__SHRAGA__; } catch (e) {}
function call(method, path, body) {
  if (!C.pass) return Promise.reject(new Error('sign in to Shraga to use this page'));
  var o = { method: method, headers: { 'x-page-pass': C.pass } };
  if (body !== undefined) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
  return fetch(C.api + path, o).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; });
  });
}
var enc = encodeURIComponent;
window.shraga = {
  available: !!C.pass, viewer: C.viewer || null, access: C.access || null, signInUrl: C.signInUrl,
  entries: function () { return call('GET', '').then(function (r) { return r.shared || []; }); },
  load: function () { return this.entries().then(function (es) { var o = {}; es.forEach(function (e) { o[e.key] = e.value; }); return o; }); },
  save: function (key, value) { return call('PUT', '/shared/' + enc(key), { value: value }); },
  remove: function (key) { return call('DELETE', '/shared/' + enc(key)); },
  submit: function (value) { return call('POST', '/submit', { value: value }); },
  mine: function () { return call('GET', '').then(function (r) { return r.mine ? r.mine.value : undefined; }); },
  responses: function () { return call('GET', '').then(function (r) { return r.responses || []; }); },
  notify: function (message) { return call('POST', '/notify', { message: message }); }
};
if (!C.pass && C.access && C.access.mode !== 'public') {
  document.addEventListener('DOMContentLoaded', function () {
    var b = document.createElement('div');
    b.setAttribute('data-shraga-signin', '');
    b.style.cssText = 'position:sticky;top:0;z-index:2147483647;padding:10px 14px;background:#1f2937;color:#fff;font:14px system-ui,sans-serif';
    b.innerHTML = 'Sign in to Shraga to respond on this page. <a target="_blank" rel="noopener" style="color:#93c5fd" href="' + C.signInUrl + '">Sign in</a>, then reload this page.';
    document.body.insertBefore(b, document.body.firstChild);
  });
}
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
