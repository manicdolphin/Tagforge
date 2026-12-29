/* Dialogs: rename, filename->tags, online lookup, artwork search, flag, tools, history, settings */
(function () {
  'use strict';
  const { h, $, $$, icon, btn, toast, sheet, confirmBox, settings, saveSettings, seg, field } = UI;
  const S = () => App.S;
  const F = p => ((S().by.get(p) || {}).f) || {};

  // ---------- images ----------
  const Img = {
    sniff(b) {
      if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
      if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
      if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
      if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
      return 'image/jpeg';
    },
    async decode(bytes, mime) { return createImageBitmap(new Blob([bytes], { type: mime || Img.sniff(bytes) })); },
    canvas(bm, max) {
      const sc = max && Math.max(bm.width, bm.height) > max ? max / Math.max(bm.width, bm.height) : 1;
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bm.width * sc)); c.height = Math.max(1, Math.round(bm.height * sc));
      const x = c.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.drawImage(bm, 0, 0, c.width, c.height);
      return c;
    },
    async toDataURL(bytes, mime, px, q) { const bm = await Img.decode(bytes, mime); const c = Img.canvas(bm, px); bm.close && bm.close(); return c.toDataURL('image/jpeg', q || 0.8); },
    // prepare bytes for embedding: resize/convert per settings
    async prepare(bytes) {
      const mime = Img.sniff(bytes);
      const bm = await Img.decode(bytes, mime);
      const w = bm.width, hh = bm.height;
      const max = +settings.artMax || 0;
      const convert = !(mime === 'image/jpeg' || mime === 'image/png');
      if ((max && Math.max(w, hh) > max) || convert) {
        const c = Img.canvas(bm, max);
        bm.close && bm.close();
        const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', +settings.artQuality || 0.9));
        return { mime: 'image/jpeg', data: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height };
      }
      bm.close && bm.close();
      return { mime, data: bytes, w, h: hh };
    },
    pickFile() {
      return new Promise(res => {
        const inp = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
        inp.onchange = async () => {
          const f = inp.files && inp.files[0];
          inp.remove();
          if (!f) return res(null);
          try { res(await Img.prepare(new Uint8Array(await f.arrayBuffer()))); } catch (e) { toast('Could not read image: ' + e.message, 'err'); res(null); }
        };
        document.body.append(inp);
        inp.click();
      });
    },
    async fromUrl(url) {
      const r = await Native.http(url, { binary: true });
      if (r.status >= 400 || !r.bytes.length) throw new Error(`Download failed (HTTP ${r.status})`);
      return Img.prepare(r.bytes);
    }
  };
  window.Img = Img;

  // ---------- web APIs ----------
  // MusicBrainz allows about one request a second per address; on mobile data many phones share one
  // address, so a "busy" (503) reply is common: wait and retry a few times before giving up.
  let mbLast = 0;
  async function mbGet(path) {
    const url = 'https://musicbrainz.org/ws/2/' + path + (path.includes('?') ? '&' : '?') + 'fmt=json';
    const delays = [0, 1500, 3000, 6000];
    let r = null;
    for (const extra of delays) {
      const wait = Math.max(0, mbLast + 1100 - Date.now()) + extra;
      mbLast = Date.now() + wait;
      if (wait) await new Promise(res => setTimeout(res, wait));
      r = await Native.http(url, { json: true, headers: { Accept: 'application/json' } });
      if (r.status !== 503 && r.status !== 429) break;
    }
    if (r.status === 503 || r.status === 429) throw new Error('MusicBrainz is busy (it limits how often each network can ask) — try again shortly');
    if (r.status >= 400 || !r.json) throw new Error(`MusicBrainz error (HTTP ${r.status})`);
    return r.json;
  }

  // ---------- images next to the music (folder.jpg, Scans/…) ----------
  function picTypeFor(name) {
    const n = name.toLowerCase();
    if (/back|rear|tray/.test(n)) return 4;
    if (/\b(cd|disc|disk|media|vinyl|label)\b|^(cd|disc)\d/.test(n)) return 6;
    if (/inlay|inside|booklet|leaflet|insert|inner/.test(n)) return 5;
    if (/folder|front|cover|album/.test(n)) return 3;
    return 0;
  }
  async function folderImages(paths) {
    const dirs = [...new Set(paths.map(p => Core.dirName(p)))].slice(0, 4);
    const out = [];
    for (const d of dirs) {
      let r;
      try { r = await Native.call('listDir', { path: d }); } catch (e) { continue; }
      const add = (dir, names, sub) => names.forEach(n => out.push({ path: dir + '/' + n, name: (sub ? sub + '/' : '') + n, type: picTypeFor(n), dir: d, rank: /^folder\./i.test(n) ? 0 : sub ? 2 : 1 }));
      add(d, r.images || [], '');
      for (const sub of (r.dirs || []).filter(x => /^(scans?|artwork|covers?|images?)$/i.test(x))) {
        try { const r2 = await Native.call('listDir', { path: d + '/' + sub }); add(d + '/' + sub, r2.images || [], sub); } catch (e) { /* skip */ }
      }
    }
    out.sort((a, b) => a.rank - b.rank || (a.type === 3 ? -1 : 0) - (b.type === 3 ? -1 : 0) || a.name.localeCompare(b.name));
    return out;
  }
  async function loadFolderImage(img) {
    const r = await fetch(Native.rawUrl(img.path));
    if (!r.ok) throw new Error('Could not read ' + img.name);
    const pic = await Img.prepare(new Uint8Array(await r.arrayBuffer()));
    pic.picType = img.type;
    return pic;
  }
  let folderBusy = false;
  function folderPicker(paths, onPick, button) {
    if (folderBusy) return;
    folderBusy = true;
    const b = button && button.closest ? button.closest('button') : null;
    const lbl = b && b.querySelector('span');
    const was = lbl ? lbl.textContent : '';
    if (b) { b.disabled = true; if (lbl) lbl.textContent = 'Looking…'; }
    const done = () => { folderBusy = false; if (b) { b.disabled = false; if (lbl) lbl.textContent = was; } };
    folderImages(paths).then(async list => {
      if (!list.length) { done(); toast('No images in this folder or a Scans folder'); return; }
      if (list.length === 1) { if (lbl) lbl.textContent = 'Loading…'; try { onPick(await loadFolderImage(list[0])); } catch (e) { toast(e.message, 'err'); } done(); return; }
      done();
      const s = sheet('Images in this folder', [h('div.artgrid', null, list.map(im => h('button.acell', { type: 'button', onclick: async () => { try { const pic = await loadFolderImage(im); s.close(); onPick(pic); } catch (e) { toast(e.message, 'err'); } } },
        h('img', { src: Native.rawUrl(im.path), loading: 'lazy' }), h('span.src', null, ID3.PIC_TYPES[im.type]), h('span.cap', null, im.name))))], null, { wide: true });
    }).catch(e => { done(); toast(e.message, 'err'); });
  }
  async function embedFolderArt(paths) {
    let onlyMissing = true;
    const s = sheet('Embed folder artwork', [
      h('p.muted', null, 'For each track, uses folder.jpg (or the front image) from the track’s own folder, so a whole library can be done in one go.'),
      h('label.ck', null, h('input', { type: 'checkbox', checked: true, onchange: e => (onlyMissing = e.target.checked) }), ' Only tracks that have no artwork yet')
    ], [btn('Cancel', () => s.close()), btn(`Embed into ${paths.length} files`, async () => {
      s.close();
      const cache = new Map();
      await App.modifyFiles(paths, async (tag, p) => {
        if (onlyMissing && ID3.pictures(tag).length) return false;
        const d = Core.dirName(p);
        if (!cache.has(d)) {
          const list = (await folderImages([p])).filter(x => x.dir === d && x.type === 3 && x.rank < 2);
          cache.set(d, list.length ? await loadFolderImage(list[0]).catch(() => null) : null);
        }
        const pic = cache.get(d);
        if (!pic) return false;
        ID3.setPicture(tag, pic);
      }, `Embed folder artwork (${paths.length} files)`);
    }, { cls: 'primary', icon: 'image' })], { small: true });
  }
  async function dgGet(path) {
    const tok = (settings.discogsToken || '').trim();
    const r = await Native.http('https://api.discogs.com/' + path, { json: true, headers: tok ? { Authorization: 'Discogs token=' + tok } : {} });
    if (r.status === 401) throw new Error('Discogs rejected the token — check it in Settings');
    if (r.status === 429) throw new Error('Discogs rate limit — wait a minute');
    if (r.status >= 400 || !r.json) throw new Error(`Discogs error (HTTP ${r.status})`);
    return r.json;
  }
  async function getJSON(url) {
    const r = await Native.http(url, { json: true });
    if (r.status >= 400 || !r.json) throw new Error(`HTTP ${r.status}`);
    return r.json;
  }
  const luc = s => String(s || '').replace(/(["\\])/g, '\\$1');
  const openUrl = url => Native.call('openUrl', { url }).catch(e => toast(e.message, 'err'));

  function guess(paths) {
    const f = F(paths[0]);
    const aa = new Set(paths.map(p => F(p).albumartist || F(p).artist || ''));
    return { artist: f.albumartist || f.artist || '', album: f.album || '', single: paths.length === 1, title: f.title || '', various: aa.size > 1 };
  }

  // ---------- RENAME ----------
  const TOKENS = ['albumartist', 'artist', 'album', 'title', 'track', 'disc', 'year', 'genre', 'label', 'catalog', 'remixer', 'subtitle', 'composer', 'origyear', 'tracktotal', 'filename', 'folder'];
  function patternInput(value, presets, onchange, tokens) {
    const inp = h('input.pattern', { type: 'text', value, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
    inp.addEventListener('input', () => onchange(inp.value));
    const insert = t => {
      const s = inp.selectionStart != null ? inp.selectionStart : inp.value.length, e = inp.selectionEnd != null ? inp.selectionEnd : s;
      inp.value = inp.value.slice(0, s) + t + inp.value.slice(e);
      inp.focus(); inp.setSelectionRange(s + t.length, s + t.length);
      onchange(inp.value);
    };
    const chips = h('div.chips', null, (tokens || TOKENS).map(t => h('button.chip.tok', { type: 'button', onclick: () => insert(`%${t}%`) }, t)),
      h('button.chip.tok', { type: 'button', onclick: () => insert(' - ') }, '␣-␣'), tokens ? null : h('button.chip.tok', { type: 'button', onclick: () => insert('/') }, '/ folder'),
      h('button.chip.tok', { type: 'button', onclick: () => insert('{ }') }, '{optional}'));
    const presetEl = h('div.presets');
    const drawPresets = () => presetEl.replaceChildren(...presets().map((p, i) => h('div.preset', null,
      h('button.ptxt', { type: 'button', onclick: () => { inp.value = p; onchange(p); } }, p),
      h('button.icon-btn', { type: 'button', title: 'Remove preset', onclick: () => { presets().splice(i, 1); saveSettings(); drawPresets(); } }, icon('x')))),
      h('button.chip', { type: 'button', onclick: () => { const v = inp.value.trim(); if (v && !presets().includes(v)) { presets().unshift(v); saveSettings(); drawPresets(); } } }, icon('plus'), ' Save as preset'));
    drawPresets();
    return { inp, el: h('div', null, inp, chips, h('details.presets-d', null, h('summary', null, 'Presets'), presetEl)) };
  }

  function rename(paths) {
    if (!paths.length) return;
    const st = Object.assign({}, settings.rename);
    const prev = h('div.preview');
    const summary = h('div.psum');
    let plan = [], blocking = 0, timer;
    // highest disc number per album among the selected files (for automatic disc padding)
    const albKey = p => { const f = F(p); return (f.albumartist || f.artist || '') + '\u0001' + (f.album || Core.dirName(p)); };
    const maxDisc = new Map();
    paths.forEach(p => { const d = parseInt(Core.splitNum(F(p).disc).n, 10) || 0; const k = albKey(p); if (d > (maxDisc.get(k) || 0)) maxDisc.set(k, d); });
    const opts = p => ({ mode: st.mode, base: st.base, caseMode: st.caseMode || 'keep', trackPad: +settings.trackPad, discPad: settings.discPad == null ? 'auto' : settings.discPad, maxDisc: maxDisc.get(albKey(p)) || 0, slash: settings.slash, colon: settings.colon });
    const baseRow = h('div.baserow');
    const inplaceNote = h('p.muted.small', null, 'In-place mode keeps files in their current folder and only uses the part of the pattern after the last /. Choose “Move to folder” to organise files into Artist/Album folders.');
    const drawBase = () => {
      baseRow.hidden = st.mode === 'inplace';
      inplaceNote.hidden = st.mode !== 'inplace' || !st.pattern.includes('/');
      baseRow.replaceChildren(h('span.lbl', null, 'Destination'), h('span.mono.grow', null, st.base || 'not chosen'), btn('Choose', async () => {
        const p = await UI.pickFolder('Destination folder', st.base || settings.root);
        if (p) { st.base = p; drawBase(); compute(); }
      }, { icon: 'folder', cls: 'small' }));
    };
    const pi = patternInput(st.pattern, () => settings.renamePatterns, v => { st.pattern = v; drawBase(); schedule(); });
    const tidy = h('input', { type: 'checkbox', checked: st.tidy, onchange: e => (st.tidy = e.target.checked) });
    const over = h('input', { type: 'checkbox', checked: st.overwrite, onchange: e => { st.overwrite = e.target.checked; compute(); } });
    const schedule = () => { clearTimeout(timer); timer = setTimeout(compute, 220); };
    async function compute() {
      plan = paths.map(p => ({ from: p, to: (st.mode !== 'inplace' && !st.base) ? null : Core.targetPath(st.pattern, F(p), p, opts(p)) }));
      const cnt = new Map();
      plan.forEach(x => { if (x.to) { const k = x.to.toLowerCase(); cnt.set(k, (cnt.get(k) || 0) + 1); } });
      const srcs = new Set(paths.map(p => p.toLowerCase()));
      const check = plan.filter(x => x.to && x.to !== x.from && !(st.mode !== 'copy' && srcs.has(x.to.toLowerCase())));
      let ex = [];
      try { ex = check.length ? await Native.call('exists', { paths: check.map(x => x.to) }) : []; } catch (e) { ex = []; }
      check.forEach((x, i) => (x.exists = !!ex[i]));
      blocking = 0;
      plan.forEach(x => {
        if (!x.to) x.st = 'err';
        else if (x.to === x.from) x.st = 'same';
        else if (cnt.get(x.to.toLowerCase()) > 1) x.st = 'dup';
        else if (x.exists) x.st = st.overwrite ? 'over' : 'exists';
        else x.st = 'ok';
        if (x.st === 'err' || x.st === 'dup' || x.st === 'exists') blocking++;
      });
      const changes = plan.filter(x => x.st === 'ok' || x.st === 'over').length;
      const rel = x => { const root = st.mode === 'inplace' ? Core.dirName(x.from) : st.base; return x.to && x.to.startsWith(root + '/') ? x.to.slice(root.length + 1) : x.to || '(empty name)'; };
      const lbl = { ok: '', same: 'unchanged', dup: 'duplicate name', exists: 'file exists', over: 'will overwrite', err: st.mode !== 'inplace' && !st.base ? 'choose destination' : 'empty name' };
      prev.replaceChildren(...plan.slice(0, 400).map(x => h('div.pv.' + x.st, null,
        h('div.old.mono', null, Core.baseName(x.from)), h('div.new.mono', null, icon('chevron'), ' ', rel(x)), lbl[x.st] ? h('span.badge', null, lbl[x.st]) : null)),
      plan.length > 400 ? h('div.muted.pad', null, `…and ${plan.length - 400} more`) : null);
      summary.textContent = `${changes} to ${st.mode === 'copy' ? 'copy' : 'rename'} · ${plan.filter(x => x.st === 'same').length} unchanged` + (blocking ? ` · ${blocking} problem${blocking > 1 ? 's' : ''}` : '');
      s.setFoot(foot(changes));
    }
    const foot = changes => [btn('Cancel', () => s.close()), btn(`${st.mode === 'copy' ? 'Copy' : 'Rename'} ${changes}`, apply, { cls: 'primary', icon: 'check', disabled: !changes || blocking > 0 })];
    async function apply() {
      if (blocking) return;
      if (st.overwrite && plan.some(x => x.st === 'over') && !(await confirmBox('Overwrite files?', `${plan.filter(x => x.st === 'over').length} existing file(s) will be replaced. This cannot be undone for the replaced files.`, 'Overwrite', true))) return;
      settings.rename = Object.assign({}, st); saveSettings();
      const go = plan.filter(x => x.st === 'ok' || x.st === 'over');
      s.close();
      await App.moveFiles(go, st.mode === 'copy' ? 'copy' : 'move', { tidy: st.mode !== 'copy' && st.tidy, overwrite: st.overwrite, label: `${st.mode === 'copy' ? 'Copy' : 'Rename'} ${go.length} file(s) · ${st.pattern}` });
    }
    const body = [
      field('Pattern', pi.el, 'Use / to create folders. { } hides a section if a field inside is empty, e.g. %title%{ [%year%]}. Square brackets are kept as typed. Disc numbers get a leading zero for sets of 10+ discs (change in Settings, or force with %disc:2%). %track:3% pads to 3 digits, %albumartist|artist% falls back.'),
      h('div.fld', null, h('span.lbl', null, 'Mode'), seg([['inplace', 'Rename in place'], ['move', 'Move to folder'], ['copy', 'Copy to folder (new files)']], st.mode, v => { st.mode = v; drawBase(); compute(); })),
      h('div.fld', null, h('span.lbl', null, 'Letter case'),
        h('select.casesel', { onchange: e => { st.caseMode = e.target.value; compute(); } },
          [['keep', 'As tagged'], ['title', 'Title Case (small words like “of” stay lower)'], ['words', 'Capital On Every Word'], ['sentence', 'Sentence case (first letter only)'], ['lower', 'all lower case'], ['upper', 'ALL CAPITALS']]
            .map(([v, l]) => h('option', { value: v, selected: (st.caseMode || 'keep') === v }, l))),
        h('span.hint', null, 'Applies to the whole name, folders too. Names like McCartney and short capitals like DJ or UK are kept. For one tag only, add ~ to it: %artist~upper%, %title~title%, %album~words%, %genre~lower%, %title~sentence%.')),
      baseRow, inplaceNote,
      h('div.opts', null, h('label.ck', null, tidy, ' Remove folders left empty'), h('label.ck', null, over, ' Overwrite existing files')),
      h('div.sec-t', null, 'Preview ', summary), prev
    ];
    const s = sheet(`Rename ${paths.length} file${paths.length > 1 ? 's' : ''}`, body, foot(0), { wide: true });
    drawBase(); compute();
  }

  // ---------- RENAME FOLDERS ----------
  // Renames the folder each album sits in, from the tags of the tracks inside. Disc folders (CD1, Disc 2…) are
  // left alone and their parent is renamed instead.
  const DISC_DIR = /^(cd|disc|disk|dvd)[\s._-]*\d+\b/i;
  const FOLDER_TOKENS = ['albumartist', 'artist', 'album', 'year', 'origyear', 'genre', 'label', 'catalog', 'disctotal', 'tracks', 'format', 'artistinitial', 'folder'];
  function folders(paths) {
    if (!paths.length) return;
    const st = Object.assign({ pattern: '%albumartist|artist% - %album%{ (%year%)}', caseMode: 'keep' }, settings.folderRename || {});
    if (!settings.folderPatterns) settings.folderPatterns = ['%albumartist|artist% - %album%{ (%year%)}', '%year% - %album%', '%albumartist|artist% - %year% - %album%', '%album%{ [%format%]}'];
    const target = p => { let d = Core.dirName(p); if (DISC_DIR.test(Core.baseName(d))) d = Core.dirName(d); return d; };
    const dirs = [...new Set(paths.map(target))];
    const all = [...S().by.keys()];
    const groups = dirs.map(d => ({ dir: d, files: all.filter(p => { const pd = Core.dirName(p); return pd === d || (Core.dirName(pd) === d && DISC_DIR.test(Core.baseName(pd))); }) }));
    // one value per field for the folder: the one most tracks agree on; note which fields disagree
    const merged = files => {
      const out = {}, mixed = new Set(), keys = new Set();
      files.forEach(p => Object.keys(F(p)).forEach(k => keys.add(k)));
      for (const k of keys) {
        const cnt = new Map();
        files.forEach(p => { const v = F(p)[k]; if (v != null && v !== '') cnt.set(v, (cnt.get(v) || 0) + 1); });
        if (!cnt.size) continue;
        out[k] = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0][0];
        if (cnt.size > 1) mixed.add(k);
      }
      if (mixed.has('artist') && !out.albumartist) { out.artist = 'Various Artists'; mixed.delete('artist'); }
      if (mixed.has('year')) { out.year = files.map(p => (/^\d{4}/.exec(F(p).year || '') || [''])[0]).filter(Boolean).sort()[0] || out.year; mixed.delete('year'); }
      const discs = files.map(p => Core.splitNum(F(p).disc)).reduce((m, d) => Math.max(m, parseInt(d.t, 10) || 0, parseInt(d.n, 10) || 0), 0);
      out.disctotal = discs ? String(discs) : '';
      out.tracks = String(files.length);
      out.format = [...new Set(files.map(p => Core.extOf(p).toUpperCase()))].sort().join('+');
      return { out, mixed };
    };
    const used = () => new Set([...st.pattern.matchAll(/%([^%]+)%/g)].flatMap(m => m[1].split('~')[0].split(':')[0].split('|')).map(x => x.trim().toLowerCase()));
    const prev = h('div.preview'), summary = h('div.psum');
    let plan = [], blocking = 0, timer;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(compute, 220); };
    async function compute() {
      const u = used();
      plan = groups.map(g => {
        const { out, mixed } = merged(g.files);
        const name = Core.formatPattern(st.pattern.replace(/\//g, ' '), out, g.dir + '/x', { trackPad: +settings.trackPad, slash: settings.slash, colon: settings.colon, caseMode: st.caseMode });
        return { from: g.dir, to: name ? Core.dirName(g.dir) + '/' + name : null, n: g.files.length, mixed: [...mixed].filter(k => u.has(k)) };
      });
      const cnt = new Map();
      plan.forEach(x => { if (x.to) { const k = x.to.toLowerCase(); cnt.set(k, (cnt.get(k) || 0) + 1); } });
      const check = plan.filter(x => x.to && x.to.toLowerCase() !== x.from.toLowerCase());
      let ex = [];
      try { ex = check.length ? await Native.call('exists', { paths: check.map(x => x.to) }) : []; } catch (e) { ex = []; }
      check.forEach((x, i) => (x.exists = !!ex[i]));
      const root = (settings.root || '').replace(/\/+$/, '');
      blocking = 0;
      plan.forEach(x => {
        if (x.from === root || !x.from.startsWith(root + '/')) x.st = 'root';
        else if (!x.to) x.st = 'err';
        else if (x.to === x.from) x.st = 'same';
        else if (cnt.get(x.to.toLowerCase()) > 1) x.st = 'dup';
        else if (x.exists) x.st = 'exists';
        else x.st = 'ok';
        if (x.st === 'err' || x.st === 'dup' || x.st === 'exists') blocking++;
      });
      const changes = plan.filter(x => x.st === 'ok').length;
      const lbl = { ok: '', same: 'unchanged', dup: 'two folders get this name', exists: 'a folder with this name exists', err: 'empty name', root: 'library folder: left alone' };
      prev.replaceChildren(...plan.slice(0, 400).map(x => h('div.pv.' + (x.st === 'root' ? 'same' : x.st), null,
        h('div.old.mono', null, Core.baseName(x.from), h('span.muted', null, `  ·  ${x.n} track${x.n === 1 ? '' : 's'}`)),
        h('div.new.mono', null, icon('chevron'), ' ', x.to ? Core.baseName(x.to) : '(empty name)'),
        lbl[x.st] ? h('span.badge', null, lbl[x.st]) : null,
        x.mixed.length && x.st !== 'same' && x.st !== 'root' ? h('span.badge.warn', null, 'tracks differ: ' + x.mixed.join(', ') + ' (most common used)') : null)));
      summary.textContent = `${changes} to rename · ${plan.filter(x => x.st === 'same').length} unchanged` + (blocking ? ` · ${blocking} problem${blocking > 1 ? 's' : ''}` : '');
      s.setFoot([btn('Cancel', () => s.close()), btn(`Rename ${changes}`, apply, { cls: 'primary', icon: 'check', disabled: !changes || blocking > 0 })]);
    }
    async function apply() {
      if (blocking) return;
      settings.folderRename = Object.assign({}, st); saveSettings();
      const go = plan.filter(x => x.st === 'ok');
      s.close();
      await App.renameDirs(go, `Rename ${go.length} folder${go.length === 1 ? '' : 's'} · ${st.pattern}`);
    }
    const pi = patternInput(st.pattern, () => settings.folderPatterns, v => { st.pattern = v; schedule(); }, FOLDER_TOKENS);
    const s = sheet(`Rename ${groups.length} folder${groups.length === 1 ? '' : 's'}`, [
      field('Folder name', pi.el, 'Each folder is named from its tracks’ tags. Where tracks disagree the most common value is used; mixed artists with no album artist become “Various Artists”, and the earliest year is used. Extra: %tracks% (number of tracks), %format% (MP3, FLAC…), %disctotal%. Disc folders like CD1 or Disc 2 stay as they are; the album folder above them is renamed. Everything in the folder (cover, cue, log) moves with it.'),
      h('div.fld', null, h('span.lbl', null, 'Letter case'),
        h('select.casesel', { onchange: e => { st.caseMode = e.target.value; compute(); } },
          [['keep', 'As tagged'], ['title', 'Title Case'], ['words', 'Capital On Every Word'], ['sentence', 'Sentence case'], ['lower', 'all lower case'], ['upper', 'ALL CAPITALS']]
            .map(([v, l]) => h('option', { value: v, selected: st.caseMode === v }, l)))),
      h('div.sec-t', null, 'Preview ', summary), prev
    ], [], { wide: true });
    compute();
  }

  // ---------- TAGS FROM FILENAME ----------
  function fromFilename(paths) {
    let pattern = settings.filenamePatterns[0] || '%artist% - %title%';
    let onlyEmpty = false, tcase = false;
    const prev = h('div.preview');
    const summary = h('div.psum');
    let results = [];
    const pi = patternInput(pattern, () => settings.filenamePatterns, v => { pattern = v; compute(); });
    function compute() {
      results = paths.map(p => {
        let r = null;
        try { r = Core.parseFilename(pattern, p); } catch (e) { r = null; }
        if (r && tcase) for (const k in r) if (k !== 'track' && k !== 'disc' && k !== 'year') r[k] = Core.titleCase(r[k]);
        if (r && onlyEmpty) { const f = F(p); for (const k in r) if (f[k]) delete r[k]; }
        return r;
      });
      const ok = results.filter(Boolean).length;
      summary.textContent = `${ok} of ${paths.length} match`;
      prev.replaceChildren(...paths.slice(0, 300).map((p, i) => {
        const r = results[i];
        return h('div.pv.' + (r ? 'ok' : 'err'), null, h('div.old.mono', null, Core.stripExt(Core.baseName(p))),
          r ? h('div.kvs', null, Object.entries(r).map(([k, v]) => h('span.kvp', null, h('b', null, (ID3.FIELD[k] || { label: k }).label + ': '), v))) : h('span.badge', null, 'no match'));
      }));
      s.setFoot([btn('Cancel', () => s.close()), btn(`Apply to ${ok}`, apply, { cls: 'primary', icon: 'check', disabled: !ok })]);
    }
    async function apply() {
      const map = new Map(paths.map((p, i) => [p, results[i]]));
      const go = paths.filter(p => map.get(p) && Object.keys(map.get(p)).length);
      s.close();
      await App.modifyFiles(go, (tag, p) => {
        const r = map.get(p);
        for (const k in r) { if (!ID3.FIELD[k]) continue; if (onlyEmpty && ID3.getField(tag, k)) continue; ID3.setField(tag, k, r[k]); }
      }, `Tags from filename (${pattern})`);
      if (S().ed) App.openEditor(S().ed.paths);
    }
    const s = sheet('Tags from filename', [
      field('Pattern', pi.el, 'Matches the end of the path. Use / to read folder names too, e.g. %artist%/%album%/%track% - %title%. Use %ignore% to skip a part.'),
      h('div.opts', null,
        h('label.ck', null, h('input', { type: 'checkbox', onchange: e => { onlyEmpty = e.target.checked; compute(); } }), ' Only fill empty fields'),
        h('label.ck', null, h('input', { type: 'checkbox', onchange: e => { tcase = e.target.checked; compute(); } }), ' Title Case')),
      h('div.sec-t', null, 'Preview ', summary), prev
    ], [], { wide: true });
    compute();
  }

  // ---------- FLAG ----------
  function flag(paths) {
    const cur = paths.length === 1 ? F(paths[0]) : {};
    let status = cur.status || '', note = cur.note || '', noteMode = 'replace';
    const chips = h('div.chips');
    const draw = () => chips.replaceChildren(...settings.statuses.map(st => h('button.chip.status' + (st === status ? '.on' : ''), { type: 'button', 'data-st': st.toLowerCase(), onclick: () => { status = status === st ? '' : st; draw(); } }, st)),
      h('button.chip' + (!status ? '.on' : ''), { type: 'button', onclick: () => { status = ''; draw(); } }, 'No status'));
    draw();
    const noteIn = h('textarea', { rows: 3, value: note, placeholder: 'Why is this flagged? e.g. “matched by ear only, label unknown”', oninput: e => (note = e.target.value) });
    const s = sheet(`Flag ${paths.length} file${paths.length > 1 ? 's' : ''}`, [
      h('p.muted', null, 'Stored in the file as ARCHIVE_STATUS / ARCHIVE_NOTE tags, so the flag travels with the file. Use the filter menu to list flagged files.'),
      field('Status', chips),
      field('Note', noteIn),
      paths.length > 1 ? h('div.fld', null, h('span.lbl', null, 'Note'), seg([['replace', 'Replace note'], ['append', 'Add to existing note'], ['keep', 'Leave notes alone']], noteMode, v => (noteMode = v))) : null
    ], [btn('Cancel', () => s.close()), btn('Apply', async () => {
      s.close();
      await App.modifyFiles(paths, tag => {
        ID3.setField(tag, 'status', status);
        if (noteMode === 'replace') ID3.setField(tag, 'note', note.trim());
        else if (noteMode === 'append' && note.trim()) { const o = ID3.getField(tag, 'note'); ID3.setField(tag, 'note', o ? o + '\n' + note.trim() : note.trim()); }
      }, `Flag ${paths.length} file(s): ${status || 'cleared'}`);
      if (S().ed) App.openEditor(S().ed.paths);
    }, { cls: 'primary', icon: 'flag' })], { small: true });
  }

  // ---------- TOOLS ----------
  const TEXT_FIELDS = ID3.FIELDS.filter(f => f.group !== 'ids').map(f => [f.k, f.label]);
  function tools(paths, initial) {
    let op = initial || 'number';
    const st = { start: 1, total: true, field: 'title', find: '', repl: '', regex: false, csens: false, cfields: ['title'], cmode: 'title', from: 'artist', to: 'albumartist', onlyEmpty: true, perDisc: false };
    const opBox = h('div');
    const prev = h('div.preview');
    const summary = h('div.psum');
    const sel = (opts, v, on) => { const s = h('select', null, opts.map(([k, l]) => h('option', { value: k }, l))); s.value = v; s.onchange = () => on(s.value); return s; };
    let ordered = paths.slice();
    function fn(f, i, fileIdx) {
      const out = {};
      if (op === 'number') {
        let n = st.start + i;
        let total = ordered.length;
        if (st.perDisc) { const d = Core.splitNum(f.disc).n || '1'; const same = ordered.filter(p => (Core.splitNum(F(p).disc).n || '1') === d); n = st.start + same.indexOf(ordered[fileIdx]); total = same.length; }
        out.track = st.total ? `${n}/${total + st.start - 1}` : String(n);
      } else if (op === 'replace') {
        const keys = st.field === '*' ? ID3.FIELDS.filter(x => x.common).map(x => x.k) : [st.field];
        for (const k of keys) {
          const v = f[k] || '';
          if (!st.find) continue;
          let nv;
          try {
            if (st.regex) nv = v.replace(new RegExp(st.find, st.csens ? 'g' : 'gi'), st.repl);
            else nv = st.csens ? v.split(st.find).join(st.repl) : v.replace(new RegExp(st.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), () => st.repl);
          } catch (e) { nv = v; }
          if (nv !== v) out[k] = nv;
        }
      } else if (op === 'case') {
        for (const k of st.cfields) {
          const v = f[k] || '';
          const nv = st.cmode === 'title' ? Core.titleCase(v) : st.cmode === 'upper' ? v.toUpperCase() : st.cmode === 'lower' ? v.toLowerCase() : v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
          if (nv !== v) out[k] = nv;
        }
      } else if (op === 'copy') {
        const v = f[st.from] || '';
        if (v && (!st.onlyEmpty || !f[st.to]) && f[st.to] !== v) out[st.to] = v;
      } else if (op === 'trim') {
        for (const d of ID3.FIELDS) { const v = f[d.k] || ''; const nv = d.multi ? v.trim() : v.replace(/\s+/g, ' ').trim(); if (nv !== v) out[d.k] = nv; }
      }
      return out;
    }
    function drawOp() {
      const parts = {
        number: [h('div.row2', null, field('Start at', h('input', { type: 'number', value: st.start, min: 0, oninput: e => { st.start = +e.target.value || 1; compute(); } })),
          h('label.ck', null, h('input', { type: 'checkbox', checked: st.total, onchange: e => { st.total = e.target.checked; compute(); } }), ' Write total (3/12)'),
          h('label.ck', null, h('input', { type: 'checkbox', checked: st.perDisc, onchange: e => { st.perDisc = e.target.checked; compute(); } }), ' Restart per disc')),
          h('div.sec-t', null, 'Order'),
          h('div.chips', null,
            h('button.chip', { type: 'button', onclick: () => sortBy('track') }, 'By current number'),
            h('button.chip', { type: 'button', onclick: () => sortBy('name') }, 'By file name'),
            h('button.chip', { type: 'button', onclick: () => sortBy('title') }, 'By title'),
            h('button.chip', { type: 'button', onclick: () => sortBy('mtime') }, 'By date modified'),
            h('button.chip', { type: 'button', onclick: () => { ordered.reverse(); compute(); } }, 'Reverse'),
            h('button.chip', { type: 'button', onclick: () => { ordered = paths.slice(); compute(); } }, 'Reset')),
          h('p.muted.small', null, 'Drag the ≡ handle (or use the arrows) to put the tracks in order, then apply.')],
        replace: [field('Field', sel([['*', 'All main fields'], ...TEXT_FIELDS], st.field, v => { st.field = v; compute(); })),
          h('div.row2', null, field('Find', h('input', { type: 'text', value: st.find, oninput: e => { st.find = e.target.value; compute(); } })), field('Replace with', h('input', { type: 'text', value: st.repl, oninput: e => { st.repl = e.target.value; compute(); } }))),
          h('div.opts', null, h('label.ck', null, h('input', { type: 'checkbox', checked: st.regex, onchange: e => { st.regex = e.target.checked; compute(); } }), ' Regular expression'),
            h('label.ck', null, h('input', { type: 'checkbox', checked: st.csens, onchange: e => { st.csens = e.target.checked; compute(); } }), ' Match case'))],
        case: [h('div.chips', null, [['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['albumartist', 'Album artist'], ['subtitle', 'Subtitle'], ['genre', 'Genre']].map(([k, l]) => h('label.chip.ckchip', null, h('input', { type: 'checkbox', checked: st.cfields.includes(k), onchange: e => { st.cfields = e.target.checked ? st.cfields.concat(k) : st.cfields.filter(x => x !== k); compute(); } }), ' ' + l))),
          seg([['title', 'Title Case'], ['sentence', 'Sentence case'], ['upper', 'UPPER'], ['lower', 'lower']], st.cmode, v => { st.cmode = v; compute(); })],
        copy: [h('div.row2', null, field('Copy from', sel(TEXT_FIELDS, st.from, v => { st.from = v; compute(); })), field('To', sel(TEXT_FIELDS, st.to, v => { st.to = v; compute(); }))),
          h('label.ck', null, h('input', { type: 'checkbox', checked: st.onlyEmpty, onchange: e => { st.onlyEmpty = e.target.checked; compute(); } }), ' Only where the target is empty')],
        trim: [h('p.muted', null, 'Removes leading/trailing spaces and collapses double spaces in every field.')]
      };
      opBox.replaceChildren(...parts[op]);
    }
    const collN = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    function sortBy(k) {
      const E = p => S().by.get(p) || { f: {} };
      const cmp = {
        track: (a, b) => ((+Core.splitNum(F(a).disc).n || 1) - (+Core.splitNum(F(b).disc).n || 1)) || ((+Core.splitNum(F(a).track).n || 9999) - (+Core.splitNum(F(b).track).n || 9999)) || collN.compare(Core.baseName(a), Core.baseName(b)),
        name: (a, b) => collN.compare(Core.baseName(a), Core.baseName(b)),
        title: (a, b) => collN.compare(F(a).title || Core.baseName(a), F(b).title || Core.baseName(b)),
        mtime: (a, b) => E(a).mtime - E(b).mtime
      }[k];
      ordered.sort(cmp);
      compute();
    }
    // reorderable list for numbering: drag the handle, or use the arrows
    function orderList() {
      const rows = ordered.map((p, i) => {
        const f = F(p);
        const num = h('span.onum');
        const r = h('div.orow', { 'data-p': p },
          h('button.ohandle', { type: 'button', 'aria-label': 'Drag to reorder' }, '≡'),
          num,
          h('div.ometa', null, h('div.t1', null, f.title || Core.baseName(p)), h('div.t2.mono', null, Core.baseName(p) + (f.track ? ` · now ${f.track}` : ''))),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Move up', disabled: i === 0, onclick: () => { const j = ordered.indexOf(p); if (j > 0) { [ordered[j - 1], ordered[j]] = [ordered[j], ordered[j - 1]]; compute(); } } }, '▲'),
          h('button.icon-btn', { type: 'button', 'aria-label': 'Move down', disabled: i === ordered.length - 1, onclick: () => { const j = ordered.indexOf(p); if (j < ordered.length - 1) { [ordered[j + 1], ordered[j]] = [ordered[j], ordered[j + 1]]; compute(); } } }, '▼'));
        r._num = num;
        return r;
      });
      const renumber = () => {
        const order = [...prev.querySelectorAll('.orow')].map(x => x.dataset.p);
        prev.querySelectorAll('.orow').forEach((x, i) => {
          const ch = fn(F(x.dataset.p), i, i);
          x._num.textContent = (ch.track || '').split('/')[0] || String(i + 1);
          x.classList.toggle('same', ch.track === F(x.dataset.p).track);
        });
        return order;
      };
      prev.replaceChildren(...rows);
      renumber();
      // dragging
      rows.forEach(r => {
        const hd = r.querySelector('.ohandle');
        let active = false, scrollT = null;
        hd.addEventListener('pointerdown', ev => { active = true; hd.setPointerCapture(ev.pointerId); r.classList.add('drag'); ev.preventDefault(); });
        hd.addEventListener('pointermove', ev => {
          if (!active) return;
          const y = ev.clientY;
          const prevEl = r.previousElementSibling, nextEl = r.nextElementSibling;
          if (prevEl) { const b = prevEl.getBoundingClientRect(); if (y < b.top + b.height / 2) { prev.insertBefore(r, prevEl); renumber(); } }
          if (nextEl) { const b = nextEl.getBoundingClientRect(); if (y > b.top + b.height / 2) { prev.insertBefore(nextEl, r); renumber(); } }
          const box = prev.getBoundingClientRect();
          clearInterval(scrollT);
          if (y < box.top + 40) scrollT = setInterval(() => (prev.scrollTop -= 12), 30);
          else if (y > box.bottom - 40) scrollT = setInterval(() => (prev.scrollTop += 12), 30);
        });
        const end = () => { if (!active) return; active = false; clearInterval(scrollT); r.classList.remove('drag'); ordered = renumber(); compute(); };
        hd.addEventListener('pointerup', end);
        hd.addEventListener('pointercancel', end);
      });
    }
    let changes = [];
    function compute() {
      changes = ordered.map((p, i) => ({ p, ch: fn(F(p), i, i) }));
      if (op === 'number') changes.forEach(c => { if (c.ch.track === F(c.p).track) c.ch = {}; });
      const n = changes.filter(c => Object.keys(c.ch).length).length;
      summary.textContent = `${n} of ${ordered.length} files change`;
      if (op === 'number') { orderList(); s.setFoot([btn('Cancel', () => s.close()), btn(`Apply to ${n}`, apply, { cls: 'primary', icon: 'check', disabled: !n })]); return; }
      prev.replaceChildren(...changes.filter(c => Object.keys(c.ch).length).slice(0, 300).map(c => h('div.pv.ok', null,
        h('div.old.mono', null, Core.baseName(c.p)),
        h('div.kvs', null, Object.entries(c.ch).map(([k, v]) => h('span.kvp', null, h('b', null, ID3.FIELD[k].label + ': '), h('s.muted', null, F(c.p)[k] || '∅'), ' → ', v || '∅'))))));
      s.setFoot([btn('Cancel', () => s.close()), btn(`Apply to ${n}`, apply, { cls: 'primary', icon: 'check', disabled: !n })]);
    }
    async function apply() {
      const idx = new Map(ordered.map((p, i) => [p, i]));
      const go = changes.filter(c => Object.keys(c.ch).length).map(c => c.p);
      const label = { number: 'Number tracks', replace: `Replace “${st.find}”`, case: 'Change case', copy: `Copy ${st.from} → ${st.to}`, trim: 'Clean whitespace' }[op];
      s.close();
      await App.modifyFiles(go, (tag, p) => {
        const ch = fn(ID3.toFields(tag), idx.get(p), idx.get(p));
        if (!Object.keys(ch).length) return false;
        for (const k in ch) ID3.setField(tag, k, ch[k]);
      }, `${label} (${go.length} files)`);
      if (S().ed) App.openEditor(S().ed.paths);
    }
    const s = sheet(`Tools · ${paths.length} files`, [
      seg([['number', 'Number tracks'], ['replace', 'Find & replace'], ['case', 'Case'], ['copy', 'Copy field'], ['trim', 'Clean spaces']], op, v => { op = v; drawOp(); compute(); }),
      opBox, h('div.sec-t', null, 'Preview ', summary), prev
    ], [], { wide: true });
    drawOp(); compute();
  }

  function selMenu(paths) {
    const n = paths.length;
    const item = (ic, label, fn, sub) => h('button.menu-item', { type: 'button', onclick: () => { s.close(); fn(); } }, icon(ic), h('span', null, label, sub ? h('small', null, sub) : null));
    const s = sheet(`${n} selected`, [
      item('edit', 'Edit tags', () => App.openEditor(paths)),
      item('rename', 'Rename / move / copy', () => rename(paths)),
      item('folder', 'Rename folders', () => folders(paths), 'Rename each album’s folder from its tags'),
      item('file2tag', 'Tags from filename', () => fromFilename(paths)),
      item('globe', 'Look up on MusicBrainz / Discogs', () => lookup(paths)),
      item('image', 'Find artwork for all', () => artwork(paths, async pic => { await App.modifyFiles(paths, tag => ID3.setPicture(tag, pic), `Set artwork on ${n} files`); })),
      item('image', 'Embed folder.jpg from each track’s folder', () => embedFolderArt(paths)),
      item('flag', 'Flag (archive status)', () => flag(paths)),
      item('tools', 'Number tracks', () => tools(paths, 'number')),
      item('tools', 'Find & replace / case / copy field', () => tools(paths, 'replace')),
      item('tag', 'Upgrade tags to ID3v2.3', () => App.upgradeTags(paths), 'Rewrites v2.2 / v2.4 / v1-only tags as v2.3; nothing else changes'),
      item('refresh', 'Re-read tags from disk', () => App.readMany(paths, 'Re-reading')),
      item('x', 'Clear selection', () => App.exitSel())
    ], null, { small: true });
  }

  // ---------- ARTWORK SEARCH ----------
  function artFromUrl() {
    return new Promise(res => {
      let done = false;
      const inp = h('input', { type: 'url', placeholder: 'https://…/cover.jpg' });
      const s = sheet('Artwork from URL', [h('p.muted', null, 'Long-press an image in your browser, choose “Copy image address”, then paste it here.'), inp], [
        btn('Cancel', () => s.close()),
        btn('Download', async () => {
          const u = inp.value.trim();
          if (!/^https?:\/\//i.test(u)) { toast('Enter a web address', 'err'); return; }
          try { const p = await Img.fromUrl(u); done = true; s.close(); res(p); } catch (e) { toast(e.message, 'err'); }
        }, { cls: 'primary', icon: 'download' })
      ], { small: true, onClose: () => { if (!done) res(null); } });
      setTimeout(() => inp.focus(), 200);
    });
  }

  function artwork(paths, onPick) {
    const g = guess(paths);
    let artist = g.various ? 'Various Artists' : g.artist, album = g.album || (g.single ? g.title : '');
    const grid = h('div.artgrid');
    const status = h('div.muted.small');
    const srcOn = Object.assign({ caa: false, itunes: true, deezer: true, discogs: !!settings.discogsToken }, settings.artSources || {});
    const folderBox = h('div');
    let chosen = null;
    const aIn = h('input', { type: 'text', value: artist, placeholder: 'Artist', oninput: e => (artist = e.target.value) });
    const bIn = h('input', { type: 'text', value: album, placeholder: 'Album', oninput: e => (album = e.target.value) });
    const q = () => [artist, album].filter(Boolean).join(' ');
    function cell(r) {
      const img = h('img', { src: r.thumb, loading: 'lazy', referrerpolicy: 'no-referrer', onerror: () => c.remove(), onload: ev => { if (!r.dim) dim.textContent = r.dimHint || ''; } });
      const dim = h('span.dim', null, r.dim || '');
      const c = h('button.acell', { type: 'button', onclick: () => { chosen = r; $$('.acell', grid).forEach(x => x.classList.remove('on')); c.classList.add('on'); s.setFoot(foot()); } },
        img, h('span.src', null, r.src), dim, h('span.cap', null, r.title));
      return c;
    }
    async function run() {
      grid.replaceChildren();
      chosen = null; s.setFoot(foot());
      const jobs = [], msgs = [];
      const add = list => list.forEach(r => grid.append(cell(r)));
      // releases already identified by a MusicBrainz lookup: straight to the Cover Art Archive (no search needed)
      const seen = new Set();
      paths.forEach(p => {
        const f = F(p);
        if (f.mb_albumid && !seen.has(f.mb_albumid)) { seen.add(f.mb_albumid); add([{ src: 'Cover Art Archive', thumb: `https://coverartarchive.org/release/${f.mb_albumid}/front-250`, full: `https://coverartarchive.org/release/${f.mb_albumid}/front`, title: `${f.album || ''} (from MusicBrainz ID)`, dimHint: 'original' }]); }
        else if (f.mb_releasegroupid && !seen.has(f.mb_releasegroupid)) { seen.add(f.mb_releasegroupid); add([{ src: 'Cover Art Archive', thumb: `https://coverartarchive.org/release-group/${f.mb_releasegroupid}/front-250`, full: `https://coverartarchive.org/release-group/${f.mb_releasegroupid}/front`, title: `${f.album || ''} (from MusicBrainz ID)`, dimHint: 'original' }]); }
      });
      if (!q()) { status.textContent = 'Enter an artist and/or album'; return; }
      if (srcOn.caa) jobs.push(mbGet(`release-group?limit=12&query=${encodeURIComponent([album && `releasegroup:"${luc(album)}"`, artist && artist !== 'Various Artists' && `artist:"${luc(artist)}"`].filter(Boolean).join(' AND '))}`)
        .then(j => add((j['release-groups'] || []).map(rg => ({ src: 'Cover Art Archive', thumb: `https://coverartarchive.org/release-group/${rg.id}/front-250`, full: `https://coverartarchive.org/release-group/${rg.id}/front`, title: `${rg.title} — ${(rg['artist-credit'] || []).map(a => a.name + (a.joinphrase || '')).join('')} ${rg['first-release-date'] ? '(' + rg['first-release-date'].slice(0, 4) + ')' : ''}`, dimHint: 'original' }))))
        .catch(e => msgs.push('MusicBrainz: ' + e.message)));
      if (srcOn.itunes) jobs.push(getJSON(`https://itunes.apple.com/search?entity=album&limit=20&country=GB&term=${encodeURIComponent(q())}`)
        .then(j => add((j.results || []).map(r => ({ src: 'Apple', thumb: r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/300x300bb.'), full: r.artworkUrl100.replace(/\/\d+x\d+bb\./, '/1500x1500bb.'), title: `${r.collectionName} — ${r.artistName}`, dim: 'up to 1500' }))))
        .catch(e => msgs.push('Apple: ' + e.message)));
      if (srcOn.deezer) jobs.push(getJSON(`https://api.deezer.com/search/album?limit=20&q=${encodeURIComponent(q())}`)
        .then(j => add((j.data || []).map(r => ({ src: 'Deezer', thumb: r.cover_medium, full: r.cover_xl, title: `${r.title} — ${r.artist && r.artist.name}`, dim: '1000' }))))
        .catch(e => msgs.push('Deezer: ' + e.message)));
      if (srcOn.discogs) {
        if (!settings.discogsToken) msgs.push('Discogs: add your personal token in Settings');
        else jobs.push(dgGet(`database/search?type=release&per_page=20&${artist && artist !== 'Various Artists' ? 'artist=' + encodeURIComponent(artist) + '&' : ''}release_title=${encodeURIComponent(album || '')}`)
          .then(j => add((j.results || []).filter(r => r.cover_image && !/spacer/.test(r.cover_image)).map(r => ({ src: 'Discogs', thumb: r.thumb || r.cover_image, full: r.cover_image, discogsId: r.id, title: `${r.title}${r.year ? ' (' + r.year + ')' : ''} ${r.country || ''} ${(r.format || []).slice(0, 2).join(', ')}` }))))
          .catch(e => msgs.push('Discogs: ' + e.message)));
      }
      status.textContent = 'Searching…';
      await Promise.all(jobs);
      status.textContent = msgs.length ? msgs.join(' · ') : `${grid.children.length} results — tap one to choose`;
      if (!grid.children.length && !msgs.length) status.textContent = 'No results. Try fewer words, or use a web image search below.';
    }
    async function use() {
      if (!chosen) return;
      const b = $('.sheet-foot .primary', s.el);
      if (b) { b.disabled = true; b.textContent = 'Downloading…'; }
      try {
        let url = chosen.full;
        if (chosen.discogsId) { try { const rel = await dgGet(`releases/${chosen.discogsId}`); const im = (rel.images || []).find(i => i.type === 'primary') || (rel.images || [])[0]; if (im && im.uri) url = im.uri; } catch (e) { /* use search image */ } }
        const pic = await Img.fromUrl(url);
        s.close();
        onPick(pic);
        toast(`Artwork ${pic.w}×${pic.h} (${Core.fmtSize(pic.data.length)}) ready — save to apply`);
      } catch (e) {
        toast(e.message, 'err', 4000);
        s.setFoot(foot());
      }
    }
    const foot = () => [btn('Cancel', () => s.close()), btn(chosen ? 'Use this artwork' : 'Choose an image', use, { cls: 'primary', icon: 'check', disabled: !chosen })];
    const toggles = h('div.chips', null, [['caa', 'MusicBrainz covers'], ['itunes', 'Apple Music'], ['deezer', 'Deezer'], ['discogs', 'Discogs']].map(([k, l]) =>
      h('label.chip.ckchip', null, h('input', { type: 'checkbox', checked: srcOn[k], onchange: e => { srcOn[k] = e.target.checked; settings.artSources = Object.assign({}, srcOn); saveSettings(); } }), ' ' + l)));
    const web = h('div.webrow', null, h('span.muted.small', null, 'Web image search:'),
      btn('Google', () => openUrl('https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(q() + ' album cover')), { cls: 'small' }),
      btn('Bing', () => openUrl('https://www.bing.com/images/search?qft=+filterui:aspect-square&q=' + encodeURIComponent(q() + ' cover')), { cls: 'small' }),
      btn('DuckDuckGo', () => openUrl('https://duckduckgo.com/?iax=images&ia=images&q=' + encodeURIComponent(q() + ' album cover')), { cls: 'small' }),
      btn('Discogs site', () => openUrl('https://www.discogs.com/search/?type=all&q=' + encodeURIComponent(q())), { cls: 'small' }),
      btn('Paste URL', async () => { const p = await artFromUrl(); if (p) { s.close(); onPick(p); } }, { cls: 'small', icon: 'link' }),
      btn('From device', async () => { const p = await Img.pickFile(); if (p) { s.close(); onPick(p); } }, { cls: 'small', icon: 'image' }));
    folderImages(paths).then(list => {
      if (!list.length) return;
      folderBox.replaceChildren(h('div.sec-t', null, 'In this folder'), h('div.artgrid', null, list.slice(0, 12).map(im => {
        const c = h('button.acell', { type: 'button', onclick: async () => { try { const pic = await loadFolderImage(im); s.close(); onPick(pic); if (im.type !== 3) toast(`${ID3.PIC_TYPES[im.type]} picture ready — save to apply`); } catch (e) { toast(e.message, 'err'); } } },
          h('img', { src: Native.rawUrl(im.path), loading: 'lazy', onload: ev => (dim.textContent = ev.target.naturalWidth + '×' + ev.target.naturalHeight) }), h('span.src', null, ID3.PIC_TYPES[im.type] + (im.rank === 0 ? ' · folder.jpg' : '')), h('span.cap', null, im.name));
        const dim = h('span.dim');
        c.append(dim);
        return c;
      })), h('div.sec-t', null, 'Online'));
    });
    const s = sheet('Find artwork', [
      folderBox,
      h('form.searchrow', { onsubmit: ev => { ev.preventDefault(); run(); } }, aIn, bIn, h('button.btn.primary', { type: 'submit' }, icon('search'), h('span', null, 'Search'))),
      toggles, status, grid, web,
      h('p.muted.small', null, `Images larger than ${settings.artMax || '∞'} px are resized to JPEG before embedding (change in Settings).`)
    ], foot(), { wide: true });
    if (q()) run();
  }

  // ---------- LOOKUP (MusicBrainz / Discogs) ----------
  const ALBUM_KEYS = ['album', 'albumartist', 'year', 'origyear', 'label', 'catalog', 'barcode', 'country', 'media', 'releasetype', 'genre', 'compilation', 'mb_albumid', 'mb_releasegroupid', 'mb_albumartistid', 'discogs_release'];
  const TRACK_KEYS = [['title', 'Title'], ['artist', 'Artist'], ['track', 'Track number'], ['disc', 'Disc number'], ['discsubtitle', 'Disc subtitle'], ['isrc', 'ISRC'], ['mb_trackid', 'MB track ID'], ['mb_recordingid', 'MB recording ID'], ['mb_artistid', 'MB artist ID']];

  function lookup(paths) {
    const g = guess(paths);
    let src = settings.discogsToken && settings.lookupSrc === 'discogs' ? 'discogs' : 'mb';
    let artist = g.various ? '' : g.artist, album = g.album, direct = '';
    // Search by track: on by default for a single file. Uses the track's own artist, not the album artist.
    const f0 = F(paths[0]);
    let by = paths.length === 1 ? 'track' : 'album';
    let tArtist = f0.artist || f0.albumartist || '', tTitle = g.title || Core.stripExt(Core.baseName(paths[0])).replace(/^\d+[\s.\-_]+/, '');
    const results = h('div.results');
    const status = h('div.muted.small');
    const s = sheet(`Look up ${paths.length === 1 ? '1 file' : paths.length + ' files'}`, [], [], { wide: true });

    function searchView() {
      const trk = by === 'track';
      const aIn = trk ? h('input', { type: 'text', value: tArtist, placeholder: 'Artist', oninput: e => (tArtist = e.target.value) })
        : h('input', { type: 'text', value: artist, placeholder: 'Artist (blank for compilations)', oninput: e => (artist = e.target.value) });
      const bIn = trk ? h('input', { type: 'text', value: tTitle, placeholder: 'Track title', oninput: e => (tTitle = e.target.value) })
        : h('input', { type: 'text', value: album, placeholder: g.single && !album ? 'Album (or single title)' : 'Album', oninput: e => (album = e.target.value) });
      const idIn = h('input', { type: 'text', value: direct, placeholder: 'Or paste a MusicBrainz / Discogs release URL or ID', oninput: e => (direct = e.target.value) });
      s.body.replaceChildren(
        seg([['mb', 'MusicBrainz'], ['discogs', 'Discogs']], src, v => { src = v; settings.lookupSrc = v; saveSettings(); }),
        seg([['album', 'Search by album'], ['track', 'Search by track']], by, v => { by = v; results.replaceChildren(); status.textContent = v === 'track' ? 'Finds every release the track is on: pick the one you want.' : ''; searchView(); }),
        h('form.searchrow', { onsubmit: ev => { ev.preventDefault(); run(); } }, aIn, bIn, h('button.btn.primary', { type: 'submit' }, icon('search'), h('span', null, 'Search'))),
        h('form.searchrow', { onsubmit: ev => { ev.preventDefault(); openDirect(); } }, idIn, h('button.btn', { type: 'submit' }, h('span', null, 'Open'))),
        status, results);
      s.setFoot([btn('Close', () => s.close())]);
    }
    async function openDirect() {
      const v = direct.trim();
      let m;
      if ((m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(v))) return openRelease('mb', m[1]);
      if ((m = /master\/(\d+)/i.exec(v))) {
        try { const ms = await dgGet(`masters/${m[1]}`); return openRelease('discogs', ms.main_release); } catch (e) { status.textContent = e.message; return; }
      }
      if ((m = /(?:release\/|^r?)(\d+)/i.exec(v))) return openRelease('discogs', m[1]);
      toast('Not a recognisable release URL or ID', 'err');
    }
    async function run() {
      results.replaceChildren();
      status.textContent = 'Searching…';
      try {
        let rows = [];
        if (by === 'track') rows = await trackSearch();
        else if (src === 'mb') {
          const parts = [];
          if (album) parts.push(`release:"${luc(album)}"`);
          if (artist) parts.push(`artist:"${luc(artist)}"`);
          if (!parts.length) { status.textContent = 'Enter an artist or album'; return; }
          const j = await mbGet(`release?limit=25&query=${encodeURIComponent(parts.join(' AND '))}`);
          rows = (j.releases || []).map(Core.mbSummary).map(r => ({ id: r.id, title: r.title, artist: r.artist, line: [r.date, r.country, r.label, r.catalog, r.format, r.tracks + ' tracks', r.status !== 'Official' ? r.status : ''].filter(Boolean).join(' · '), tracks: r.tracks, thumb: `https://coverartarchive.org/release/${r.id}/front-250` }));
        } else {
          if (!settings.discogsToken) return needToken();
          const qs = [artist && 'artist=' + encodeURIComponent(artist), album && 'release_title=' + encodeURIComponent(album)].filter(Boolean).join('&');
          const j = await dgGet(`database/search?type=release&per_page=30&${qs}`);
          rows = (j.results || []).map(r => ({ id: r.id, title: r.title, artist: '', line: [r.year, r.country, (r.label || [])[0], r.catno, (r.format || []).join(', ')].filter(Boolean).join(' · '), thumb: r.thumb }));
        }
        if (!rows) return;
        status.textContent = rows.length ? (by === 'track' ? `${rows.length} releases with this track` : `${rows.length} releases — selected files: ${paths.length}`) : 'No releases found. Try fewer words or the other source.';
        results.replaceChildren(...rows.map(r => h('button.result' + (by === 'album' && r.tracks && r.tracks === paths.length ? '.match' : ''), { type: 'button', onclick: () => openRelease(src, r.id, r.hint) },
          h('img', { src: r.thumb || '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: ev => ev.target.classList.add('none') }),
          h('div', null, h('div.t1', null, r.title), r.artist ? h('div.t2', null, r.artist) : null, h('div.t3', null, r.line)),
          by === 'album' && r.tracks === paths.length ? h('span.badge.ok', null, 'track count matches') : null)));
      } catch (e) { status.textContent = e.message; }
    }

    function needToken() {
      status.replaceChildren('Discogs search needs a personal access token. ', h('a', { href: '#', onclick: ev => { ev.preventDefault(); settingsDlg(); } }, 'Open settings'));
    }
    async function trackSearch() {
      const t = tTitle.trim(), a = tArtist.trim();
      if (!t) { status.textContent = 'Enter a track title'; return null; }
      const rows = [], seen = new Set();
      if (src === 'mb') {
        const q = [`recording:"${luc(t)}"`]; if (a) q.push(`artist:"${luc(a)}"`);
        const j = await mbGet(`recording?limit=50&query=${encodeURIComponent(q.join(' AND '))}`);
        for (const rec of j.recordings || []) {
          const recArtist = (rec['artist-credit'] || []).map(c => (c.name || (c.artist && c.artist.name) || '') + (c.joinphrase || '')).join('');
          for (const rel of rec.releases || []) {
            if (seen.has(rel.id)) continue; seen.add(rel.id);
            const med = (rel.media || [])[0] || {}, tr = (med.track || med.tracks || [])[0] || {};
            const rg = rel['release-group'] || {};
            rows.push({
              id: rel.id, title: rel.title, artist: (rel['artist-credit'] || []).map(c => c.name || '').join(', ') || recArtist,
              line: [`“${rec.title}”${rec.length ? ' ' + Core.fmtDur(rec.length / 1000) : ''}`, tr.number ? 'track ' + ((rel.media || []).length > 1 || med.position > 1 ? med.position + '-' : '') + tr.number : '',
                rel.date, rel.country, med.format, rg['primary-type'], (rg['secondary-types'] || []).join('/'), rel.status && rel.status !== 'Official' ? rel.status : ''].filter(Boolean).join(' · '),
              thumb: `https://coverartarchive.org/release/${rel.id}/front-250`,
              hint: { rec: rec.id, title: rec.title }, score: rec.score || 0, date: rel.date || '9999',
              rank: ({ Album: 0, EP: 1, Single: 2 }[rg['primary-type']] ?? 3) + ((rg['secondary-types'] || []).length ? 3 : 0) + (rel.status && rel.status !== 'Official' ? 4 : 0)
            });
          }
        }
        // best-matching recordings first, then studio albums before EPs, singles, compilations and live albums, then oldest first
        rows.sort((x, y) => (Math.round(y.score / 10) - Math.round(x.score / 10)) || (x.rank - y.rank) || (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
        return rows.slice(0, 60);
      }
      if (!settings.discogsToken) { needToken(); return null; }
      const qs = ['track=' + encodeURIComponent(t), a && 'artist=' + encodeURIComponent(a)].filter(Boolean).join('&');
      const j = await dgGet(`database/search?type=release&per_page=40&${qs}`);
      return (j.results || []).map(r => ({ id: r.id, title: r.title, artist: '', line: [r.year, r.country, (r.label || [])[0], r.catno, (r.format || []).join(', ')].filter(Boolean).join(' · '), thumb: r.thumb, hint: { title: t } }));
    }

    async function openRelease(which, id, hint) {
      s.body.replaceChildren(h('div.muted.pad', null, 'Loading release…'));
      let data, cover = null, coverThumb = null, link;
      try {
        if (which === 'mb') {
          const j = await mbGet(`release/${id}?inc=artist-credits+labels+recordings+release-groups+media+isrcs`);
          data = Core.mbRelease(j);
          coverThumb = `https://coverartarchive.org/release/${id}/front-250`;
          cover = j['cover-art-archive'] && j['cover-art-archive'].front ? `https://coverartarchive.org/release/${id}/front` : (data.album.mb_releasegroupid ? `https://coverartarchive.org/release-group/${data.album.mb_releasegroupid}/front` : null);
          link = `https://musicbrainz.org/release/${id}`;
        } else {
          const j = await dgGet(`releases/${id}`);
          data = Core.discogsRelease(j);
          const im = (j.images || []).find(i => i.type === 'primary') || (j.images || [])[0];
          if (im) { cover = im.uri; coverThumb = im.uri150 || im.uri; }
          link = j.uri || `https://www.discogs.com/release/${id}`;
        }
      } catch (e) { s.body.replaceChildren(h('div.err.pad', null, e.message)); s.setFoot([btn('Back', searchView)]); return; }
      releaseView(which, data, cover, coverThumb, link, hint);
    }

    function releaseView(which, data, cover, coverThumb, link, hint) {
      const files = paths.map(p => { const e = S().by.get(p) || {}; return { path: p, fields: e.f || {}, duration: e.dur, name: Core.stripExt(Core.baseName(p)).replace(/^\d+[\s.\-_]+/, '') }; });
      const match = Core.matchTracks(files, data.tracks);
      // Found by track search with one file: point it at that track (by recording, else the closest title)
      if (hint && files.length === 1) {
        let ti = hint.rec ? data.tracks.findIndex(t => t.mb_recordingid === hint.rec) : -1;
        if (ti < 0 && hint.title) { let best = 0; data.tracks.forEach((t, i) => { const sc = Core.similarity(hint.title, t.title); if (sc > best) { best = sc; ti = i; } }); if (best < 0.5) ti = -1; }
        if (ti >= 0) match[0] = { ti, score: 1.5 };
      }
      const albumOn = {}; ALBUM_KEYS.forEach(k => (albumOn[k] = !!data.album[k]));
      const trackOn = {}; TRACK_KEYS.forEach(([k]) => (trackOn[k] = true));
      const anyNoArt = paths.some(p => !(S().by.get(p) || {}).art);
      let useCover = !!cover && anyNoArt;
      const tLabel = t => `${data.tracks.some(x => x.disc > 1) ? t.disc + '-' : ''}${String(t.track).padStart(2, '0')}  ${t.title}${t.length ? '  (' + Core.fmtDur(t.length) + ')' : ''}`;
      const albumRows = ALBUM_KEYS.filter(k => data.album[k]).map(k => h('label.ck.arow', null,
        h('input', { type: 'checkbox', checked: albumOn[k], onchange: e => (albumOn[k] = e.target.checked) }),
        h('span.k', null, ID3.FIELD[k].label), h('span.v', null, data.album[k]),
        paths.length && F(paths[0])[k] && F(paths[0])[k] !== data.album[k] ? h('span.was', null, 'was: ' + F(paths[0])[k]) : null));
      const mapRows = files.map((f, i) => {
        const selEl = h('select', { onchange: ev => { match[i].ti = +ev.target.value; match[i].score = 1; dot.className = 'mdot ok'; } },
          h('option', { value: '-1' }, '— skip this file —'), data.tracks.map((t, ti) => h('option', { value: String(ti) }, tLabel(t))));
        selEl.value = String(match[i].ti);
        const dot = h('span.mdot.' + (match[i].ti < 0 ? 'none' : match[i].score >= 1.2 ? 'ok' : match[i].score >= 0.8 ? 'mid' : 'low'));
        return h('div.maprow', null, dot, h('div.mfile', null, h('div.mono.small', null, Core.baseName(f.path)), h('div.muted.small', null, [f.fields.track, f.fields.title].filter(Boolean).join(' · ') || '—')), selEl);
      });
      const unmatched = match.filter(m => m.ti < 0).length;
      s.body.replaceChildren(
        h('div.relhead', null,
          coverThumb ? h('img.relcover', { src: coverThumb, referrerpolicy: 'no-referrer', onerror: ev => ev.target.classList.add('none') }) : null,
          h('div', null, h('div.t1', null, data.album.album), h('div.t2', null, data.album.albumartist), h('div.t3', null, [data.album.year, data.album.country, data.album.label, data.album.catalog, `${data.tracks.length} tracks`].filter(Boolean).join(' · ')),
            h('a.small', { href: '#', onclick: ev => { ev.preventDefault(); openUrl(link); } }, which === 'mb' ? 'Open on MusicBrainz' : 'Open on Discogs'))),
        cover ? h('label.ck.coverck', null, h('input', { type: 'checkbox', checked: useCover, onchange: e => (useCover = e.target.checked) }), ` Embed front cover from ${which === 'mb' ? 'Cover Art Archive' : 'Discogs'}`, anyNoArt ? '' : ' (replaces existing)') : h('div.muted.small', null, 'No cover image on this release.'),
        h('details.sec', { open: true }, h('summary', null, 'Album fields'), h('div.arows', null, albumRows)),
        h('details.sec', { open: false }, h('summary', null, 'Per-track fields'), h('div.chips', null, TRACK_KEYS.map(([k, l]) => h('label.chip.ckchip', null, h('input', { type: 'checkbox', checked: trackOn[k], onchange: e => (trackOn[k] = e.target.checked) }), ' ' + l)))),
        h('div.sec-t', null, 'Match files to tracks', unmatched ? h('span.badge.warn', null, `${unmatched} unmatched`) : null),
        h('div.maplist', null, mapRows));
      s.setFoot([btn('Back', () => { searchView(); run(); }), btn(`Apply to ${paths.length}`, async () => {
        let pic = null;
        if (useCover && cover) {
          try { toast('Downloading cover…'); pic = await Img.fromUrl(cover); } catch (e) { if (!(await confirmBox('Cover download failed', e.message + ' — apply tags without the cover?', 'Apply tags'))) return; }
        }
        const idx = new Map(paths.map((p, i) => [p, i]));
        s.close();
        await App.modifyFiles(paths, (tag, p) => {
          const i = idx.get(p);
          for (const k of ALBUM_KEYS) if (albumOn[k] && data.album[k]) ID3.setField(tag, k, data.album[k]);
          const m = match[i];
          if (m && m.ti >= 0) {
            const t = data.tracks[m.ti];
            if (trackOn.title && t.title) ID3.setField(tag, 'title', t.title);
            if (trackOn.artist && t.artist) ID3.setField(tag, 'artist', t.artist);
            if (trackOn.track && t.track) ID3.setField(tag, 'track', t.tracktotal ? `${t.track}/${t.tracktotal}` : String(t.track));
            if (trackOn.disc && t.disc) ID3.setField(tag, 'disc', t.disctotal ? `${t.disc}/${t.disctotal}` : String(t.disc));
            if (trackOn.discsubtitle && t.discsubtitle) ID3.setField(tag, 'discsubtitle', t.discsubtitle);
            ['isrc', 'mb_trackid', 'mb_recordingid', 'mb_artistid'].forEach(k => { if (trackOn[k] && t[k]) ID3.setField(tag, k, t[k]); });
          }
          if (pic) ID3.setPicture(tag, pic);
        }, `${which === 'mb' ? 'MusicBrainz' : 'Discogs'}: ${data.album.album} (${paths.length} files)`);
        if (S().ed) App.openEditor(S().ed.paths);
      }, { cls: 'primary', icon: 'check' })]);
    }

    searchView();
    if (album || artist) run();
  }

  // ---------- HISTORY ----------
  function history() {
    const J = App.Journal;
    const ago = t => { const s = (Date.now() - t) / 1000; return s < 60 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : new Date(t).toLocaleString(); };
    const list = h('div.hist');
    const draw = () => list.replaceChildren(...(J.list.length ? J.list.map(b => h('div.hitem' + (b.undone ? '.undone' : ''), null,
      h('div', null, h('div.t1', null, b.label), h('div.t2', null, `${ago(b.time)} · ${b.ops.length} change${b.ops.length > 1 ? 's' : ''}${b.undone ? ' · undone' : ''}`)),
      b.undone ? null : btn('Undo', async () => {
        const newer = J.list.filter(x => x.time > b.time && !x.undone);
        const msg = newer.length ? `${newer.length} newer change${newer.length > 1 ? 's' : ''} will stay in place; undoing an older one may overwrite later edits to the same files.` : 'Restore the files to how they were before this change?';
        if (!(await confirmBox('Undo “' + b.label + '”?', msg, 'Undo'))) return;
        s.close(); await J.undo(b);
      }, { icon: 'undo', cls: 'small' }))) : [h('div.muted.pad', null, 'No changes yet. Every save, rename and lookup is recorded here so it can be undone.')]));
    draw();
    const s = sheet('History', [h('p.muted.small', null, 'The last 40 operations are kept. Tag edits are undone from a backup of the original tag; renames are moved back; copies are deleted.'), list], [
      btn('Clear history', async () => {
        if (!(await confirmBox('Clear history?', 'Undo will no longer be possible for past changes.', 'Clear', true))) return;
        await UI.DB.clear('journal'); J.list = []; Native.call('purgeBackups', { keep: [] }).catch(() => {}); draw();
      }, { cls: 'ghost' }),
      btn('Close', () => s.close(), { cls: 'primary' })]);
  }

  // ---------- SETTINGS ----------
  function settingsDlg() {
    const st = settings;
    const sel = (k, opts) => { const s = h('select', { onchange: e => { st[k] = isNaN(+e.target.value) || e.target.value === '' ? e.target.value : +e.target.value; saveSettings(); } }, opts.map(([v, l]) => h('option', { value: String(v) }, l))); s.value = String(st[k]); return s; };
    const txt = (k, ph) => h('input', { type: 'text', value: st[k] || '', placeholder: ph || '', spellcheck: 'false', autocapitalize: 'off', oninput: e => { st[k] = e.target.value; saveSettings(); } });
    const s = sheet('Settings', [
      h('div.sec-t', null, 'Online lookups'),
      field('Discogs personal access token', h('input', { type: 'text', value: st.discogsToken, placeholder: 'Paste token', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', oninput: e => { st.discogsToken = e.target.value.trim(); saveSettings(); } }),
        h('span', null, 'Needed for Discogs search. Create one free at discogs.com → Settings → Developers. ', h('a', { href: '#', onclick: ev => { ev.preventDefault(); openUrl('https://www.discogs.com/settings/developers'); } }, 'Open'))),
      h('div.sec-t', null, 'Saving tags'),
      field('ID3v1 tag', sel('v1mode', [['update', 'Update if the file has one'], ['always', 'Always write one'], ['keep', 'Leave untouched'], ['strip', 'Remove it']])),
      field('Padding after tag', sel('padding', [[0, 'None'], [1024, '1 KB'], [2048, '2 KB (recommended)'], [8192, '8 KB']]), 'Spare space lets future edits be written in place, which is much faster.'),
      field('Artwork size when embedding', sel('artMax', [[0, 'Keep original'], [600, 'Max 600 px'], [800, 'Max 800 px'], [1000, 'Max 1000 px'], [1200, 'Max 1200 px'], [1500, 'Max 1500 px']])),
      field('JPEG quality for resized artwork', sel('artQuality', [[0.8, '80%'], [0.85, '85%'], [0.9, '90%'], [0.95, '95%']])),
      field('Cover file name (Save to folder)', txt('saveArtName', 'cover.jpg')),
      h('div.sec-t', null, 'Renaming'),
      field('Pad track numbers to', sel('trackPad', [[0, 'No padding'], [2, '2 digits (01)'], [3, '3 digits (001)']])),
      field('Pad disc numbers', sel('discPad', [['auto', 'Auto — only for sets of 10+ discs (01–12)'], [0, 'Never (1, 2, 3)'], [2, 'Always 2 digits (01, 02)']])),
      field('Replace / in values with', sel('slash', [['-', '-  (AC-DC)'], ['_', '_  (AC_DC)'], ['', 'nothing (ACDC)'], [' ', 'space']])),
      field('Replace : in values with', sel('colon', [[' -', '" -"  (Title - Subtitle)'], ['', 'nothing'], ['_', '_']])),
      h('div.sec-t', null, 'Archive'),
      field('Status options (comma separated)', h('input', { type: 'text', value: st.statuses.join(', '), onchange: e => { st.statuses = e.target.value.split(',').map(x => x.trim()).filter(Boolean); saveSettings(); App.refillFilters && App.refillFilters(); } })),
      h('label.ck', null, h('input', { type: 'checkbox', checked: st.skipHidden, onchange: e => { st.skipHidden = e.target.checked; saveSettings(); } }), ' Skip hidden folders (starting with .) when scanning'),
      h('div.sec-t', null, 'Library cache'),
      h('div.row-btns', null,
        btn('Re-read every file', () => { s.close(); App.scan({ full: true }); }, { icon: 'refresh', cls: 'small' }),
        btn('Clear thumbnail cache', async () => { await UI.DB.clear('thumbs'); toast('Thumbnails cleared'); }, { cls: 'small ghost' })),
      h('p.muted.small', null, 'TagForge 1.6 · writes ID3v2.3 · tags are read from a local cache and only changed files are re-read on rescan.')
    ], [btn('Done', () => s.close(), { cls: 'primary' })]);
  }


  // ---------- CONVERT FLAC / M4A -> MP3 (LAME VBR) ----------
  // Vorbis / iTunes keys -> TagForge fields (keys compared without spaces, underscores or case)
  const CONV_MAP = {
    TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', ALBUMARTIST: 'albumartist', DATE: 'year', YEAR: 'year', GENRE: 'genre', COMPOSER: 'composer',
    COMMENT: 'comment', DESCRIPTION: 'comment', SUBTITLE: 'subtitle', REMIXER: 'remixer', MIXARTIST: 'remixer', GROUPING: 'grouping',
    LABEL: 'label', ORGANIZATION: 'label', PUBLISHER: 'label', CATALOGNUMBER: 'catalog', BARCODE: 'barcode', UPC: 'barcode',
    RELEASECOUNTRY: 'country', RELEASETYPE: 'releasetype', MUSICBRAINZALBUMTYPE: 'releasetype', MUSICBRAINZALBUMRELEASECOUNTRY: 'country', MEDIA: 'media', DISCSUBTITLE: 'discsubtitle', SETSUBTITLE: 'discsubtitle',
    COMPILATION: 'compilation', ORIGINALYEAR: 'origyear', ORIGINALDATE: 'origyear', BPM: 'bpm', INITIALKEY: 'key', KEY: 'key', MOOD: 'mood',
    ISRC: 'isrc', LANGUAGE: 'language', CONDUCTOR: 'conductor', LYRICIST: 'lyricist', COPYRIGHT: 'copyright', ENCODEDBY: 'encodedby',
    LYRICS: 'lyrics', UNSYNCEDLYRICS: 'lyrics', ARTISTSORT: 'sortartist', ALBUMARTISTSORT: 'sortalbumartist', ALBUMSORT: 'sortalbum', TITLESORT: 'sorttitle',
    MUSICBRAINZALBUMID: 'mb_albumid', MUSICBRAINZRELEASEGROUPID: 'mb_releasegroupid', MUSICBRAINZRELEASETRACKID: 'mb_trackid',
    MUSICBRAINZTRACKID: 'mb_recordingid', MUSICBRAINZRECORDINGID: 'mb_recordingid', MUSICBRAINZARTISTID: 'mb_artistid', MUSICBRAINZALBUMARTISTID: 'mb_albumartistid',
    DISCOGSRELEASEID: 'discogs_release', ARCHIVESTATUS: 'status', ARCHIVENOTE: 'note'
  };
  const CONV_SKIP = /^(REPLAYGAIN.*|R128.*|ENCODER|ENCODERSETTINGS|ENCODING|ITUNSMPB|ITUNNORM|ITUNESCDDB.*|TRACKTOTAL|TOTALTRACKS|DISCTOTAL|TOTALDISCS|TRACKNUMBER|DISCNUMBER|LENGTH|WAVEFORMATEXTENSIBLECHANNELMASK|CUESHEET|LOG|ACCURATERIP.*)$/;
  const normKey = k => String(k).toUpperCase().replace(/[^A-Z0-9]/g, '');

  function convTag(src) {
    const t = ID3.emptyTag();
    const pairs = src.pairs || [];
    const val = k => { const p = pairs.find(x => normKey(x[0]) === k); return p ? p[1] : ''; };
    // track / disc with optional totals in separate keys
    const num = (nk, tk1, tk2) => { let v = val(nk); if (v && !v.includes('/')) { const t2 = val(tk1) || val(tk2); if (t2) v = `${v}/${t2}`; } return v; };
    const track = num('TRACKNUMBER', 'TRACKTOTAL', 'TOTALTRACKS'), disc = num('DISCNUMBER', 'DISCTOTAL', 'TOTALDISCS');
    if (track) ID3.setField(t, 'track', track);
    if (disc) ID3.setField(t, 'disc', disc);
    const seen = new Set();
    for (const [k0, v] of pairs) {
      if (v == null || v === '') continue;
      const k = normKey(k0);
      if (CONV_SKIP.test(k)) continue;
      const f = CONV_MAP[k];
      if (f) {
        if (seen.has(f)) { // repeated Vorbis fields (e.g. two ARTIST lines) join like most taggers
          if (['artist', 'composer', 'genre', 'albumartist', 'lyricist', 'conductor', 'remixer'].includes(f)) ID3.setField(t, f, ID3.getField(t, f) + '; ' + v);
          continue;
        }
        seen.add(f);
        ID3.setField(t, f, f === 'origyear' ? String(v).slice(0, 4) : v);
      } else if (!ID3.getTXXX(t, k0)) ID3.setTXXX(t, k0, v); // keep anything else as a custom field
    }
    const pics = src.pics || [];
    pics.forEach((p, i) => {
      let type = p.type;
      if (pics.length === 1 && (type === 0 || type == null)) type = 3; // a lone "Other" picture is the cover
      ID3.setPicture(t, { mime: p.mime, picType: type, desc: p.desc || '', data: Native.b64ToBytes(p.data) });
    });
    return t;
  }

  async function convert() {
    const st = { dir: settings.convDir || settings.root || '', recursive: settings.convRecursive !== false, dest: settings.convDest || 'beside', out: settings.convOut || '', q: settings.convQ != null ? settings.convQ : 0, files: [], exists: [] };
    const dirL = h('span.mono.grow');
    const outL = h('span.mono.grow');
    const outRow = h('div.baserow', null, h('span.lbl', null, 'Into'), outL, btn('Choose', async () => { const p = await UI.pickFolder('Save MP3s into', st.out || st.dir); if (p) { st.out = p; await load(); } }, { icon: 'folder', cls: 'small' }));
    const list = h('div.preview');
    const summary = h('div.psum');
    const target = p => {
      const base = Core.baseName(p).replace(/\.[^.]+$/, '') + '.mp3';
      if (st.dest === 'beside' || !st.out) return Core.dirName(p) + '/' + base;
      const rel = Core.dirName(p).slice(st.dir.length).replace(/^\/+/, '');
      return st.out + (rel ? '/' + rel : '') + '/' + base;
    };
    async function load() {
      dirL.textContent = st.dir || 'Choose a folder';
      outL.textContent = st.out || 'Choose a folder';
      outRow.hidden = st.dest !== 'folder';
      if (!st.dir) { list.replaceChildren(h('div.muted.pad', null, 'Choose the folder that holds your FLAC or M4A files.')); return draw(); }
      list.replaceChildren(h('div.muted.pad', null, 'Looking…'));
      try { st.files = await Native.call('listAudio', { path: st.dir, recursive: st.recursive, skipHidden: settings.skipHidden }); }
      catch (e) { list.replaceChildren(h('div.err.pad', null, e.message)); st.files = []; return draw(); }
      st.exists = st.files.length ? await Native.call('exists', { paths: st.files.map(f => target(f[0])) }) : [];
      draw();
    }
    function draw() {
      const todo = st.files.filter((f, i) => !st.exists[i]);
      const flac = st.files.filter(f => /\.flac$/i.test(f[0])).length;
      summary.textContent = st.files.length ? `${st.files.length} file${st.files.length > 1 ? 's' : ''} (${flac} FLAC, ${st.files.length - flac} M4A/AAC)` + (todo.length < st.files.length ? ` · ${st.files.length - todo.length} already converted, skipped` : '') : '';
      if (st.dir) list.replaceChildren(...(st.files.length ? st.files.slice(0, 400).map((f, i) => h('div.pv' + (st.exists[i] ? '.skip' : '.ok'), null,
        h('div.old.mono', null, f[0].slice(st.dir.length + 1) || Core.baseName(f[0])),
        h('div.new.mono', null, st.exists[i] ? 'MP3 already there — skipped' : '→ ' + (st.dest === 'beside' ? Core.baseName(target(f[0])) : target(f[0]))))) : [h('div.muted.pad', null, 'No FLAC or M4A files in this folder' + (st.recursive ? ' or its subfolders.' : '.'))]));
      s.setFoot([btn('Cancel', () => s.close()), btn(`Convert ${todo.length}`, () => run(todo), { cls: 'primary', icon: 'convert', disabled: !todo.length || (st.dest === 'folder' && !st.out) })]);
    }
    async function run(todo) {
      Object.assign(settings, { convDir: st.dir, convRecursive: st.recursive, convDest: st.dest, convOut: st.out, convQ: st.q }); saveSettings();
      s.close();
      const pr = UI.progress('Converting', todo.length);
      const fails = [], made = [];
      let cur = 0;
      window.Conv = { _progress: f => pr.set(cur + Math.min(0.999, f), `Converting ${Core.baseName(todo[cur][0])}`) };
      const t0 = Date.now();
      for (cur = 0; cur < todo.length; cur++) {
        if (pr.cancelled) break;
        const src = todo[cur][0];
        pr.set(cur, `Converting ${Core.baseName(src)}`);
        try {
          const tags = await Native.call('sourceTags', { path: src });
          const bytes = ID3.build(convTag(tags), { padding: settings.padding });
          const r = await Native.call('convert', { path: src, out: target(src), tag: Native.bytesToB64(bytes), quality: st.q });
          made.push(r.out);
        } catch (e) {
          if (/Stopped/.test(e.message)) break;
          fails.push(`${Core.baseName(src)}: ${e.message}`);
        }
      }
      window.Conv = null;
      pr.done();
      const secs = Math.round((Date.now() - t0) / 1000);
      // pick up new MP3s that are inside the scanned music folder
      const inRoot = made.filter(p => settings.root && p.startsWith(settings.root + '/'));
      if (inRoot.length) await App.readMany(inRoot, 'Reading new MP3s');
      if (fails.length) sheet(`${fails.length} file${fails.length > 1 ? 's' : ''} not converted`, [h('p.muted', null, `${made.length} converted. These failed:`), h('div.errlist', null, fails.map(f => h('div.mono.small', null, f)))], [btn('OK', () => UI.topSheet().close(), { cls: 'primary' })]);
      else toast(`Converted ${made.length} file${made.length === 1 ? '' : 's'} in ${secs >= 60 ? Math.floor(secs / 60) + ' min ' : ''}${secs % 60} s`, 'ok', 5000);
    }
    const qSel = h('select', { onchange: ev => { st.q = +ev.target.value; } }, [[0, 'V0 — best (~245 kbps)'], [1, 'V1 (~225 kbps)'], [2, 'V2 (~190 kbps)']].map(([v, l]) => h('option', { value: String(v) }, l)));
    qSel.value = String(st.q);
    const s = sheet('Convert to MP3', [
      h('p.muted.small', null, 'Converts FLAC and M4A (AAC / ALAC) files to VBR MP3 with LAME. Tags and artwork are copied into ID3v2.3, and each MP3 gets a LAME header for gapless playback. The originals are not changed.'),
      h('div.baserow', null, h('span.lbl', null, 'From'), dirL, btn('Choose', async () => { const p = await UI.pickFolder('Folder with FLAC / M4A files', st.dir || settings.root); if (p) { st.dir = p; await load(); } }, { icon: 'folder', cls: 'small' })),
      h('label.ck', null, h('input', { type: 'checkbox', checked: st.recursive, onchange: ev => { st.recursive = ev.target.checked; load(); } }), ' Include subfolders'),
      field('Save the MP3s', seg([['beside', 'Next to each original'], ['folder', 'In another folder']], st.dest, v => { st.dest = v; load(); })),
      outRow,
      field('Quality', qSel, 'V0 matches the lame -V 0 preset.'),
      h('div.sec-t', null, 'Files ', summary), list
    ], [], { wide: true });
    load();
  }

  window.Dialogs = { convert, folderPicker, embedFolderArt, rename, folders, fromFilename, flag, tools, selMenu, artwork, artFromUrl, lookup, history, settings: settingsDlg };
})();
