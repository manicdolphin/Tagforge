/* Bridge to the Android host (or the dev server when running in a desktop browser). */
(function () {
  'use strict';
  const pending = {};
  let seq = 0;
  const isAndroid = !!window.AndroidBridge;

  function call(method, args) {
    args = args || {};
    if (isAndroid) {
      return new Promise((resolve, reject) => {
        const id = 'c' + (++seq);
        pending[id] = { resolve, reject };
        window.AndroidBridge.invoke(id, method, JSON.stringify(args));
      });
    }
    return fetch('/dev/invoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, args }) })
      .then(r => r.json()).then(j => { if (!j.ok) throw new Error(j.err); return j.r; });
  }
  function _done(id, s) {
    const p = pending[id];
    delete pending[id];
    if (!p) return;
    let j;
    try { j = JSON.parse(s); } catch (e) { p.reject(e); return; }
    if (j.ok) p.resolve(j.r); else p.reject(new Error(j.err || 'Native error'));
  }

  function b64ToBytes(b64) {
    const s = atob(b64);
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b;
  }
  function bytesToB64(b) {
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  /* Reads tag region + audio head + ID3v1 tail in one request.
   * Container: u32 BE json length, json, tag bytes, head bytes, v1 bytes */
  async function readFile(path, withArt) {
    const r = await fetch('/fs/tag?art=' + (withArt ? 1 : 0) + '&p=' + encodeURIComponent(path), { cache: 'no-store' });
    if (!r.ok) throw new Error('Read failed (' + r.status + ') ' + path);
    const buf = new Uint8Array(await r.arrayBuffer());
    const n = (buf[0] << 24 | buf[1] << 16 | buf[2] << 8 | buf[3]) >>> 0;
    const meta = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n)));
    if (meta.error) throw new Error(meta.error);
    let o = 4 + n;
    const tagB = buf.subarray(o, o + meta.tagLen); o += meta.tagLen;
    const head = buf.subarray(o, o + meta.headLen); o += meta.headLen;
    const v1b = buf.subarray(o, o + meta.v1Len);
    let tag = null, v1 = null;
    try { tag = ID3.parseV2(tagB); } catch (e) { tag = null; }
    try { v1 = ID3.parseV1(v1b); } catch (e) { v1 = null; }
    let audio = null;
    try { audio = MPEG.info(head, meta.size - meta.oldTag - (meta.v1Len ? 128 : 0)); } catch (e) { audio = null; }
    return { path, size: meta.size, mtime: meta.mtime, oldTag: meta.oldTag, artCount: meta.artCount, tag, v1, v1present: !!meta.v1Len, audio, stripped: meta.stripped };
  }

  function rawUrl(path) { return '/fs/raw?p=' + encodeURIComponent(path); }

  async function http(url, opts) {
    opts = opts || {};
    const r = await call('http', { url, headers: opts.headers || {}, binary: !!opts.binary });
    if (opts.binary) return { status: r.status, type: r.type, bytes: r.b64 ? b64ToBytes(r.b64) : new Uint8Array(0) };
    if (opts.json) { let j = null; try { j = JSON.parse(r.body); } catch (e) { /* not json */ } return { status: r.status, json: j, body: r.body }; }
    return r;
  }

  window.Native = { call, _done, readFile, rawUrl, http, b64ToBytes, bytesToB64, isAndroid };
})();
