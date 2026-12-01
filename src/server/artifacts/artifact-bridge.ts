// The page half of the artifact data bridge. Injected into every served artifact so a page can call
//   await shraga.load()                 → { key: value, ... }
//   await shraga.get(key) / shraga.save(key, value) / shraga.remove(key)
//   await shraga.notify("message")      → wakes the agent in this conversation
// The iframe is sandboxed (opaque origin, no storage, no credentials), so every call is a
// postMessage to the host app (ArtifactPanel), which performs it as the signed-in user against
// /api/artifacts/:sid/:id/data. The host decides which session/artifact — the page can't pick.
// Opened outside Shraga (a bare URL tab) there is no host: calls reject with a clear error.

export const BRIDGE_MSG = 'shraga-artifact-data';
export const BRIDGE_REPLY = 'shraga-artifact-data-reply';

const BRIDGE_JS = `(function(){
if (window.shraga) return;
// Opened as a bare link (top-level tab, a person, not a headless exporter): open it inside Shraga,
// where it can save. ?raw=1 keeps the bare page.
if (window.parent === window && !navigator.webdriver && !/[?&]raw=1/.test(location.search)) {
  var m = location.pathname.match(/\\/api\\/artifacts\\/([^/]+)\\/([^/?#]+)$/);
  if (m) { location.replace('/?session=' + encodeURIComponent(m[1]) + '&artifact=' + encodeURIComponent(m[2])); return; }
}
var seq = 0, pending = {};
window.addEventListener('message', function (ev) {
  var d = ev.data; if (!d || d.type !== '${BRIDGE_REPLY}' || !pending[d.id]) return;
  var p = pending[d.id]; delete pending[d.id];
  d.ok ? p.resolve(d.result) : p.reject(new Error(d.error || 'failed'));
});
function call(op, args) {
  return new Promise(function (resolve, reject) {
    if (window.parent === window) return reject(new Error('shraga data is only available when the page is open inside Shraga'));
    var id = ++seq; pending[id] = { resolve: resolve, reject: reject };
    setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error('shraga: no answer from host (timeout)')); } }, 15000);
    window.parent.postMessage(Object.assign({ type: '${BRIDGE_MSG}', id: id, op: op }, args || {}), '*');
  });
}
window.shraga = {
  available: window.parent !== window,
  load: function () { return call('list').then(function (r) { var o = {}; (r.entries || []).forEach(function (e) { o[e.key] = e.value; }); return o; }); },
  entries: function () { return call('list').then(function (r) { return r.entries || []; }); },
  get: function (key) { return call('get', { key: key }).then(function (e) { return e ? e.value : undefined; }); },
  save: function (key, value) { return call('set', { key: key, value: value }); },
  remove: function (key) { return call('delete', { key: key }); },
  notify: function (message) { return call('notify', { message: message }); }
};
})();`;

const TAG = `<script data-shraga-bridge>${BRIDGE_JS}</script>`;

/** Insert the bridge before the page's own scripts run: right after <head>, else <html>, else the
 *  doctype — never before a doctype (that would drop the page into quirks mode). */
export function injectBridge(html: string): string {
  if (html.includes('data-shraga-bridge')) return html;
  const m = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + TAG + html.slice(m.index + m[0].length);
  return TAG + html;
}
