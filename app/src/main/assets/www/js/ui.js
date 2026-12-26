/* UI helpers, persistence, sheets, toasts, progress, folder picker */
(function () {
  'use strict';

  // ---------- DOM ----------
  function h(tag, attrs, ...kids) {
    const m = /^([a-z0-9]+)?((?:[.#][\w-]+)*)$/i.exec(tag);
    const el = document.createElement(m[1] || 'div');
    (m[2].match(/[.#][\w-]+/g) || []).forEach(t => (t[0] === '.' ? el.classList.add(t.slice(1)) : (el.id = t.slice(1))));
    let val;
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (k === 'value') { val = v; continue; }
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'html') el.innerHTML = v;
      else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
    if (val != null) el.value = val;
    return el;
  }
  const _rc = Element.prototype.replaceChildren;
  Element.prototype.replaceChildren = function (...k) { return _rc.apply(this, k.flat(Infinity).filter(x => x != null && x !== false)); };
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const ICONS = {
    tag: '<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z"/><circle cx="8" cy="8" r="1.5"/>',
    convert: '<path d="M4 7h13l-3-3M20 17H7l3 3"/>',
    folder: '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    check: '<path d="m5 12 5 5 9-11"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/>',
    rename: '<path d="M4 7V5h16v2M12 5v14M9 19h6"/>',
    file2tag: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 14h8M8 17h5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
    flag: '<path d="M5 21V4h11l-1.5 4L16 12H5"/>',
    tools: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',
    play: '<path d="M7 4v16l13-8z"/>',
    pause: '<path d="M7 4h4v16H7zM13 4h4v16h-4z"/>',
    chevron: '<path d="m9 6 6 6-6 6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    select: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="m8 12 3 3 5-6"/>',
    more: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5M4 21h16"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'
  };
  function icon(name, cls) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    s.innerHTML = ICONS[name] || '';
    return s;
  }
  function btn(label, onclick, opts) {
    opts = opts || {};
    return h('button.btn' + (opts.cls ? '.' + opts.cls.split(' ').join('.') : ''), { type: 'button', onclick, title: opts.title || (opts.iconOnly ? label : null), disabled: opts.disabled },
      opts.icon ? icon(opts.icon) : null, opts.iconOnly ? null : h('span', null, label));
  }

  // ---------- settings ----------
  const DEFAULTS = {
    discogsToken: '', v1mode: 'update', artMax: 1200, artQuality: 0.9, padding: 2048, trackPad: 2, discPad: 'auto', slash: '-', colon: ' -',
    skipHidden: true, saveArtName: 'cover.jpg',
    renamePatterns: [
      '%albumartist|artist%/{%year% - }%album%/{%disc%-}%track% - %title%',
      '%track% - %artist% - %title%',
      '{%disc%-}%track% - %title%',
      '%artist% - %title%',
      '%artist~first%/%albumartist|artist%/%album%/%track% - %artist% - %title%'
    ],
    filenamePatterns: ['%track% - %artist% - %title%', '%artist% - %title%', '%track% - %title%', '%track% %title%', '%artist%/%album%/%track% - %title%', '%artist% - %album% - %track% - %title%'],
    statuses: ['Verified', 'Unverified', 'Needs check', 'Bootleg', 'Fan edit', 'Mislabelled', 'Duplicate', 'Needs editing'],
    rename: { pattern: '%albumartist|artist%/{%year% - }%album%/{%disc%-}%track% - %title%', mode: 'inplace', caseMode: 'keep', base: '', tidy: true, overwrite: false },
    sort: 'album', filter: 'all', root: '', theme: 'dark'
  };
  let settings;
  try { settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('tf.settings') || '{}')); } catch (e) { settings = Object.assign({}, DEFAULTS); }
  // v1.1: optional sections moved from [ ] to { } — convert the old built-in patterns
  const OLD_PAT = { '%albumartist|artist%/[%year% - ]%album%/[%disc%-]%track% - %title%': '%albumartist|artist%/{%year% - }%album%/{%disc%-}%track% - %title%', '[%disc%-]%track% - %title%': '{%disc%-}%track% - %title%' };
  if (!settings.patternsV2) {
    settings.renamePatterns = (settings.renamePatterns || []).map(x => OLD_PAT[x] || x);
    if (settings.rename && OLD_PAT[settings.rename.pattern]) settings.rename = Object.assign({}, settings.rename, { pattern: OLD_PAT[settings.rename.pattern] });
    settings.patternsV2 = true;
    try { localStorage.setItem('tf.settings', JSON.stringify(settings)); } catch (e) { /* ignore */ }
  }
  function saveSettings() { try { localStorage.setItem('tf.settings', JSON.stringify(settings)); } catch (e) { /* ignore */ } }

  // ---------- IndexedDB ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('tagforge', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'p' });
        if (!d.objectStoreNames.contains('thumbs')) d.createObjectStore('thumbs');
        if (!d.objectStoreNames.contains('journal')) d.createObjectStore('journal', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function idb(store, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const tx = d.transaction(store, mode);
      const st = tx.objectStore(store);
      let out;
      const r = fn(st);
      if (r && 'onsuccess' in r) r.onsuccess = () => (out = r.result);
      tx.oncomplete = () => res(out);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  }
  const DB = {
    getAll: store => idb(store, 'readonly', s => s.getAll()).catch(() => []),
    get: (store, k) => idb(store, 'readonly', s => s.get(k)).catch(() => null),
    put: (store, v, k) => idb(store, 'readwrite', s => (k != null ? s.put(v, k) : s.put(v))).catch(() => null),
    putMany: (store, arr) => idb(store, 'readwrite', s => { arr.forEach(v => s.put(v)); }).catch(() => null),
    del: (store, k) => idb(store, 'readwrite', s => s.delete(k)).catch(() => null),
    delMany: (store, ks) => idb(store, 'readwrite', s => { ks.forEach(k => s.delete(k)); }).catch(() => null),
    clear: store => idb(store, 'readwrite', s => s.clear()).catch(() => null)
  };

  // ---------- toast ----------
  let toastT;
  function toast(msg, kind, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'show ' + (kind || '');
    clearTimeout(toastT);
    toastT = setTimeout(() => (t.className = ''), ms || 2600);
  }

  // ---------- sheets (modal dialogs) ----------
  const stack = [];
  function sheet(title, body, actions, opts) {
    opts = opts || {};
    const close = () => {
      const i = stack.indexOf(api);
      if (i >= 0) stack.splice(i, 1);
      wrap.classList.remove('open');
      setTimeout(() => wrap.remove(), 180);
      if (opts.onClose) opts.onClose();
    };
    const head = h('div.sheet-head', null,
      h('button.icon-btn', { type: 'button', onclick: close, title: 'Close' }, icon('x')),
      h('h2', null, title),
      opts.headExtra || null);
    const foot = h('div.sheet-foot', { hidden: !(actions && actions.length) }, actions || []);
    const panel = h('div.sheet' + (opts.wide ? '.wide' : '') + (opts.small ? '.small' : ''), null, head, h('div.sheet-body', null, body), foot);
    const wrap = h('div.sheet-wrap', { onclick: e => { if (e.target === wrap && !opts.modal) close(); } }, panel);
    $('#sheets').append(wrap);
    requestAnimationFrame(() => wrap.classList.add('open'));
    const api = { close, el: panel, body: panel.querySelector('.sheet-body'), foot, setFoot(a) { foot.replaceChildren(...a); foot.hidden = !a.length; } };
    stack.push(api);
    return api;
  }
  function topSheet() { return stack[stack.length - 1]; }

  function confirmBox(title, msg, okLabel, danger) {
    return new Promise(res => {
      let done = false;
      const s = sheet(title, h('p.muted', null, msg), [
        btn('Cancel', () => { done = true; s.close(); res(false); }),
        btn(okLabel || 'OK', () => { done = true; s.close(); res(true); }, { cls: danger ? 'danger' : 'primary' })
      ], { small: true, onClose: () => { if (!done) res(false); } });
    });
  }

  // ---------- progress ----------
  function progress(label, total) {
    const bar = h('div.pbar-fill');
    const txt = h('div.ptext', null, label);
    let cancelled = false;
    const el = h('div.progress', null, h('div.pcard', null, txt, h('div.pbar', null, bar),
      h('button.btn.small', { type: 'button', onclick: () => { cancelled = true; txt.textContent = 'Stopping…'; } }, 'Stop')));
    document.body.append(el);
    return {
      set(n, msg) { bar.style.width = (total ? Math.min(100, n / total * 100) : 0) + '%'; txt.textContent = (msg || label) + (total ? ` ${n.toLocaleString()} / ${total.toLocaleString()}` : ''); },
      get cancelled() { return cancelled; },
      done() { el.remove(); }
    };
  }

  // ---------- folder picker ----------
  async function pickFolder(title, start) {
    let roots = [];
    try { roots = await Native.call('roots'); } catch (e) { toast(e.message, 'err'); return null; }
    return new Promise(resolve => {
      let cur = start || (roots[0] && roots[0].path) || '/';
      let picked = false;
      const crumbs = h('div.crumbs');
      const list = h('div.dirlist');
      const s = sheet(title || 'Choose folder', [h('div.roots', null, roots.map(r => h('button.chip', { type: 'button', onclick: () => go(r.path) }, r.name))), crumbs, list], [
        btn('New folder', async () => {
          const n = prompt('New folder name');
          if (!n) return;
          try { await Native.call('mkdirs', { path: cur + '/' + n.replace(/[\\/:*?"<>|]/g, '') }); go(cur); } catch (e) { toast(e.message, 'err'); }
        }, { icon: 'plus' }),
        btn('Use this folder', () => { picked = true; s.close(); resolve(cur); }, { cls: 'primary', icon: 'check' })
      ], { onClose: () => { if (!picked) resolve(null); } });
      async function go(p) {
        cur = p;
        const root = roots.find(r => p === r.path || p.startsWith(r.path + '/'));
        crumbs.replaceChildren();
        if (root) {
          const rel = p.slice(root.path.length).split('/').filter(Boolean);
          crumbs.append(h('button.crumb', { type: 'button', onclick: () => go(root.path) }, root.name));
          rel.forEach((seg, i) => crumbs.append(h('span.sep', null, '›'), h('button.crumb', { type: 'button', onclick: () => go(root.path + '/' + rel.slice(0, i + 1).join('/')) }, seg)));
        } else crumbs.append(h('span', null, p));
        list.replaceChildren(h('div.muted.pad', null, 'Loading…'));
        try {
          const r = await Native.call('listDir', { path: p });
          const dirs = r.dirs.filter(d => !settings.skipHidden || d[0] !== '.').sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
          list.replaceChildren(
            root && p !== root.path ? h('button.dir', { type: 'button', onclick: () => go(Core.dirName(p)) }, icon('back'), h('span', null, '..')) : null,
            ...dirs.map(d => h('button.dir', { type: 'button', onclick: () => go(p + '/' + d) }, icon('folder'), h('span', null, d))),
            h('div.muted.pad', null, `${dirs.length} folders · ${r.mp3} MP3 files here`)
          );
        } catch (e) { list.replaceChildren(h('div.err.pad', null, e.message)); }
      }
      go(cur);
    });
  }

  // segmented control
  function seg(options, value, onchange) {
    const el = h('div.seg');
    const render = () => el.replaceChildren(...options.map(([v, l]) => h('button' + (v === value ? '.on' : ''), { type: 'button', onclick: () => { value = v; render(); onchange(v); } }, l)));
    render();
    return el;
  }
  function field(label, input, hint) { return h('label.fld', null, h('span.lbl', null, label), input, hint ? h('span.hint', null, hint) : null); }

  window.UI = { h, $, $$, esc, icon, btn, toast, sheet, topSheet, stack, confirmBox, progress, pickFolder, seg, field, settings, saveSettings, DEFAULTS, DB };
})();
