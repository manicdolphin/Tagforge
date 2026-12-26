/* Pure logic: rename patterns, filename parsing, lookup mapping, matching. No DOM. */
(function (G) {
  'use strict';

  const ILLEGAL = /[\\:*?"<>|\u0000-\u001f]/g;

  function splitNum(v) {
    const m = /^\s*(\d+)?\s*(?:\/\s*(\d+))?/.exec(v || '');
    return { n: m && m[1] ? m[1] : '', t: m && m[2] ? m[2] : '' };
  }
  function baseName(p) { const s = p.split('/').pop(); return s; }
  function dirName(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
  function stripExt(n) { return n.replace(/\.[^.\/]+$/, ''); }
  function extOf(n) { const m = /\.([^.\/]+)$/.exec(n); return m ? m[1] : ''; }

  // token values for a file
  function tokenValues(fields, path) {
    const tr = splitNum(fields.track), ds = splitNum(fields.disc);
    const yr = /^(\d{4})/.exec(fields.year || '');
    const name = baseName(path || '');
    const v = Object.assign({}, fields, {
      track: tr.n, tracktotal: tr.t, disc: ds.n, disctotal: ds.t,
      year: yr ? yr[1] : (fields.year || ''), date: fields.year || '',
      filename: stripExt(name), ext: extOf(name).toLowerCase(), folder: baseName(dirName(path || '')),
      albumartist_or_artist: fields.albumartist || fields.artist || '',
      artistinitial: ((fields.albumartist || fields.artist || '').replace(/^(the|a)\s+/i, '').trim()[0] || '').toUpperCase(),
      origyear: (/^(\d{4})/.exec(fields.origyear || '') || [])[1] || fields.origyear || ''
    });
    return v;
  }

  function cleanValue(s, o) {
    s = String(s == null ? '' : s);
    s = s.replace(/\//g, o.slash != null ? o.slash : '-');
    s = s.replace(ILLEGAL, m => (m === ':' ? (o.colon != null ? o.colon : ' -') : (o.illegal != null ? o.illegal : '')));
    return s;
  }
  function cleanSegment(s, o) {
    s = s.replace(/\s+/g, ' ').trim()
      .replace(/(\s[-–]\s)(?:[-–]\s)+/g, '$1')      // "a - - b" -> "a - b"
      .replace(/^[\s\-–_.,]+/, '').replace(/[\s\-–_,]+$/, '')
      .replace(/\(\s*\)|\[\s*\]/g, '').trim()
      .replace(/[. ]+$/, '');
    if (o.maxLen && s.length > o.maxLen) s = s.slice(0, o.maxLen).trim();
    return s;
  }

  /* Pattern syntax:
   *  %field%            value (folders with /)
   *  %track:3%          zero-pad numbers to 3 (default track/disc pad from opts.trackPad)
   *  %albumartist|artist%  fallback chain
   *  { ... }            optional section: removed if any token inside is empty
   *  [ ] ( ) and other characters are kept literally
   *  %field~upper% %field~lower% %field~first%  transforms (first = first character)
   */
  function evalToken(expr, vals, o) {
    let [names, mod] = expr.split('~');
    let pad = 0;
    const pm = /:(\d+)$/.exec(names);
    if (pm) { pad = +pm[1]; names = names.slice(0, pm.index); }
    let val = '';
    for (const nm of names.split('|')) {
      const key = nm.trim().toLowerCase();
      const x = vals[key];
      if (x != null && String(x).trim() !== '') { val = String(x).trim(); if (!pad && key === 'track') pad = o.trackPad || 0; if (!pad && key === 'disc') pad = discWidth(vals, o); break; }
    }
    if (val && pad && /^\d+$/.test(val)) val = val.padStart(pad, '0');
    if (mod === 'upper' || mod === 'lower' || mod === 'title' || mod === 'words' || mod === 'sentence') val = applyCase(val, mod);
    else if (mod === 'first') val = val.replace(/^(the|a)\s+/i, '').charAt(0).toUpperCase();
    return cleanValue(val, o);
  }

  // disc padding: o.discPad = 0 | 2 | 'auto' (auto pads to 2 digits only for sets of 10+ discs;
  // the set size comes from the disc total in the tag, or o.maxDisc = highest disc number among the files being renamed)
  function discWidth(vals, o) {
    if (o.discPad === 'auto' || o.discPad == null) {
      const total = Math.max(parseInt(vals.disctotal, 10) || 0, o.maxDisc || 0, parseInt(vals.disc, 10) || 0);
      return total >= 10 ? 2 : 0;
    }
    return +o.discPad || 0;
  }

  function formatPattern(pattern, fields, path, opts) {
    const o = Object.assign({ trackPad: 2, slash: '-', illegal: '', maxLen: 120 }, opts || {});
    const vals = tokenValues(fields, path);
    const sub = (s, track) => s.replace(/%([^%]+)%/g, (m, e) => { const r = evalToken(e, vals, o); if (!r) track.empty = true; return r; });
    let out = pattern.replace(/\{([^{}]*)\}/g, (m, inner) => { const t = {}; const r = sub(inner, t); return t.empty ? '' : r; });
    out = sub(out, {});
    const segs = out.split('/').map(s => cleanSegment(o.caseMode && o.caseMode !== 'keep' && (o.caseAll || true) ? applyCase(s, o.caseMode) : s, o)).filter(Boolean);
    return segs.join('/');
  }

  // Build target path for a file. mode: 'inplace' | 'move' | 'copy'; base: base folder for move/copy
  function targetPath(pattern, fields, path, opts) {
    let rel = formatPattern(pattern, fields, path, opts);
    if (rel && opts.mode === 'inplace') rel = rel.split('/').pop();
    if (!rel) return null;
    const ext = (extOf(path) || 'mp3').toLowerCase();
    const root = opts.mode === 'inplace' || !opts.base ? dirName(path) : opts.base.replace(/\/+$/, '');
    return root + '/' + rel + '.' + ext;
  }

  /* Tags from filename: pattern like "%track% - %artist% - %title%" or "%artist%/%album%/%track% %title%" */
  const NUMERIC = new Set(['track', 'disc', 'year', 'bpm', 'tracktotal', 'disctotal']);
  function filenameRegex(pattern) {
    const names = [];
    let re = '';
    const parts = pattern.split(/(%[^%]+%)/);
    parts.forEach((p, i) => {
      if (!p) return;
      const m = /^%([^%]+)%$/.exec(p);
      if (m) {
        const n = m[1].trim().toLowerCase();
        names.push(n);
        const last = parts.slice(i + 1).join('') === '';
        re += NUMERIC.has(n) ? '(\\d+)' : last ? '(.+)' : '(.+?)';
      } else {
        re += p.split('/').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+')).join('/');
      }
    });
    return { re: new RegExp('^' + re + '$', 'i'), names };
  }
  function parseFilename(pattern, path) {
    const { re, names } = filenameRegex(pattern.replace(/\.mp3$/i, ''));
    const depth = (pattern.match(/\//g) || []).length + 1;
    const segs = stripExt(path).split('/');
    const subject = segs.slice(-depth).join('/');
    const m = re.exec(subject);
    if (!m) return null;
    const out = {};
    names.forEach((n, i) => {
      const v = (m[i + 1] || '').trim();
      if (!v || n === 'ignore' || n === 'skip' || n === 'x') return;
      if (n === 'track' || n === 'disc') out[n] = String(parseInt(v, 10));
      else out[n] = v.replace(/_/g, ' ').replace(/\s+/g, ' ');
    });
    if (out.tracktotal && out.track) { out.track = out.track + '/' + parseInt(out.tracktotal, 10); }
    delete out.tracktotal;
    return out;
  }

  // ---------- text similarity ----------
  function norm(s) {
    return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/&/g, ' and ').replace(/\b(feat|ft|featuring)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function similarity(a, b) {
    a = norm(a); b = norm(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    const bg = s => { const r = new Map(); const t = ' ' + s + ' '; for (let i = 0; i < t.length - 1; i++) { const g = t.substr(i, 2); r.set(g, (r.get(g) || 0) + 1); } return r; };
    const A = bg(a), Bm = bg(b);
    let inter = 0, na = 0, nb = 0;
    A.forEach((v, k) => { na += v; if (Bm.has(k)) inter += Math.min(v, Bm.get(k)); });
    Bm.forEach(v => (nb += v));
    return (2 * inter) / (na + nb);
  }

  /* Match files to release tracks.
   * files: [{path, fields, duration}]   tracks: [{disc, track, title, length(sec)}]
   * returns array aligned to files: {track index | -1, score}
   */
  function matchTracks(files, tracks) {
    const discs = new Set(tracks.map(t => t.disc));
    const cand = [];
    files.forEach((f, fi) => {
      const tn = parseInt(splitNum(f.fields.track).n, 10);
      const dn = parseInt(splitNum(f.fields.disc).n, 10) || 1;
      tracks.forEach((t, ti) => {
        let s = similarity(f.fields.title || f.name || '', t.title) * 1.0;
        if (!f.fields.title && f.name) s = Math.max(s, similarity(f.name, t.title) * 0.9);
        if (tn && tn === t.track && (discs.size === 1 || dn === t.disc)) s += 0.6;
        if (f.duration && t.length) { const d = Math.abs(f.duration - t.length); s += d < 3 ? 0.4 : d < 10 ? 0.15 : -0.2; }
        cand.push({ fi, ti, s });
      });
    });
    cand.sort((a, b) => b.s - a.s);
    const res = files.map(() => ({ ti: -1, score: 0 }));
    const usedT = new Set(), usedF = new Set();
    for (const c of cand) {
      if (usedT.has(c.ti) || usedF.has(c.fi) || c.s < 0.45) continue;
      usedT.add(c.ti); usedF.add(c.fi);
      res[c.fi] = { ti: c.ti, score: c.s };
    }
    // fallback: same count and nothing matched -> order
    if (files.length === tracks.length && res.every(r => r.ti < 0)) res.forEach((r, i) => { r.ti = i; r.score = 0.3; });
    return res;
  }

  // ---------- MusicBrainz ----------
  function credit(ac) { return (ac || []).map(c => (c.name || (c.artist && c.artist.name) || '') + (c.joinphrase || '')).join('').trim(); }

  function mbRelease(r) {
    const label = (r['label-info'] || [])[0] || {};
    const rg = r['release-group'] || {};
    const media = r.media || [];
    const album = {
      album: r.title || '',
      albumartist: credit(r['artist-credit']),
      year: r.date || '',
      origyear: (rg['first-release-date'] || '').slice(0, 4),
      label: (label.label && label.label.name) || '',
      catalog: label['catalog-number'] || '',
      barcode: r.barcode || '',
      country: r.country || '',
      media: media[0] ? media[0].format || '' : '',
      releasetype: (rg['primary-type'] || '').toLowerCase() + ((rg['secondary-types'] || []).length ? '; ' + rg['secondary-types'].join('; ').toLowerCase() : ''),
      mb_albumid: r.id || '',
      mb_releasegroupid: rg.id || '',
      mb_albumartistid: ((r['artist-credit'] || []).map(c => c.artist && c.artist.id).filter(Boolean)).join('; '),
      compilation: (r['artist-credit'] || []).some(c => c.artist && c.artist.id === '89ad4ac3-39f7-470e-963a-56509c546377') ? '1' : ''
    };
    const tracks = [];
    media.forEach((m, mi) => {
      const disc = m.position || mi + 1;
      (m.tracks || []).forEach(t => {
        const rec = t.recording || {};
        tracks.push({
          disc, track: t.position || +t.number || 0, tracktotal: m['track-count'] || (m.tracks || []).length,
          disctotal: media.length, title: t.title || rec.title || '',
          artist: credit(t['artist-credit'] || rec['artist-credit']) || album.albumartist,
          mb_artistid: ((t['artist-credit'] || rec['artist-credit'] || []).map(c => c.artist && c.artist.id).filter(Boolean)).join('; '),
          mb_trackid: t.id || '', mb_recordingid: rec.id || '',
          isrc: (rec.isrcs || [])[0] || '',
          length: (t.length || rec.length || 0) / 1000,
          discsubtitle: m.title || ''
        });
      });
    });
    return { album, tracks };
  }

  function mbSummary(r) {
    const label = (r['label-info'] || [])[0] || {};
    return {
      id: r.id, title: r.title, artist: credit(r['artist-credit']), date: r.date || '', country: r.country || '',
      label: (label.label && label.label.name) || '', catalog: label['catalog-number'] || '',
      format: (r.media || []).map(m => m.format || '?').join(' + '), tracks: r['track-count'] || (r.media || []).reduce((a, m) => a + (m['track-count'] || 0), 0),
      score: r.score, status: r.status || '', type: (r['release-group'] || {})['primary-type'] || ''
    };
  }

  // ---------- Discogs ----------
  const dArtist = s => String(s || '').replace(/\s*\(\d+\)$/, '').replace(/\*$/, '').trim();
  function dCredit(arr) {
    return (arr || []).map((a, i, all) => {
      const n = dArtist(a.anv || a.name);
      const j = a.join ? (a.join === ',' ? ', ' : ' ' + a.join + ' ') : (i < all.length - 1 ? ', ' : '');
      return n + j;
    }).join('').replace(/\s+/g, ' ').trim();
  }
  function parsePos(pos, idx) {
    pos = String(pos || '').trim();
    let m = /^(\d+)[-.](\d+)$/.exec(pos);
    if (m) return { disc: +m[1], track: +m[2] };
    m = /^(?:CD|DVD|Disc)\s*(\d+)[-.\s]+(\d+)$/i.exec(pos);
    if (m) return { disc: +m[1], track: +m[2] };
    m = /^(\d+)$/.exec(pos);
    if (m) return { disc: 1, track: +m[1] };
    return { disc: 1, track: idx + 1, side: pos };
  }
  function durSec(s) { const p = String(s || '').split(':').map(Number); return p.length === 2 ? p[0] * 60 + p[1] : p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : 0; }

  function discogsRelease(r) {
    const label = (r.labels || [])[0] || {};
    const fmt = (r.formats || [])[0] || {};
    const albumartist = dCredit(r.artists) || '';
    const album = {
      album: r.title || '', albumartist: /^various$/i.test(albumartist) ? 'Various Artists' : albumartist,
      year: r.released && /^\d{4}-\d{2}-\d{2}$/.test(r.released) && !/-00/.test(r.released) ? r.released : String(r.year || ''),
      label: dArtist(label.name || ''), catalog: label.catno && label.catno !== 'none' ? label.catno : '',
      country: r.country || '', media: fmt.name || '', genre: (r.styles && r.styles.length ? r.styles : r.genres || []).join('; '),
      discogs_release: String(r.id || ''),
      barcode: ((r.identifiers || []).find(i => i.type === 'Barcode') || {}).value || '',
      compilation: /^various$/i.test(albumartist) ? '1' : ''
    };
    const list = (r.tracklist || []).filter(t => t.type_ === 'track' || (!t.type_ && t.position));
    let idx = 0;
    const tracks = list.map(t => {
      const p = parsePos(t.position, idx++);
      return { disc: p.disc, track: p.track, title: t.title || '', artist: dCredit(t.artists) || album.albumartist, length: durSec(t.duration), side: p.side };
    });
    // vinyl-style positions (A1, B2): renumber sequentially
    if (tracks.some(t => t.side)) tracks.forEach((t, i) => { t.disc = 1; t.track = i + 1; });
    const discs = new Set(tracks.map(t => t.disc)).size;
    tracks.forEach(t => { t.tracktotal = tracks.filter(x => x.disc === t.disc).length; t.disctotal = discs; });
    return { album, tracks };
  }

  // Letter case. Words with their own mixed capitals (McCartney, iPhone, AC/DC) and short all-capital words (DJ, UK, II) are left alone.
  const keepWord = w => (/\p{Lu}/u.test(w) && /\p{Ll}/u.test(w) && !/^\p{Lu}\p{Ll}+$/u.test(w)) || (/^[\p{Lu}\d.\/&']+$/u.test(w) && /\p{Lu}.*\p{Lu}/u.test(w) && w.length <= 4);
  const capFirst = w => { const i = w.search(/\p{L}/u); return i < 0 ? w : w.slice(0, i) + w.charAt(i).toUpperCase() + w.slice(i + 1); };
  const ROMAN = /^(ii|iii|iv|vi|vii|viii|ix|xi|xii|xiii|xiv|xv|xx)$/i;
  // a name typed all in capitals has no acronyms worth keeping
  const shouting = s => /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
  function titleCase(s, everyWord) {
    const small = /^(a|an|and|as|at|but|by|for|in|nor|of|on|or|the|to|vs?\.?|via|feat\.?|ft\.?|n'|'n')$/i;
    const loud = shouting(s);
    const parts = String(s || '').split(/(\s+|-|\(|\[|\/)/);
    return parts.map((w, i, arr) => {
      if (!w.trim() || /^[\s\-(\[\/]$/.test(w)) return w;
      if (ROMAN.test(w)) return w.toUpperCase();
      if (!loud && keepWord(w)) return w;
      const lw = w.toLowerCase();
      const prev = arr.slice(0, i).join('');
      const first = !prev.trim() || /[(\[\/]\s*$|\s-\s*$/.test(prev) || i === arr.length - 1;
      if (!everyWord && !first && small.test(lw)) return lw;
      return capFirst(lw);
    }).join('');
  }
  /** mode: keep | title | words | sentence | lower | upper */
  function applyCase(s, mode) {
    s = String(s || '');
    switch (mode) {
      case 'title': return titleCase(s);
      case 'words': return titleCase(s, true);
      case 'lower': return s.toLowerCase();
      case 'upper': return s.toUpperCase();
      case 'sentence':
        // lower case, then a capital at the start and after " - ", "(" or "[", keeping acronyms and names like McCartney
        { const loud = shouting(s);
        return s.split(/(\s+)/).map(w => (!w.trim() ? w : ROMAN.test(w) ? w.toUpperCase() : (!loud && keepWord(w)) || w === 'I' ? w : w.toLowerCase())).join('')
          .replace(/(^|\s-\s|[(\[]\s*)([^\p{L}]*)(\p{L})/gu, (m, a, b, c) => a + b + c.toUpperCase()); }
      default: return s;
    }
  }

  function fmtDur(s) {
    if (!s || !isFinite(s)) return '';
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }
  function fmtSize(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'; }

  const API = { formatPattern, targetPath, parseFilename, filenameRegex, similarity, matchTracks, mbRelease, mbSummary, discogsRelease, titleCase, applyCase, splitNum, baseName, dirName, stripExt, extOf, fmtDur, fmtSize, norm };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else G.Core = API;
})(typeof window !== 'undefined' ? window : globalThis);
