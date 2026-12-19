/* MPEG audio info: duration, bitrate, VBR detection from the first frames after the tag */
(function (G) {
  'use strict';
  const BR = {
    '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  };
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  const MODES = ['Stereo', 'Joint stereo', 'Dual channel', 'Mono'];

  function header(b, i) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
    const verBits = (b[i + 1] >> 3) & 3, layerBits = (b[i + 1] >> 1) & 3;
    const brIdx = b[i + 2] >> 4, srIdx = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
    if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
    const v1 = verBits === 3;
    const layer = 4 - layerBits;
    const key = v1 ? '1-' + layer : '2-' + (layer === 1 ? 1 : 2);
    const kbps = BR[key][brIdx];
    const sr = SR[verBits][srIdx];
    const mode = b[i + 3] >> 6;
    const spf = layer === 1 ? 384 : layer === 2 ? 1152 : v1 ? 1152 : 576;
    const len = layer === 1 ? ((12 * kbps * 1000 / sr) | 0) * 4 + pad * 4 : ((spf / 8 * kbps * 1000 / sr) | 0) + pad;
    return { v1, verBits, layer, kbps, sr, mode, spf, len };
  }

  // head: bytes immediately after ID3v2 tag. audioLen: bytes of audio (file size - tag - v1)
  function info(head, audioLen) {
    if (!head || head.length < 4) return null;
    let i = 0, h = null;
    for (; i + 4 < head.length; i++) {
      h = header(head, i);
      if (!h) continue;
      const n = i + h.len;
      if (n + 2 > head.length) break;
      if (header(head, n)) break;
      h = null;
    }
    if (!h) return null;
    const res = { sampleRate: h.sr, channels: MODES[h.mode], layer: h.layer, vbr: false, kbps: h.kbps, duration: 0, encoder: '' };
    const sideInfo = h.v1 ? (h.mode === 3 ? 17 : 32) : (h.mode === 3 ? 9 : 17);
    const x = i + 4 + sideInfo;
    const tagStr = String.fromCharCode(head[x], head[x + 1], head[x + 2], head[x + 3]);
    let frames = 0, bytes = 0;
    if (tagStr === 'Xing' || tagStr === 'Info') {
      const fl = (head[x + 4] << 24 | head[x + 5] << 16 | head[x + 6] << 8 | head[x + 7]) >>> 0;
      let p = x + 8;
      if (fl & 1) { frames = (head[p] << 24 | head[p + 1] << 16 | head[p + 2] << 8 | head[p + 3]) >>> 0; p += 4; }
      if (fl & 2) { bytes = (head[p] << 24 | head[p + 1] << 16 | head[p + 2] << 8 | head[p + 3]) >>> 0; p += 4; }
      if (fl & 4) p += 100;
      if (fl & 8) p += 4;
      let enc = '';
      for (let k = 0; k < 9 && p + k < head.length; k++) { const c = head[p + k]; if (c < 32 || c > 126) break; enc += String.fromCharCode(c); }
      if (/^(LAME|Lavf|Lavc|GOGO|L3\.99)/.test(enc)) res.encoder = enc.trim();
      res.vbr = tagStr === 'Xing';
    } else {
      const v = i + 4 + 32;
      if (String.fromCharCode(head[v], head[v + 1], head[v + 2], head[v + 3]) === 'VBRI') {
        bytes = (head[v + 10] << 24 | head[v + 11] << 16 | head[v + 12] << 8 | head[v + 13]) >>> 0;
        frames = (head[v + 14] << 24 | head[v + 15] << 16 | head[v + 16] << 8 | head[v + 17]) >>> 0;
        res.vbr = true;
      }
    }
    const audio = Math.max(0, (audioLen || 0) - i);
    if (frames) {
      res.duration = frames * h.spf / h.sr;
      const by = bytes || audio;
      if (res.duration > 0 && by) res.kbps = Math.round(by * 8 / res.duration / 1000);
    } else if (h.kbps) {
      res.duration = audio * 8 / (h.kbps * 1000);
    }
    return res;
  }

  const API = { info };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else G.MPEG = API;
})(typeof window !== 'undefined' ? window : globalThis);
