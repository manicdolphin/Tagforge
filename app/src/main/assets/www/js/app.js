/* TagForge main: library scan, list, editor, write engine, journal */
(function () {
  'use strict';
  const { h, $, $$, icon, btn, toast, sheet, confirmBox, progress, settings, saveSettings, DB } = UI;
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const S = {
    by: new Map(),      // all cached entries by path
    files: [],          // entries under current root
    rows: [],           // rendered rows
    sel: new Set(),
    selMode: false,
    ed: null,           // editor state
    session: new Set(), // edited this session
    q: '',
    collapsed: new Set()
  };
  window.S = S;

  // ---------- entries ----------
  function compact(f) { const o = {}; for (const k in f) if (f[k]) o[k] = f[k]; return o; }
  function entryFrom(info) {
    const tag = info.tag || (info.v1 ? ID3.fromV1(info.v1) : null);
    const a = info.audio || {};
    return {
      p: info.path, size: info.size, mtime: info.mtime,
      f: compact(ID3.toFields(tag)),
      art: info.artCount > 0 || (tag ? ID3.pictures(tag).length > 0 : false),
      dur: a.duration || 0, kbps: a.kbps || 0, vbr: !!a.vbr, sr: a.sampleRate || 0, ch: a.channels || '', enc: a.encoder || '',
      ver: info.tag ? info.tag.version : 0, v1: !!info.v1present
    };
  }
  const name = e => Core.baseName(e.p);
  const dir = e => Core.dirName(e.p);

  function setFiles() {
    const root = settings.root;
    S.files = [];
    if (root) S.by.forEach(e => { if (e.p.startsWith(root + '/')) S.files.push(e); });
  }

  // ---------- scanning ----------
  async function scan(opts) {
    opts = opts || {};
    const root = settings.root;
    if (!root) return;
    const pr = progress('Finding MP3 files…', 0);
    let list;
    try { list = await Native.call('scan', { path: root, skipHidden: settings.skipHidden }); }
    catch (e) { pr.done(); toast(e.message, 'err', 5000); return; }
    pr.done();
    const seen = new Set();
    const todo = [];
    for (const [p, size, mtime] of list) {
      seen.add(p);
      const e = S.by.get(p);
      if (opts.full || !e || e.size !== size || e.mtime !== mtime || e.err) todo.push(p);
    }
    const gone = [];
    S.by.forEach(e => { if (e.p.startsWith(root + '/') && !seen.has(e.p)) gone.push(e.p); });
    gone.forEach(p => { S.by.delete(p); S.sel.delete(p); });
    if (gone.length) DB.delMany('files', gone);
    setFiles(); refresh();
    if (todo.length) await readMany(todo, 'Reading tags');
    else if (!opts.quiet) toast(`${S.files.length.toLocaleString()} files up to date`);
  }

  async function readMany(paths, label) {
    const pr = progress(label, paths.length);
    let done = 0, idx = 0, buf = [];
    let last = performance.now();
    const worker = async () => {
      while (idx < paths.length && !pr.cancelled) {
        const p = paths[idx++];
        let e;
        try { e = entryFrom(await Native.readFile(p, false)); }
        catch (err) { const old = S.by.get(p) || {}; e = { p, size: old.size || 0, mtime: old.mtime || 0, f: old.f || {}, err: String(err.message || err) }; }
        S.by.set(p, e); buf.push(e); done++;
        if (buf.length >= 250) { DB.putMany('files', buf); buf = []; }
        const now = performance.now();
        if (now - last > 400) { last = now; pr.set(done); setFiles(); refresh(); }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (buf.length) await DB.putMany('files', buf);
    pr.done();
    setFiles(); refresh();
    if (pr.cancelled) toast(`Stopped — ${done.toLocaleString()} files read`);
  }

  // ---------- filters / sorting ----------
  function filters() {
    return [['all', 'All files'], ['noart', 'Missing artwork'], ['noalbumartist', 'Missing album artist'], ['noyear', 'Missing year'],
      ['nogenre', 'Missing genre'], ['notrack', 'Missing track number'], ['notitle', 'Missing title or artist'], ['flagged', 'Any archive status'],
      ['unflagged', 'No archive status'], ...settings.statuses.map(s => ['st:' + s, 'Status: ' + s]),
      ['oldver', 'Not ID3v2.3'], ['v1', 'Has ID3v1 tag'], ['session', 'Edited this session'], ['err', 'Unreadable files']];
  }
  const SORTS = [['album', 'Album (grouped)'], ['folder', 'Folder (grouped)'], ['artist', 'Artist'], ['title', 'Title'], ['path', 'File name'], ['mtime', 'Recently modified'], ['year', 'Year']];

  function passes(e, flt) {
    const f = e.f || {};
    switch (flt) {
      case 'noart': return !e.art;
      case 'noalbumartist': return !f.albumartist;
      case 'noyear': return !f.year;
      case 'nogenre': return !f.genre;
      case 'notrack': return !f.track;
      case 'notitle': return !f.title || !f.artist;
      case 'flagged': return !!f.status;
      case 'unflagged': return !f.status;
      case 'oldver': return e.ver !== 3;
      case 'v1': return e.v1;
      case 'session': return S.session.has(e.p);
      case 'err': return !!e.err;
      default: if (flt && flt.startsWith('st:')) return (f.status || '').toLowerCase() === flt.slice(3).toLowerCase();
    }
    return true;
  }
  function matchesQ(e, words) {
    if (!words.length) return true;
    const f = e.f || {};
    const hay = ((f.title || '') + '\n' + (f.artist || '') + '\n' + (f.album || '') + '\n' + (f.albumartist || '') + '\n' + name(e) + '\n' + (f.genre || '') + '\n' + (f.year || '') + '\n' + (f.status || '')).toLowerCase();
    return words.every(w => hay.includes(w));
  }
  const num = v => parseInt(Core.splitNum(v).n, 10) || 0;
  const albumKey = e => { const f = e.f || {}; return f.album ? (f.albumartist || f.artist || '') + '\u0001' + f.album : 'dir:' + dir(e); };

  function buildRows() {
    const words = S.q.toLowerCase().split(/\s+/).filter(Boolean);
    const flt = settings.filter;
    const list = S.files.filter(e => passes(e, flt) && matchesQ(e, words));
    const sort = settings.sort;
    const F = e => e.f || {};
    const cmpAlbum = (a, b) => coll.compare(F(a).albumartist || F(a).artist || '', F(b).albumartist || F(b).artist || '') || coll.compare(F(a).album || '', F(b).album || '') ||
      (num(F(a).disc) - num(F(b).disc)) || (num(F(a).track) - num(F(b).track)) || coll.compare(name(a), name(b));
    const cmp = {
      album: (a, b) => { const ka = F(a).album ? 0 : 1, kb = F(b).album ? 0 : 1; return ka - kb || (ka ? coll.compare(a.p, b.p) : cmpAlbum(a, b)); },
      folder: (a, b) => coll.compare(dir(a), dir(b)) || (num(F(a).disc) - num(F(b).disc)) || (num(F(a).track) - num(F(b).track)) || coll.compare(name(a), name(b)),
      artist: (a, b) => coll.compare(F(a).artist || '', F(b).artist || '') || coll.compare(F(a).title || '', F(b).title || ''),
      title: (a, b) => coll.compare(F(a).title || name(a), F(b).title || name(b)),
      path: (a, b) => coll.compare(name(a), name(b)),
      mtime: (a, b) => b.mtime - a.mtime,
      year: (a, b) => coll.compare(F(a).year || '9999', F(b).year || '9999') || cmpAlbum(a, b)
    }[sort] || cmpAlbum;
    list.sort(cmp);
    const rows = [];
    if (sort === 'album' || sort === 'folder') {
      let cur = null;
      for (const e of list) {
        const k = sort === 'album' ? albumKey(e) : 'dir:' + dir(e);
        if (!cur || cur.key !== k) {
          cur = { t: 'h', key: k, items: [], first: e };
          rows.push(cur);
        }
        cur.items.push(e);
        if (!S.collapsed.has(k)) rows.push({ t: 'f', e, g: cur });
      }
    } else for (const e of list) rows.push({ t: 'f', e });
    S.rows = rows;
    S.visible = list;
    const groups = rows.filter(r => r.t === 'h').length;
    $('#count').textContent = `${list.length.toLocaleString()} of ${S.files.length.toLocaleString()} files` + (groups ? ` · ${groups.toLocaleString()} ${sort === 'album' ? 'albums' : 'folders'}` : '');
  }

  // ---------- virtual list ----------
  const RH = 64;
  let renderQueued = false;
  function refresh() { buildRows(); renderList(); updateSelBar(); }
  function renderList() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; drawList(); });
  }
  function drawList() {
    const list = $('#list');
    $('#spacer').style.height = S.rows.length * RH + 'px';
    const top = list.scrollTop, hh = list.clientHeight || 800;
    const a = Math.max(0, Math.floor(top / RH) - 6), b = Math.min(S.rows.length, Math.ceil((top + hh) / RH) + 6);
    const out = [];
    for (let i = a; i < b; i++) out.push(rowEl(S.rows[i], i));
    $('#rows').replaceChildren(...out);
    const empty = $('#empty');
    if (empty) empty.hidden = S.rows.length > 0 || !settings.root;
  }

  function thumbImg(e) {
    const img = h('img.th', { alt: '', loading: 'lazy' });
    if (e && e.art) wantThumb(e, img); else img.classList.add('none');
    return img;
  }
  function rowEl(r, i) {
    const style = `top:${i * RH}px`;
    if (r.t === 'h') {
      const items = r.items;
      const selN = items.reduce((n, e) => n + (S.sel.has(e.p) ? 1 : 0), 0);
      const f = r.first.f || {};
      const withArt = items.find(e => e.art);
      const yr = (f.year || '').slice(0, 4);
      const isDir = r.key.startsWith('dir:');
      return h('div.row.hdr' + (selN === items.length ? '.sel' : ''), { style, 'data-i': i },
        h('div.thumb', null, thumbImg(withArt), S.selMode ? h('span.selck' + (selN === items.length ? '.on' : selN ? '.part' : ''), null, icon('check')) : null),
        h('div.meta', null,
          h('div.t1', null, isDir ? Core.baseName(r.key.slice(4)) || '/' : f.album),
          h('div.t2', null, isDir ? r.key.slice(4).replace(settings.root, '…') : [f.albumartist || f.artist || 'Unknown artist', yr].filter(Boolean).join(' · '))),
        h('div.side', null, h('div.n', null, `${items.length} track${items.length > 1 ? 's' : ''}`),
          h('button.icon-btn.fold', { type: 'button', 'data-fold': r.key, title: 'Collapse' }, icon('chevron', S.collapsed.has(r.key) ? '' : 'down'))));
    }
    const e = r.e, f = e.f || {};
    const sel = S.sel.has(e.p);
    const cur = S.ed && S.ed.paths.length === 1 && S.ed.paths[0] === e.p;
    const grouped = !!r.g;
    return h('div.row' + (sel ? '.sel' : '') + (cur ? '.cur' : '') + (grouped ? '.in' : ''), { style, 'data-i': i },
      grouped ? h('div.tno', null, S.selMode ? h('span.selck' + (sel ? '.on' : ''), null, icon('check')) : (Core.splitNum(f.track).n || '–')) :
        h('div.thumb', null, thumbImg(e), S.selMode ? h('span.selck' + (sel ? '.on' : ''), null, icon('check')) : null),
      h('div.meta', null,
        h('div.t1', null, f.title || h('span.fn', null, name(e))),
        h('div.t2', null, grouped ? (f.artist !== (r.g.first.f || {}).albumartist ? f.artist || '' : name(e)) : [f.artist, f.album].filter(Boolean).join(' — ') || name(e))),
      h('div.side', null,
        h('div.n', null, Core.fmtDur(e.dur)),
        h('div.badges', null,
          e.err ? h('span.badge.err', null, 'error') : null,
          f.status ? h('span.badge.st', { 'data-st': f.status.toLowerCase() }, f.status) : null,
          !e.art && !grouped ? h('span.badge.dim', null, 'no art') : null,
          S.session.has(e.p) ? h('span.dot', { title: 'Edited this session' }) : null)));
  }

  // thumbnails
  const thumbMem = new Map();
  const thumbQ = [];
  let thumbBusy = 0;
  function wantThumb(e, img) {
    const k = e.p + '|' + e.mtime;
    img.dataset.k = k;
    const m = thumbMem.get(k);
    if (m) { if (m === 'none') img.classList.add('none'); else img.src = m; return; }
    thumbQ.push(e);
    schedulePump();
  }
  // rows are inserted after they're built, so look for their images on the next frame
  let pumpT = null;
  function schedulePump() { if (!pumpT) pumpT = requestAnimationFrame(() => { pumpT = null; pumpThumbs(); }); }
  function pumpThumbs() {
    while (thumbBusy < 3 && thumbQ.length) {
      const e = thumbQ.pop();
      const k = e.p + '|' + e.mtime;
      if (thumbMem.has(k)) { applyThumb(k); continue; }
      if (!document.querySelector(`img[data-k="${CSS.escape(k)}"]`)) continue;
      thumbBusy++;
      makeThumb(e, k).catch(() => thumbMem.set(k, 'none')).finally(() => { thumbBusy--; applyThumb(k); pumpThumbs(); });
    }
    if (thumbQ.length > 400) thumbQ.splice(0, thumbQ.length - 200);
  }
  async function makeThumb(e, k) {
    let url = await DB.get('thumbs', k);
    if (!url) {
      const info = await Native.readFile(e.p, true);
      const pic = info.tag && ID3.frontPicture(info.tag);
      url = pic ? await Img.toDataURL(pic.data, pic.mime, 128, 0.8) : 'none';
      DB.put('thumbs', url, k);
    }
    if (thumbMem.size > 1500) thumbMem.delete(thumbMem.keys().next().value);
    thumbMem.set(k, url);
  }
  function applyThumb(k) {
    const url = thumbMem.get(k);
    $$(`img[data-k="${CSS.escape(k)}"]`).forEach(i => { if (url && url !== 'none') { i.src = url; i.classList.remove('none'); } else i.classList.add('none'); });
  }

  // ---------- list interaction ----------
  let pressT = null, pressed = false, pressX = 0, pressY = 0;
  function setupList() {
    const list = $('#list');
    list.addEventListener('scroll', renderList, { passive: true });
    window.addEventListener('resize', () => { renderList(); layoutMode(); });
    const rows = $('#rows');
    rows.addEventListener('pointerdown', ev => {
      const row = ev.target.closest('.row');
      if (!row) return;
      pressed = false; pressX = ev.clientX; pressY = ev.clientY;
      clearTimeout(pressT);
      pressT = setTimeout(() => {
        pressed = true;
        const r = S.rows[+row.dataset.i];
        if (!r) return;
        S.selMode = true;
        toggleRow(r);
        if (navigator.vibrate) navigator.vibrate(15);
      }, 480);
    });
    rows.addEventListener('pointermove', ev => { if (Math.abs(ev.clientX - pressX) + Math.abs(ev.clientY - pressY) > 12) clearTimeout(pressT); });
    rows.addEventListener('pointerup', () => clearTimeout(pressT));
    rows.addEventListener('pointercancel', () => clearTimeout(pressT));
    rows.addEventListener('contextmenu', ev => ev.preventDefault());
    rows.addEventListener('click', ev => {
      if (pressed) { pressed = false; return; }
      const fold = ev.target.closest('[data-fold]');
      if (fold) { const k = fold.dataset.fold; S.collapsed.has(k) ? S.collapsed.delete(k) : S.collapsed.add(k); refresh(); return; }
      const row = ev.target.closest('.row');
      if (!row) return;
      const r = S.rows[+row.dataset.i];
      if (!r) return;
      const onCk = ev.target.closest('.thumb,.tno');
      if (S.selMode || (onCk && ev.shiftKey)) { toggleRow(r); return; }
      if (r.t === 'h') { S.sel = new Set(r.items.map(e => e.p)); renderList(); updateSelBar(); openEditor(r.items.map(e => e.p)); return; }
      S.sel.clear();
      openEditor([r.e.p]);
      renderList(); updateSelBar();
    });
  }
  function toggleRow(r) {
    if (r.t === 'h') {
      const all = r.items.every(e => S.sel.has(e.p));
      r.items.forEach(e => (all ? S.sel.delete(e.p) : S.sel.add(e.p)));
    } else S.sel.has(r.e.p) ? S.sel.delete(r.e.p) : S.sel.add(r.e.p);
    renderList(); updateSelBar();
    followSel();
  }
  // in selection mode on a wide screen, keep the editor in step with the selection
  let followT;
  function followSel() {
    clearTimeout(followT);
    if (!wide() || !S.ed || anyDirty()) return;
    followT = setTimeout(() => { if (S.sel.size) openEditor(orderedSel()); else closeEditor(); }, 250);
  }
  function selectedPaths() { return S.sel.size ? (S.visible || S.files).filter(e => S.sel.has(e.p)).map(e => e.p).concat([...S.sel].filter(p => !(S.visible || []).some(e => e.p === p))) : []; }
  function orderedSel() {
    // selection in current list order
    const order = new Map((S.visible || S.files).map((e, i) => [e.p, i]));
    return [...S.sel].sort((a, b) => (order.has(a) ? order.get(a) : 1e9) - (order.has(b) ? order.get(b) : 1e9));
  }

  function updateSelBar() {
    const bar = $('#selbar');
    const n = S.sel.size;
    bar.hidden = !S.selMode;
    document.body.classList.toggle('selmode', S.selMode);
    $('#selcount').textContent = n ? `${n.toLocaleString()} selected` : 'Tap to select';
    $$('#selbar [data-need]').forEach(b => (b.disabled = !n));
  }
  function exitSel() { S.selMode = false; S.sel.clear(); renderList(); updateSelBar(); }

  // ---------- layout ----------
  const wide = () => window.innerWidth >= 700;
  function layoutMode() { document.body.classList.toggle('wide', wide()); }
  function showEditorPane(show) { $('#editorPane').classList.toggle('open', !!show); }

  // ---------- editor ----------
  function agg(paths, k) {
    let v = null, mixed = false;
    const vals = new Set();
    for (const p of paths) {
      const e = S.by.get(p);
      const x = (e && e.f && e.f[k]) || '';
      if (vals.size < 25) vals.add(x);
      if (v === null) v = x; else if (v !== x) mixed = true;
    }
    return { value: mixed ? '' : (v || ''), mixed, values: [...vals].filter(Boolean) };
  }

  async function openEditor(paths, keepOpen) {
    paths = paths.filter(p => S.by.has(p));
    if (!paths.length) { closeEditor(); return; }
    const prevOpen = S.ed ? S.ed.open : {};
    S.ed = { paths, single: paths.length === 1, vals: {}, dirty: new Set(), pics: null, picsDirty: false, picOp: null, custom: null, customDirty: false, info: null, tag: null, open: prevOpen || {} };
    showEditorPane(true);
    renderEditor();
    if (S.ed.single) {
      const ed = S.ed;
      try {
        const info = await Native.readFile(paths[0], true);
        if (S.ed !== ed) return;
        ed.info = info;
        ed.tag = info.tag || (info.v1 ? ID3.fromV1(info.v1) : ID3.emptyTag());
        ed.pics = ID3.pictures(ed.tag).map(p => Object.assign({}, p));
        ed.custom = ID3.customTXXX(ed.tag);
        // refresh cache if it drifted
        const ne = entryFrom(info), oe = S.by.get(paths[0]);
        if (!oe || oe.mtime !== ne.mtime || oe.size !== ne.size || JSON.stringify(oe.f) !== JSON.stringify(ne.f)) { S.by.set(ne.p, ne); DB.put('files', ne); setFiles(); refresh(); }
        renderEditor();
      } catch (e) { toast(e.message, 'err', 5000); }
    }
    renderList();
  }
  function closeEditor() {
    S.ed = null;
    showEditorPane(false);
    renderEditor();
    renderList();
  }
  function edVal(k) {
    const ed = S.ed;
    if (ed.dirty.has(k)) return { value: ed.vals[k], mixed: false, values: [] };
    if (ed.single && ed.tag) return { value: ID3.getField(ed.tag, k), mixed: false, values: [] };
    return agg(ed.paths, k);
  }
  function setDirty(k, v) { const ed = S.ed; ed.vals[k] = v; ed.dirty.add(k); updateEdFoot(); }
  function anyDirty() { const ed = S.ed; return ed && (ed.dirty.size || ed.picsDirty || ed.picOp || ed.customDirty); }

  function fieldEl(def) {
    const ed = S.ed;
    const a = edVal(def.k);
    const listId = def.k === 'genre' ? 'dl-genres' : def.k === 'status' ? 'dl-status' : a.mixed && a.values.length ? 'dl-' + def.k : null;
    const inp = def.multi ? h('textarea', { rows: def.k === 'lyrics' ? 6 : 2 }) : h('input', { type: 'text', list: listId, autocomplete: 'off', autocapitalize: def.short ? 'off' : 'words', spellcheck: 'false', inputmode: /^(track|disc|bpm)$/.test(def.k) ? 'numeric' : null });
    inp.value = a.value || '';
    if (a.mixed) { inp.placeholder = def.short ? '‹ mixed ›' : '‹ mixed — keep existing ›'; inp.classList.add('mixed'); }
    else if (def.hint) inp.placeholder = def.hint;
    const wrap = h('label.fld' + (def.short ? '.short' : '') + (def.multi ? '.wide' : '') + (ed.dirty.has(def.k) ? '.changed' : ''), null,
      h('span.lbl', null, def.label, a.mixed ? h('span.mx', null, ` · ${a.values.length >= 24 ? '24+' : a.values.length + (a.values.length < agg(ed.paths, def.k).values.length ? '' : '')} values`) : null),
      inp,
      listId && listId.startsWith('dl-') && a.mixed ? h('datalist', { id: listId }, a.values.map(v => h('option', { value: v }))) : null);
    inp.addEventListener('input', () => { setDirty(def.k, inp.value); wrap.classList.add('changed'); });
    if (!ed.single) {
      wrap.append(h('button.clr', { type: 'button', title: 'Clear this field on all selected files', onclick: ev => { ev.preventDefault(); inp.value = ''; inp.placeholder = '‹ will be cleared ›'; inp.classList.remove('mixed'); setDirty(def.k, ''); wrap.classList.add('changed'); } }, icon('x')));
    }
    return wrap;
  }

  function detailsEl(key, title, kids, defaultOpen) {
    const ed = S.ed;
    const d = h('details.sec', { open: ed.open[key] != null ? ed.open[key] : !!defaultOpen }, h('summary', null, title), h('div.grid', null, kids));
    d.addEventListener('toggle', () => (ed.open[key] = d.open));
    return d;
  }

  function renderEditor() {
    const pane = $('#editorPane');
    const ed = S.ed;
    if (!ed) {
      pane.replaceChildren(h('div.ed-empty', null, icon('music', 'big'), h('p', null, 'Select a file to edit its tags.'), h('p.muted', null, 'Long-press to select several files, or tap an album header to edit a whole album.')));
      return;
    }
    const n = ed.paths.length;
    const e0 = S.by.get(ed.paths[0]);
        const ho = S.handoff;
    const title = ed.single ? (e0 && e0.f.title) || Core.baseName(ed.paths[0]) : ho && e0 && e0.f.album ? `${e0.f.album} · ${n} tracks` : `${n.toLocaleString()} files`;
    const head = h('div.ed-head', null,
      h('button.icon-btn' + (ho ? '' : '.only-narrow'), { type: 'button', onclick: () => App.onBack(), title: 'Back' }, icon('back')),
      h('div.ed-title', null, h('div.t1', null, title), h('div.t2', null, ho ? `From ${ho.label} · Done takes you back` : ed.single ? 'Edit tags' : 'Batch edit — changes apply to every selected file')),
      ho ? h('button.btn.small.primary.handback', { type: 'button', onclick: finishHandoff }, icon('check'), h('span', null, 'Done')) : h('button.icon-btn', { type: 'button', title: 'Close', onclick: () => { closeEditor(); } }, icon('x')));

    const actions = h('div.ed-actions', null,
      btn('Rename', () => Dialogs.rename(ed.paths), { icon: 'rename' }),
      !ed.single ? btn('Rename folder', () => Dialogs.folders(ed.paths), { icon: 'folder' }) : null,
      btn('Lookup', () => Dialogs.lookup(ed.paths), { icon: 'globe' }),
      btn('From filename', () => Dialogs.fromFilename(ed.paths), { icon: 'file2tag' }),
      btn('Flag', () => Dialogs.flag(ed.paths), { icon: 'flag' }),
      !ed.single ? btn('Tools', () => Dialogs.tools(ed.paths), { icon: 'tools' }) : null);

    const hoT = hoTracks();
    const body = h('div.ed-body', null, hoT && !ed.single ? hoT : null, artBlock(), actions,
      h('div.sec' + (hoT && !ed.single ? '' : '.first'), null, h('div.sec-t', null, 'Main fields'), h('div.grid', null, ID3.FIELDS.filter(f => f.common).map(fieldEl))),
      detailsEl('more', 'More fields', ID3.FIELDS.filter(f => f.group === 'more').map(fieldEl)),
      detailsEl('flag', 'Archive status', ID3.FIELDS.filter(f => f.group === 'flag').map(fieldEl), true),
      detailsEl('ids', 'MusicBrainz / Discogs IDs', ID3.FIELDS.filter(f => f.group === 'ids').map(fieldEl)),
      ed.single ? customBlock() : null,
      ed.single ? fileInfoBlock() : batchInfoBlock());
    const foot = h('div.ed-foot', null, h('div#edDirty.muted'), btn('Revert', () => openEditor(ed.paths), { cls: 'ghost' }), btn(ed.single ? 'Save' : `Apply to ${n}`, saveEditor, { cls: 'primary', icon: 'check' }));
    const scrollTop = pane.querySelector('.ed-body') ? pane.querySelector('.ed-body').scrollTop : 0;
    pane.replaceChildren(head, hoT && ed.single ? hoT : '', body, foot);
    if (pane._lastPaths === ed.paths) body.scrollTop = scrollTop;
    pane._lastPaths = ed.paths;
    updateEdFoot();
  }
  function updateEdFoot() {
    const el = $('#edDirty');
    if (!el || !S.ed) return;
    const ed = S.ed;
    const parts = [];
    if (ed.dirty.size) parts.push(`${ed.dirty.size} field${ed.dirty.size > 1 ? 's' : ''}`);
    if (ed.picsDirty || ed.picOp) parts.push('artwork');
    if (ed.customDirty) parts.push('custom fields');
    el.textContent = parts.length ? 'Unsaved: ' + parts.join(', ') : 'No changes';
    $('#editorPane').classList.toggle('dirty', !!parts.length);
  }

  // artwork block in editor
  let artUrls = [];
  function artBlock() {
    const ed = S.ed;
    artUrls.forEach(u => URL.revokeObjectURL(u)); artUrls = [];
    const mk = pic => { const u = URL.createObjectURL(new Blob([pic.data], { type: pic.mime })); artUrls.push(u); return u; };
    let main = null, info = '', strip = [];
    if (ed.single) {
      const pics = ed.pics || [];
      const front = pics.find(p => p.picType === 3) || pics[0];
      if (front) { main = mk(front); }
      info = ed.pics == null ? 'Loading…' : pics.length ? pics.map(p => ID3.PIC_TYPES[p.picType] || 'Picture').join(', ') : 'No artwork';
      strip = pics.map((p, i) => h('div.pic', null,
        h('img', { src: mk(p), onload: ev => { const t = ev.target; t.nextSibling.textContent = `${ID3.PIC_TYPES[p.picType] || 'Picture'} · ${t.naturalWidth}×${t.naturalHeight} · ${Core.fmtSize(p.data.length)}`; } }),
        h('span.cap'),
        h('select.pt', { onchange: ev => { p.picType = +ev.target.value; ed.picsDirty = true; updateEdFoot(); } , value: String(p.picType) }, ID3.PIC_TYPES.map((t, j) => h('option', { value: String(j) }, t))),
        h('button.icon-btn', { type: 'button', title: 'Remove this picture', onclick: () => { pics.splice(i, 1); ed.picsDirty = true; renderEditor(); } }, icon('trash'))));
    } else {
      const withArt = ed.paths.filter(p => (S.by.get(p) || {}).art).length;
      if (ed.picOp && ed.picOp.type === 'set') main = mk(ed.picOp.pic);
      info = ed.picOp ? (ed.picOp.type === 'set' ? 'New front cover will be set on all files' : 'Artwork will be removed from all files') : `${withArt} of ${ed.paths.length} files have artwork`;
    }
    const img = main ? h('img', { src: main, onload: ev => { const d = ev.target.closest('.art').querySelector('.dims'); if (d) d.textContent = `${ev.target.naturalWidth}×${ev.target.naturalHeight}`; } }) : h('div.noart', null, icon('image', 'big'), h('span', null, 'No artwork'));
    const artBox = h('div.art', null, img, main ? h('span.dims') : null);
    if (!ed.single && !ed.picOp) {
      const first = ed.paths.map(p => S.by.get(p)).find(e => e && e.art);
      if (first) { const t = thumbImg(first); artBox.replaceChildren(t); t.classList.add('big'); }
    }
    const setPic = pic => {
      if (ed.single) { ed.pics = (ed.pics || []).filter(p => p.picType !== (pic.picType == null ? 3 : pic.picType)); ed.pics.unshift(Object.assign({ picType: 3, desc: '' }, pic)); ed.picsDirty = true; }
      else ed.picOp = { type: 'set', pic: Object.assign({ picType: 3, desc: '' }, pic) };
      renderEditor();
    };
    const acts = h('div.art-acts', null,
      btn('Search online', () => Dialogs.artwork(ed.paths, setPic), { icon: 'search', cls: 'small' }),
      btn('From folder', ev => Dialogs.folderPicker(ed.paths, setPic, ev && ev.target), { icon: 'folder', cls: 'small' }),
      btn('From device', () => Img.pickFile().then(p => p && setPic(p)), { icon: 'image', cls: 'small' }),
      btn('From URL', async () => { const p = await Dialogs.artFromUrl(); if (p) setPic(p); }, { icon: 'link', cls: 'small' }),
      btn('Remove all', () => { if (ed.single) { ed.pics = []; ed.picsDirty = true; } else ed.picOp = { type: 'remove' }; renderEditor(); }, { icon: 'trash', cls: 'small ghost' }),
      ed.single && main ? btn('Save to folder', () => saveCoverFile(ed), { icon: 'download', cls: 'small ghost' }) : null);
    return h('div.art-block', null, artBox, h('div.art-side', null, h('div.muted.small', null, info), acts, strip.length ? h('div.pics', null, strip) : null));
  }

  async function saveCoverFile(ed) {
    const pics = ed.pics || [];
    const front = pics.find(p => p.picType === 3) || pics[0];
    if (!front) return;
    const ext = front.mime === 'image/png' ? '.png' : '.jpg';
    const fname = (settings.saveArtName || 'cover.jpg').replace(/\.(jpe?g|png)$/i, '') + ext;
    const path = Core.dirName(ed.paths[0]) + '/' + fname;
    try {
      const ex = await Native.call('exists', { paths: [path] });
      if (ex[0] && !(await confirmBox('Replace file?', `${fname} already exists in this folder. Replace it?`, 'Replace'))) return;
      await Native.call('writeFile', { path, b64: Native.bytesToB64(front.data) });
      toast(`Saved ${fname}`);
    } catch (e) { toast(e.message, 'err'); }
  }

  function customBlock() {
    const ed = S.ed;
    if (!ed.custom) return null;
    const rows = ed.custom.map((c, i) => h('div.custom', null,
      h('input', { type: 'text', value: c.desc, placeholder: 'NAME', spellcheck: 'false', autocapitalize: 'characters', oninput: ev => { c.desc = ev.target.value; ed.customDirty = true; updateEdFoot(); } }),
      h('input', { type: 'text', value: c.value, placeholder: 'value', oninput: ev => { c.value = ev.target.value; ed.customDirty = true; updateEdFoot(); } }),
      h('button.icon-btn', { type: 'button', title: 'Remove', onclick: () => { ed.custom.splice(i, 1); ed.customDirty = true; renderEditor(); } }, icon('trash'))));
    const others = ed.tag ? ID3.otherFrames(ed.tag) : [];
    return detailsEl('custom', `Custom fields (${ed.custom.length})`, [
      ...rows,
      h('div.row-btns', null, btn('Add custom field', () => { ed.custom.push({ desc: '', value: '' }); ed.open.custom = true; renderEditor(); }, { icon: 'plus', cls: 'small' })),
      others.length ? h('div.others', null, h('div.muted.small', null, 'Other frames (kept as they are):'), others.map(o => h('div.oth', null, h('code', null, o.id), ' ', o.summary))) : null
    ]);
  }

  function fileInfoBlock() {
    const ed = S.ed;
    const e = S.by.get(ed.paths[0]);
    if (!e) return null;
    const ver = e.ver ? `ID3v2.${e.ver}` : 'No ID3v2 tag';
    const audio = h('audio', { controls: true, preload: 'none', src: Native.rawUrl(e.p) });
    return h('div.sec.fileinfo', null, h('div.sec-t', null, 'File'),
      h('div.kv', null,
        h('span', null, 'Name'), h('span.mono', null, Core.baseName(e.p)),
        h('span', null, 'Folder'), h('span.mono', null, Core.dirName(e.p)),
        h('span', null, 'Size'), h('span', null, Core.fmtSize(e.size)),
        h('span', null, 'Audio'), h('span', null, [Core.fmtDur(e.dur), e.kbps ? `${e.kbps} kbps ${e.vbr ? 'VBR' : 'CBR'}` : '', e.sr ? `${(e.sr / 1000).toFixed(1)} kHz` : '', e.ch].filter(Boolean).join(' · ')),
        e.enc ? h('span', null, 'Encoder') : null, e.enc ? h('span', null, e.enc) : null,
        h('span', null, 'Tags'), h('span', null, ver + (e.v1 ? ' + ID3v1' : '') + (e.ver && e.ver !== 3 ? ' — will be saved as v2.3' : ''),
          e.ver && e.ver !== 3 ? h('button.linkbtn', { type: 'button', onclick: () => upgradeTags([e.p]) }, 'Upgrade now') : null)),
      audio);
  }
  function batchInfoBlock() {
    const ed = S.ed;
    const es = ed.paths.map(p => S.by.get(p)).filter(Boolean);
    const dur = es.reduce((a, e) => a + (e.dur || 0), 0), size = es.reduce((a, e) => a + (e.size || 0), 0);
    const dirs = new Set(es.map(e => Core.dirName(e.p)));
    return h('div.sec.fileinfo', null, h('div.sec-t', null, 'Selection'),
      h('div.kv', null, h('span', null, 'Files'), h('span', null, es.length.toLocaleString()),
        h('span', null, 'Folders'), h('span', null, String(dirs.size)),
        h('span', null, 'Total'), h('span', null, `${Core.fmtDur(dur)} · ${Core.fmtSize(size)}`)),
      h('div.flist', null, es.slice(0, 200).map(e => h('div.mono.small', null, Core.baseName(e.p))), es.length > 200 ? h('div.muted.small', null, `…and ${es.length - 200} more`) : null));
  }

  async function saveEditor() {
    const ed = S.ed;
    if (!ed || !anyDirty()) { toast('Nothing to save'); return; }
    const changes = {};
    ed.dirty.forEach(k => (changes[k] = ed.vals[k]));
    if (changes.track != null || changes.disc != null) { /* normalise "03" -> "3", keep totals */
      ['track', 'disc'].forEach(k => { if (changes[k] != null) changes[k] = changes[k].replace(/\s+/g, '').replace(/^0+(\d)/, '$1').replace(/\/0+(\d)/, '/$1'); });
    }
    const pics = ed.picsDirty ? ed.pics : null;
    const picOp = ed.picOp;
    const custom = ed.customDirty ? ed.custom.filter(c => c.desc.trim()) : null;
    const label = ed.single ? `Edit ${Core.baseName(ed.paths[0])}` : `Batch edit ${ed.paths.length} files (${Object.keys(changes).join(', ') || 'artwork'})`;
    const res = await modifyFiles(ed.paths, tag => {
      for (const k in changes) ID3.setField(tag, k, changes[k]);
      if (pics) { ID3.removePictures(tag); pics.forEach(p => tag.frames.push({ id: 'APIC', type: 'pic', mime: p.mime, picType: p.picType, desc: p.desc || '', data: p.data })); }
      if (picOp && picOp.type === 'set') ID3.setPicture(tag, picOp.pic);
      if (picOp && picOp.type === 'remove') ID3.removePictures(tag);
      if (custom) {
        ID3.customTXXX(tag).forEach(c => ID3.setTXXX(tag, c.desc, ''));
        custom.forEach(c => ID3.setTXXX(tag, c.desc.trim(), c.value));
      }
    }, label);
    if (res.ok) openEditor(ed.paths);
  }

  // ---------- write engine ----------
  async function writeOne(p, mutate, batch, i) {
    const info = await Native.readFile(p, true);
    const tag = info.tag ? info.tag : (info.v1 ? ID3.fromV1(info.v1) : ID3.emptyTag());
    tag.version = 3;
    const r0 = await mutate(tag, p, info, i);
    if (r0 === false) return null; // skip
    const bytes = ID3.build(tag, { targetSize: info.oldTag, padding: settings.padding });
    let v1mode = settings.v1mode, v1 = '';
    const v1b = () => Native.bytesToB64(ID3.buildV1(ID3.toFields(tag)));
    if (v1mode === 'update') { if (info.v1present) { v1 = v1b(); v1mode = 'write'; } else v1mode = 'keep'; }
    else if (v1mode === 'always') { v1 = v1b(); v1mode = 'write'; }
    const r = await Native.call('writeTag', { path: p, tag: Native.bytesToB64(bytes), v1mode, v1, batch: batch.id });
    batch.ops.push({ t: 'tag', p, backup: r.backup });
    const e = S.by.get(p) || { p };
    const ne = Object.assign({}, e, { size: r.size, mtime: r.mtime, f: compact(ID3.toFields(tag)), art: ID3.pictures(tag).length > 0, ver: bytes.length ? 3 : 0, v1: v1mode === 'write' || (v1mode === 'keep' && info.v1present), err: undefined });
    S.by.set(p, ne);
    S.session.add(p);
    return ne;
  }

  // rewrite tags as ID3v2.3 without changing any field
  async function upgradeTags(paths) {
    const todo = paths.filter(p => { const e = S.by.get(p); return e && e.ver !== 3 && !e.err; });
    if (!todo.length) { toast('All selected files already have ID3v2.3 tags'); return; }
    const skipped = paths.length - todo.length;
    await modifyFiles(todo, () => {}, `Upgrade to ID3v2.3 (${todo.length} files)`);
    if (skipped) toast(`${todo.length} upgraded · ${skipped} already v2.3`, 'ok');
    if (S.ed) openEditor(S.ed.paths);
  }

  async function modifyFiles(paths, mutate, label) {
    const batch = Journal.begin(label);
    const pr = paths.length > 1 ? progress('Saving', paths.length) : null;
    const fails = [], changed = [];
    for (let i = 0; i < paths.length; i++) {
      if (pr && pr.cancelled) break;
      try { const ne = await writeOne(paths[i], mutate, batch, i); if (ne) changed.push(ne); }
      catch (e) { fails.push(`${Core.baseName(paths[i])}: ${e.message}`); }
      if (pr) pr.set(i + 1);
    }
    if (pr) pr.done();
    await Journal.commit(batch);
    if (changed.length) await DB.putMany('files', changed);
    setFiles(); refresh();
    if (fails.length) showFailures(fails, changed.length);
    else toast(changed.length ? `Saved ${changed.length.toLocaleString()} file${changed.length > 1 ? 's' : ''}` : 'No files changed', changed.length ? 'ok' : '');
    return { ok: !fails.length, changed: changed.length, fails };
  }
  function showFailures(fails, okN) {
    sheet(`${fails.length} file${fails.length > 1 ? 's' : ''} failed`, [h('p.muted', null, `${okN} file(s) were saved. These could not be written:`), h('div.errlist', null, fails.slice(0, 300).map(f => h('div.mono.small', null, f)))], [btn('OK', () => UI.topSheet().close(), { cls: 'primary' })]);
  }

  // moves/copies: plan [{from, to}], mode 'move'|'copy'
  async function moveFiles(plan, mode, opts) {
    opts = opts || {};
    plan = plan.filter(x => x.to && x.to !== x.from);
    if (!plan.length) { toast('Nothing to rename'); return { ok: true }; }
    const batch = Journal.begin(opts.label || `${mode === 'copy' ? 'Copy' : 'Rename'} ${plan.length} files`);
    const pr = progress(mode === 'copy' ? 'Copying' : 'Renaming', plan.length);
    const fails = [];
    const sources = new Set(plan.map(x => x.from.toLowerCase()));
    const twoPhase = mode !== 'copy' && plan.some(x => sources.has(x.to.toLowerCase()) && x.to.toLowerCase() !== x.from.toLowerCase());
    const work = plan.map(x => Object.assign({}, x));
    if (twoPhase) {
      for (const [i, x] of work.entries()) {
        const tmp = x.from + `.tf-tmp-${i}`;
        try { await Native.call('move', { from: x.from, to: tmp, copy: false, overwrite: false }); x.tmp = tmp; }
        catch (e) { x.failed = true; fails.push(`${Core.baseName(x.from)}: ${e.message}`); }
      }
    }
    const touched = [], srcDirs = new Set();
    let n = 0;
    for (const x of work) {
      if (pr.cancelled) break;
      if (x.failed) continue;
      try {
        const r = await Native.call('move', { from: x.tmp || x.from, to: x.to, copy: mode === 'copy', overwrite: !!opts.overwrite });
        if (mode === 'copy') {
          batch.ops.push({ t: 'copy', from: x.from, to: x.to });
          const e = S.by.get(x.from);
          if (e) { const ne = Object.assign({}, e, { p: x.to, size: r.size, mtime: r.mtime }); S.by.set(x.to, ne); touched.push(ne); }
        } else {
          batch.ops.push({ t: 'move', from: x.from, to: x.to });
          repath(x.from, x.to, r, touched);
          srcDirs.add(Core.dirName(x.from));
        }
        // companion files (e.g. .lrc) are left alone intentionally
      } catch (e) {
        fails.push(`${Core.baseName(x.from)}: ${e.message}`);
        if (x.tmp) { try { await Native.call('move', { from: x.tmp, to: x.from, copy: false, overwrite: false }); } catch (e2) { fails.push(`  could not restore ${x.from} (left as ${Core.baseName(x.tmp)})`); } }
      }
      pr.set(++n);
    }
    pr.done();
    if (opts.tidy && srcDirs.size) {
      for (const d of srcDirs) { try { await Native.call('rmdirIfEmpty', { path: d, stopAt: settings.root }); } catch (e) { /* ignore */ } }
    }
    await Journal.commit(batch);
    if (touched.length) await DB.putMany('files', touched);
    setFiles(); refresh();
    if (S.ed) openEditor(S.ed.paths.map(p => (plan.find(x => x.from === p && mode !== 'copy') || {}).to || p));
    if (fails.length) showFailures(fails, n - fails.length);
    else toast(`${mode === 'copy' ? 'Copied' : 'Renamed'} ${n.toLocaleString()} file${n > 1 ? 's' : ''}`, 'ok');
    return { ok: !fails.length };
  }
  // a folder was renamed: every file under it gets its new path
  function repathDir(from, to, touched) {
    for (const p of [...S.by.keys()]) if (p.startsWith(from + '/')) repath(p, to + p.slice(from.length), null, touched);
  }
  async function renameDirs(plan, label) {
    // deepest first, so renaming a folder never changes the path of one still waiting
    plan = plan.slice().sort((a, b) => b.from.split('/').length - a.from.split('/').length);
    const batch = Journal.begin(label || `Rename ${plan.length} folders`);
    const pr = progress('Renaming folders', plan.length);
    const fails = [], touched = [];
    let n = 0;
    for (const x of plan) {
      if (pr.cancelled) break;
      try {
        await Native.call('renameDir', { from: x.from, to: x.to });
        batch.ops.push({ t: 'moveDir', from: x.from, to: x.to });
        repathDir(x.from, x.to, touched);
      } catch (e) { fails.push(`${Core.baseName(x.from)}: ${e.message}`); }
      pr.set(++n);
    }
    pr.done();
    await Journal.commit(batch);
    if (touched.length) await DB.putMany('files', touched);
    setFiles(); refresh();
    if (S.ed) openEditor(S.ed.paths.map(p => { const x = plan.find(y => p.startsWith(y.from + '/')); return x ? x.to + p.slice(x.from.length) : p; }));
    const ok = n - fails.length;
    if (fails.length) showFailures(fails, ok);
    else toast(`Renamed ${ok} folder${ok === 1 ? '' : 's'}`, 'ok');
  }
  function repath(from, to, r, touched) {
    const e = S.by.get(from);
    S.by.delete(from);
    DB.del('files', from);
    if (S.sel.has(from)) { S.sel.delete(from); S.sel.add(to); }
    if (S.session.has(from)) { S.session.delete(from); S.session.add(to); }
    if (e) { const ne = Object.assign({}, e, { p: to, mtime: r && r.mtime ? r.mtime : e.mtime }); S.by.set(to, ne); if (touched) touched.push(ne); }
    if (S.handoff) S.handoff.cur.forEach((v, k) => { if (v === from) S.handoff.cur.set(k, to); });
  }

  // ---------- hand-off from Archive Player ----------
  async function checkHandoff() {
    let o = null;
    try { o = await Native.call('takeHandoff'); } catch (e) { return false; }
    if (!o || !o.paths || !o.paths.length) return false;
    while (UI.topSheet()) UI.topSheet().close();
    if (S.selMode) exitSel();
    const all = o.paths, mp3 = all.filter(p => /\.mp3$/i.test(p));
    S.handoff = { returnTo: o.returnTo, label: o.label || 'Archive Player', orig: mp3, cur: new Map(mp3.map(p => [p, p])), snap: new Map() };
    if (!mp3.length) { toast('TagForge edits MP3 tags — this isn\u2019t an MP3 file', 'err', 4000); renderEditor(); return true; }
    await readMany(mp3, 'Opening');
    mp3.forEach(p => { const e = S.by.get(p); S.handoff.snap.set(p, e ? e.mtime + ':' + e.size : ''); });
    setFiles(); refresh();
    const ok = mp3.filter(p => S.by.has(p) && !S.by.get(p).err);
    if (!ok.length) { toast('Couldn\u2019t open that file', 'err'); return true; }
    if (all.length > mp3.length) toast(`${all.length - mp3.length} non-MP3 file${all.length - mp3.length > 1 ? 's' : ''} left out`);
    await openEditor(ok);
    return true;
  }
  // the files Archive Player sent, as they are now (renames followed), in track order
  function hoGroup() {
    const ho = S.handoff; if (!ho) return [];
    const ps = [...ho.cur.values()].filter(p => S.by.has(p) && !S.by.get(p).err);
    const key = p => { const f = S.by.get(p).f; return [Core.splitNum(f.disc).n || 1, Core.splitNum(f.track).n || 9999, Core.baseName(p).toLowerCase()]; };
    return ps.sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0); });
  }
  async function hoOpen(paths) {
    if (anyDirty() && !(await UI.confirmBox('Discard changes?', 'You have unsaved changes in the editor.', 'Discard', true))) return;
    await openEditor(paths);
    const b = $('#editorPane .ed-body'); if (b) b.scrollTop = 0;
  }
  function hoTracks() {
    const ho = S.handoff, ed = S.ed;
    if (!ho || !ed) return null;
    const g = hoGroup();
    if (g.length < 2) return null;
    if (ed.single) {
      const i = g.indexOf(ed.paths[0]);
      const go = d => { const j = i + d; if (j >= 0 && j < g.length) hoOpen([g[j]]); };
      return h('div.ho-nav', null,
        h('button.icon-btn', { type: 'button', title: 'Previous track', disabled: i <= 0, onclick: () => go(-1) }, icon('back')),
        h('button.ho-all', { type: 'button', onclick: () => hoOpen(g) }, h('span', null, `Track ${i + 1} of ${g.length}`), h('span.muted', null, ' · All tracks')),
        h('button.icon-btn.flip', { type: 'button', title: 'Next track', disabled: i < 0 || i >= g.length - 1, onclick: () => go(1) }, icon('back')));
    }
    return h('div.sec.first.ho-list', null, h('div.sec-t', null, `Tracks · tap one to edit it on its own`),
      g.map(p => { const f = S.by.get(p).f; return h('button.ho-trk', { type: 'button', onclick: () => hoOpen([p]) },
        h('span.tno', null, Core.splitNum(f.track).n || '–'),
        h('span.ho-t', null, h('span.t1', null, f.title || Core.baseName(p)), h('span.t2.muted', null, Core.baseName(p))),
        icon('edit')); }));
  }
  async function finishHandoff() {
    const ho = S.handoff; if (!ho) return;
    if (anyDirty() && !(await UI.confirmBox('Discard changes?', 'You have unsaved changes in the editor.', 'Discard', true))) return;
    S.handoff = null;
    const changed = [], renFrom = [], renTo = [];
    ho.cur.forEach((now, orig) => {
      if (now !== orig) { renFrom.push(orig); renTo.push(now); }
      const e = S.by.get(now);
      if (now !== orig || !e || ho.snap.get(orig) !== e.mtime + ':' + e.size) changed.push(now);
    });
    closeEditor();
    if (ho.returnTo) Native.call('handBack', { to: ho.returnTo, changed, renFrom, renTo }).catch(() => {});
  }

  // ---------- journal / undo ----------
  const Journal = {
    list: [],
    async load() { this.list = (await DB.getAll('journal')).sort((a, b) => b.time - a.time); },
    begin(label) { return { id: 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), label, time: Date.now(), ops: [] }; },
    async commit(b) {
      if (!b.ops.length) return;
      this.list.unshift(b);
      await DB.put('journal', b);
      if (this.list.length > 40) {
        const drop = this.list.splice(40);
        await DB.delMany('journal', drop.map(x => x.id));
        Native.call('purgeBackups', { keep: this.list.map(x => x.id) }).catch(() => {});
      }
    },
    // where is a path now, given moves that happened after batch b
    resolve(p, b) {
      const later = this.list.filter(x => x.time > b.time && !x.undone).sort((a, c) => a.time - c.time);
      for (const x of later) for (const op of x.ops) {
        if (op.t === 'move' && op.from === p) p = op.to;
        else if (op.t === 'moveDir' && (p === op.from || p.startsWith(op.from + '/'))) p = op.to + p.slice(op.from.length);
      }
      return p;
    },
    async undo(b) {
      const pr = progress('Undoing', b.ops.length);
      const fails = [];
      const reread = [];
      const moved = new Map();
      let n = 0;
      for (const op of b.ops.slice().reverse()) {
        try {
          if (op.t === 'tag') {
            const p = this.resolve(op.p, b);
            if (op.backup) { await Native.call('restoreTag', { path: p, backup: op.backup }); reread.push(p); }
          } else if (op.t === 'move') {
            const cur = this.resolve(op.to, b);
            const r = await Native.call('move', { from: cur, to: op.from, copy: false, overwrite: false });
            repath(cur, op.from, r, null);
            moved.set(cur, op.from);
            reread.push(op.from);
          } else if (op.t === 'moveDir') {
            const cur = this.resolve(op.to, b);
            await Native.call('renameDir', { from: cur, to: op.from });
            repathDir(cur, op.from, null);
          } else if (op.t === 'copy') {
            const cur = this.resolve(op.to, b);
            await Native.call('delete', { path: cur });
            S.by.delete(cur); DB.del('files', cur); S.sel.delete(cur);
          }
        } catch (e) { fails.push(e.message); }
        pr.set(++n);
      }
      pr.done();
      b.undone = true;
      await DB.put('journal', b);
      if (reread.length) await readMany([...new Set(reread)], 'Re-reading');
      setFiles(); refresh();
      if (S.ed) openEditor(S.ed.paths.map(p => moved.get(p) || p).filter(p => S.by.has(p)));
      if (fails.length) showFailures(fails, n - fails.length); else toast('Undone', 'ok');
    }
  };

  // ---------- root / startup ----------
  function setRoot(p) {
    settings.root = p; saveSettings();
    $('#rootName').textContent = p ? Core.baseName(p) || p : 'Choose folder';
    S.sel.clear(); S.selMode = false; S.collapsed.clear();
    setFiles(); refresh();
    closeEditor();
    welcome();
  }
  async function chooseRoot() {
    const p = await UI.pickFolder('Music folder to scan', settings.root || undefined);
    if (!p) return;
    setRoot(p);
    scan();
  }
  function welcome() {
    const w = $('#welcome');
    w.hidden = !!settings.root;
  }

  async function checkAccess() {
    if (!Native.isAndroid) return true;
    let ok = false;
    try { ok = await Native.call('hasAccess'); } catch (e) { ok = false; }
    $('#grant').hidden = ok;
    return ok;
  }

  function buildChrome() {
    const fsel = $('#filter'), ssel = $('#sort');
    const fillFilters = () => fsel.replaceChildren(...filters().map(([v, l]) => h('option', { value: v }, l)));
    fillFilters();
    fsel.value = settings.filter;
    ssel.replaceChildren(...SORTS.map(([v, l]) => h('option', { value: v }, l)));
    ssel.value = settings.sort;
    fsel.onchange = () => { settings.filter = fsel.value; saveSettings(); refresh(); $('#list').scrollTop = 0; };
    ssel.onchange = () => { settings.sort = ssel.value; saveSettings(); refresh(); $('#list').scrollTop = 0; };
    let qt;
    $('#q').addEventListener('input', ev => { clearTimeout(qt); qt = setTimeout(() => { S.q = ev.target.value; refresh(); $('#list').scrollTop = 0; }, 160); });
    $('#rootBtn').onclick = chooseRoot;
    $('#welcomeBtn').onclick = chooseRoot;
    $('#rescanBtn').onclick = () => scan();
    $('#convertBtn').onclick = () => Dialogs.convert();
    $('#historyBtn').onclick = () => Dialogs.history();
    $('#settingsBtn').onclick = () => Dialogs.settings();
    $('#selectBtn').onclick = () => { S.selMode = !S.selMode; if (!S.selMode) S.sel.clear(); renderList(); updateSelBar(); };
    $('#grantBtn').onclick = () => Native.call('requestAccess');
    $('#selClose').onclick = exitSel;
    $('#selAll').onclick = () => { const vis = S.visible || []; const all = vis.length && vis.every(e => S.sel.has(e.p)); vis.forEach(e => (all ? S.sel.delete(e.p) : S.sel.add(e.p))); renderList(); updateSelBar(); };
    $('#selEdit').onclick = () => openEditor(orderedSel());
    $('#selRename').onclick = () => Dialogs.rename(orderedSel());
    $('#selLookup').onclick = () => Dialogs.lookup(orderedSel());
    $('#selMore').onclick = () => Dialogs.selMenu(orderedSel());
    // datalists
    document.body.append(h('datalist#dl-genres', null, ID3.GENRES.slice().sort().map(g => h('option', { value: g }))));
    document.body.append(h('datalist#dl-status', null, settings.statuses.map(g => h('option', { value: g }))));
    App.refillFilters = fillFilters;
  }

  async function init() {
    layoutMode();
    buildChrome();
    setupList();
    $('#rootName').textContent = settings.root ? Core.baseName(settings.root) : 'Choose folder';
    const all = await DB.getAll('files');
    all.forEach(e => S.by.set(e.p, e));
    await Journal.load();
    setFiles(); refresh(); renderEditor(); welcome();
    const ok = await checkAccess();
    if (ok && await checkHandoff()) return;
    if (ok && settings.root) scan({ quiet: true });
  }

  window.App = {
    S, scan, readMany, refresh, openEditor, closeEditor, modifyFiles, moveFiles, renameDirs, upgradeTags, Journal, orderedSel, exitSel, setRoot, entryFrom,
    onBack() {
      const top = UI.topSheet();
      if (top) { top.close(); return true; }
      if (document.querySelector('.progress')) return true;
      if (S.handoff) { const g = hoGroup(); if (S.ed && S.ed.single && g.length > 1) hoOpen(g); else finishHandoff(); return true; }
      if (S.ed && !wide()) { closeEditor(); return true; }
      if (S.selMode) { exitSel(); return true; }
      return false;
    },
    async onResume() { if (await checkHandoff()) return; const ok = await checkAccess(); if (ok && settings.root && !S.files.length) scan({ quiet: true }); }
  };
  document.addEventListener('DOMContentLoaded', init);
})();
