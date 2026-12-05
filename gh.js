/* Mashhad on GitHub — storage bridge.
   The app was written for Claude's artifact database (window.claude.use('db')).
   This file gives it the same small interface, backed by a private GitHub repository:
     scripts  -> scripts/<id>.json
     versions -> versions/<scriptId>_<at>.json
   Every save is kept on the phone first (outbox) and sent to GitHub in the background,
   at most once every few seconds per script. Nothing here changes how the app looks or works. */
(function () {
  'use strict';
  var CFG_KEY = 'mzgh:cfg', SKIP_KEY = 'mzgh:skip';
  var DEF = { owner: 'mostafaels07', repo: 'mashhad-scripts', branch: 'main' };
  var API = 'https://api.github.com';
  var INTERVAL = 10000;      // ms between two uploads of the same script
  var POLL = 20000;          // ms between checks for changes made elsewhere (e.g. by Claude)

  function readCfg() { try { var c = JSON.parse(localStorage.getItem(CFG_KEY)); return c && c.token ? c : null } catch (e) { return null } }
  var CFG = readCfg();

  /* ---------- small helpers ---------- */
  function err(code, msg) { var e = new Error(msg || code); e.code = code; return e }
  function b64e(str) { var b = new TextEncoder().encode(str), s = ''; for (var i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s) }
  function b64d(b64) { var s = atob(String(b64).replace(/\s/g, '')), b = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return new TextDecoder().decode(b) }
  function enc(p) { return p.split('/').map(encodeURIComponent).join('/') }
  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)) }
  /* one block per line, so diffs stay readable and Claude can edit precisely */
  function fmt(d) {
    var out = [], keys = Object.keys(d).filter(function (k) { return k !== 'blocks' });
    keys.forEach(function (k) { out.push('  ' + JSON.stringify(k) + ': ' + JSON.stringify(d[k])) });
    if (Array.isArray(d.blocks)) out.push('  "blocks": [' + (d.blocks.length ? '\n' + d.blocks.map(function (b) { return '    ' + JSON.stringify(b) }).join(',\n') + '\n  ' : '') + ']');
    return '{\n' + out.join(',\n') + '\n}\n';
  }

  async function gh(method, path, body, okMissing) {
    var res;
    try {
      res = await fetch(API + path, {
        method: method, cache: 'no-store',
        headers: { 'Authorization': 'Bearer ' + CFG.token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
    } catch (e) { throw err('unavailable', 'offline') }
    if (res.status === 404 && okMissing) return null;
    if (res.status === 401) throw err('permission_denied', 'GitHub token rejected');
    if (res.status === 403 || res.status === 429) { var t = ''; try { t = (await res.json()).message || '' } catch (e) {} throw err(/rate limit/i.test(t) ? 'unavailable' : 'permission_denied', t || 'forbidden') }
    if (res.status === 409 || res.status === 422) throw err('conflict', 'conflict');
    if (res.status >= 500) throw err('unavailable', 'GitHub ' + res.status);
    if (!res.ok) throw err('invalid_argument', 'GitHub ' + res.status);
    return res.status === 204 ? {} : res.json();
  }
  var R = function () { return '/repos/' + CFG.owner + '/' + CFG.repo };

  /* ---------- tiny IndexedDB key/value: blob cache + outbox ---------- */
  var idbP = null;
  function idb() {
    if (idbP) return idbP;
    idbP = new Promise(function (res) {
      try {
        var r = indexedDB.open('mashhad-gh', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('blobs'); r.result.createObjectStore('outbox') };
        r.onsuccess = function () { res(r.result) }; r.onerror = function () { res(null) };
      } catch (e) { res(null) }
    });
    return idbP;
  }
  function kv(store, mode, fn) {
    return idb().then(function (db) {
      if (!db) return undefined;
      return new Promise(function (res) {
        try { var tx = db.transaction(store, mode), st = tx.objectStore(store), r = fn(st); tx.oncomplete = function () { res(r && r.result) }; tx.onerror = tx.onabort = function () { res(undefined) } }
        catch (e) { res(undefined) }
      });
    });
  }
  var kget = function (s, k) { return kv(s, 'readonly', function (st) { return st.get(k) }) };
  var kput = function (s, k, v) { return kv(s, 'readwrite', function (st) { return st.put(v, k) }) };
  var kdel = function (s, k) { return kv(s, 'readwrite', function (st) { return st.delete(k) }) };
  var kall = function (s) { return idb().then(function (db) { if (!db) return []; return new Promise(function (res) { var out = []; try { var c = db.transaction(s).objectStore(s).openCursor(); c.onsuccess = function () { var cur = c.result; if (cur) { out.push([cur.key, cur.value]); cur.continue() } else res(out) }; c.onerror = function () { res(out) } } catch (e) { res(out) } }) }) };

  /* ---------- reading from GitHub ---------- */
  var shaOf = {};                 // path -> last known blob sha
  var treeCache = null, treeAt = 0;
  async function tree(fresh) {
    if (!fresh && treeCache && Date.now() - treeAt < 4000) return treeCache;
    var t = await gh('GET', R() + '/git/trees/' + encodeURIComponent(CFG.branch) + '?recursive=1', null, true);
    treeCache = (t && t.tree || []).filter(function (e) { return e.type === 'blob' });
    treeCache.forEach(function (e) { shaOf[e.path] = e.sha });
    treeAt = Date.now();
    if (!pruned) { pruned = true; setTimeout(prune, 8000) }
    return treeCache;
  }
  /* keep the phone's cache to files that still exist in the repository */
  var pruned = false;
  async function prune() {
    try {
      var live = {}; (treeCache || []).forEach(function (e) { live[e.sha] = 1 });
      var db = await idb(); if (!db) return;
      var tx = db.transaction('blobs', 'readwrite'), st = tx.objectStore('blobs'), c = st.openKeyCursor();
      c.onsuccess = function () { var cur = c.result; if (!cur) return; if (!live[cur.key]) st.delete(cur.key); cur.continue() };
    } catch (e) {}
  }
  async function blobText(sha) {
    var hit = await kget('blobs', sha); if (typeof hit === 'string') return hit;
    var b = await gh('GET', R() + '/git/blobs/' + sha);
    var txt = b64d(b.content); kput('blobs', sha, txt); return txt;
  }
  async function pool(items, n, fn) { var out = new Array(items.length), i = 0; async function w() { while (i < items.length) { var k = i++; out[k] = await fn(items[k]) } } await Promise.all(Array.from({ length: Math.min(n, items.length) }, w)); return out }

  /* ---------- writing: outbox + throttled upload ---------- */
  var W = {};
  function slot(p) { return W[p] || (W[p] = { last: 0, timer: 0, running: false }) }
  async function putFile(path, data) {
    var body = { message: (data && data.title ? data.title : path.split('/').pop()) + ' — Mashhad', content: b64e(fmt(data)), branch: CFG.branch };
    for (var tries = 0; tries < 3; tries++) {
      if (shaOf[path]) body.sha = shaOf[path]; else delete body.sha;
      try { var r = await gh('PUT', R() + '/contents/' + enc(path), body); shaOf[path] = r.content.sha; kput('blobs', r.content.sha, fmt(data)); treeAt = 0; return }
      catch (e) {
        if (e.code !== 'conflict') throw e;
        var cur = await gh('GET', R() + '/contents/' + enc(path) + '?ref=' + encodeURIComponent(CFG.branch), null, true);
        if (cur && cur.sha) shaOf[path] = cur.sha; else delete shaOf[path];
      }
    }
    throw err('unavailable', 'could not save ' + path);
  }
  async function flush(path) {
    var s = slot(path); s.timer = 0; if (s.running) return;
    s.running = true; var item = null;
    try {
      item = await kget('outbox', path); if (!item) return;
      await putFile(path, item.data); s.last = Date.now();
      var now = await kget('outbox', path); if (now && now.at === item.at) await kdel('outbox', path);
      setStatus('ok');
    }
    catch (e) { setStatus('err'); s.last = Date.now() }
    finally { s.running = false; if (item && await kget('outbox', path)) schedule(path) }
  }
  function schedule(path, soon) {
    var s = slot(path); if (s.timer) { if (!soon) return; clearTimeout(s.timer) }
    var wait = soon ? 0 : Math.max(0, s.last + INTERVAL - Date.now());
    s.timer = setTimeout(function () { flush(path) }, wait);
  }
  async function flushAll() { (await kall('outbox')).forEach(function (kvp) { schedule(kvp[0], true) }) }
  async function write(path, data) { await kput('outbox', path, { data: clone(data), at: Date.now() + Math.random() }); schedule(path) }
  function setStatus(st) { try { if (typeof window.setDot === 'function') window.setDot(st) } catch (e) {} }
  document.addEventListener('visibilitychange', function () { if (CFG && document.visibilityState === 'hidden') flushAll() });
  window.addEventListener('online', function () { if (CFG) flushAll() });

  /* ---------- the database interface the app expects ---------- */
  function dirOf(colPath) { var p = colPath.split('/'); return p[p.length - 1] === 'items' ? p[p.length - 2] : 'scripts' }
  function snap(id, data) { return { id: id, exists: data !== undefined, data: function () { return clone(data) } } }
  async function overlay(dir, map) { (await kall('outbox')).forEach(function (kvp) { if (kvp[0].indexOf(dir + '/') === 0) map.set(kvp[0].slice(dir.length + 1, -5), kvp[1].data) }); return map }
  async function listDocs(dir, filter) {
    var entries = (await tree()).filter(function (e) { return e.path.indexOf(dir + '/') === 0 && /\.json$/.test(e.path) && e.path.indexOf('/', dir.length + 1) < 0 });
    if (filter && filter.prefix) entries = entries.filter(function (e) { return e.path.slice(dir.length + 1).indexOf(filter.prefix) === 0 });
    var map = new Map();
    var got = await pool(entries, 6, async function (e) { try { return [e.path.slice(dir.length + 1, -5), JSON.parse(await blobText(e.sha))] } catch (x) { return null } });
    got.forEach(function (g) { if (g) map.set(g[0], g[1]) });
    await overlay(dir, map);
    var docs = []; map.forEach(function (data, id) { if (!filter || !filter.test || filter.test(data)) docs.push(snap(id, data)) });
    return { docs: docs, size: docs.length, empty: !docs.length };
  }
  async function getDoc(path) {
    var pending = await kget('outbox', path); if (pending) return { data: pending.data, sha: 'local' };
    var f = await gh('GET', R() + '/contents/' + enc(path) + '?ref=' + encodeURIComponent(CFG.branch), null, true);
    if (!f) { delete shaOf[path]; return { data: undefined, sha: null } }
    shaOf[path] = f.sha;
    var txt = f.content && f.encoding === 'base64' ? b64d(f.content) : await blobText(f.sha);
    kput('blobs', f.sha, txt);
    return { data: JSON.parse(txt), sha: f.sha };
  }
  function collection(colPath) {
    var dir = dirOf(colPath);
    function doc(id) {
      var path = dir + '/' + id + '.json';
      return {
        id: id,
        get: async function () { return snap(id, (await getDoc(path)).data) },
        set: function (data) { return write(path, data) },
        onSnapshot: function (cb) {
          var last = null, stop = false, t = 0;
          async function tick() {
            if (stop) return;
            if (document.visibilityState === 'visible') { try { var d = await getDoc(path); if (!stop && d.sha && d.sha !== 'local' && d.sha !== last) { var first = last === null; last = d.sha; if (!first) cb(snap(id, d.data)) } } catch (e) {} }
            if (!stop) t = setTimeout(tick, POLL);
          }
          function vis() { if (document.visibilityState === 'visible') { clearTimeout(t); tick() } }
          document.addEventListener('visibilitychange', vis); tick();
          return function () { stop = true; clearTimeout(t); document.removeEventListener('visibilitychange', vis) };
        }
      };
    }
    return {
      doc: doc,
      get: function () { return listDocs(dir) },
      where: function (field, op, val) {
        return { get: function () { return listDocs(dir, { prefix: field === 'sid' && dir === 'versions' ? val + '_' : '', test: function (d) { return d && d[field] === val } }) } };
      }
    };
  }

  /* one commit for many files (used by backup import) */
  async function commitMany(files, message) {
    var ref = await gh('GET', R() + '/git/ref/heads/' + encodeURIComponent(CFG.branch));
    var head = await gh('GET', R() + '/git/commits/' + ref.object.sha);
    for (var i = 0; i < files.length; i += 200) {
      var part = files.slice(i, i + 200);
      var t = await gh('POST', R() + '/git/trees', { base_tree: head.tree.sha, tree: part.map(function (f) { return { path: f.path, mode: '100644', type: 'blob', content: fmt(f.data) } }) });
      var c = await gh('POST', R() + '/git/commits', { message: message, tree: t.sha, parents: [head.sha] });
      await gh('PATCH', R() + '/git/refs/heads/' + encodeURIComponent(CFG.branch), { sha: c.sha });
      head = { sha: c.sha, tree: { sha: t.sha } };
    }
    treeAt = 0; await tree(true);
  }

  /* ---------- hand it to the app ---------- */
  var DB = { collection: collection };
  var USER = { id: async function () { return 'gh:' + CFG.owner.toLowerCase() } };
  window.claude = window.claude || {
    use: function (name) {
      if (!CFG) return Promise.reject(err('unavailable'));
      if (name === 'db') return Promise.resolve(DB);
      if (name === 'user') return Promise.resolve(USER);
      return Promise.reject(err('unavailable'));
    }
  };
  window.MashhadGH = { connected: !!CFG, cfg: CFG ? { owner: CFG.owner, repo: CFG.repo, branch: CFG.branch } : null, flushAll: flushAll, commitMany: commitMany, fmt: fmt };
  if (CFG) setTimeout(flushAll, 1500);

  /* ---------- connect sheet ---------- */
  var CSS = '.mzg-s{position:fixed;inset:0;z-index:9999;background:rgba(10,12,16,.55);display:flex;align-items:flex-end;justify-content:center;font-family:var(--ui,system-ui)}' +
    '.mzg-c{background:var(--page,#fff);color:var(--ink,#1A1D23);width:100%;max-width:560px;border-radius:18px 18px 0 0;padding:20px 18px calc(18px + env(safe-area-inset-bottom,0px));box-shadow:0 -8px 30px rgba(0,0,0,.25);max-height:92vh;overflow:auto}' +
    '.mzg-c h2{margin:0 0 6px;font-size:20px}.mzg-c p{margin:6px 0;color:var(--muted,#667080);font-size:14px;line-height:1.55}' +
    '.mzg-c label{display:block;font-size:13px;margin:12px 0 4px;color:var(--muted,#667080)}' +
    '.mzg-c input{width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:11px 12px;border:1px solid var(--line,#C9D0D9);border-radius:10px;background:var(--surface,#F4F6F8);color:inherit;direction:ltr}' +
    '.mzg-r{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap}.mzg-r button{flex:1;min-width:110px;font:inherit;font-size:15px;padding:12px;border-radius:10px;border:1px solid var(--line,#C9D0D9);background:var(--surface,#F4F6F8);color:inherit}' +
    '.mzg-r .p{background:var(--accent,#2446A8);color:var(--accent-ink,#fff);border-color:transparent}.mzg-m{min-height:20px;font-size:14px;margin-top:10px}.mzg-m.e{color:var(--danger,#B3261E)}' +
    '.mzg-adv{margin-top:8px;font-size:13px}.mzg-adv summary{color:var(--muted,#667080);cursor:pointer}';
  function el(tag, attrs, kids) { var e = document.createElement(tag); for (var k in attrs || {}) { if (k === 'text') e.textContent = attrs[k]; else if (k.indexOf('on') === 0) e.addEventListener(k.slice(2), attrs[k]); else e.setAttribute(k, attrs[k]) } (kids || []).forEach(function (c) { e.append(c) }); return e }
  function openConnect() {
    if (document.querySelector('.mzg-s')) return;
    if (!document.getElementById('mzg-css')) document.head.append(el('style', { id: 'mzg-css', text: CSS }));
    var c = CFG || DEF;
    var tok = el('input', { type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'github_pat_…' });
    var own = el('input', { value: c.owner || DEF.owner }), rep = el('input', { value: c.repo || DEF.repo }), br = el('input', { value: c.branch || DEF.branch });
    var msg = el('div', { class: 'mzg-m' });
    var wrap = el('div', { class: 'mzg-s', dir: 'rtl' });
    function close() { wrap.remove() }
    async function connect() {
      var t = tok.value.trim(); if (!t && CFG) t = CFG.token;
      if (!t) { msg.className = 'mzg-m e'; msg.textContent = 'الصق المفتاح أولًا — Paste the token first.'; return }
      var cfg = { token: t, owner: own.value.trim(), repo: rep.value.trim(), branch: br.value.trim() || 'main' };
      msg.className = 'mzg-m'; msg.textContent = 'بيتأكد… Checking…';
      try {
        var r = await fetch(API + '/repos/' + cfg.owner + '/' + cfg.repo, { cache: 'no-store', headers: { 'Authorization': 'Bearer ' + t, 'Accept': 'application/vnd.github+json' } });
        if (r.status === 401) throw new Error('المفتاح مرفوض — the token was rejected.');
        if (r.status === 404) throw new Error('المفتاح مش شايف ' + cfg.repo + ' — the token cannot see this repository.');
        if (!r.ok) throw new Error('GitHub ' + r.status);
        var j = await r.json(); if (j.permissions && j.permissions.push === false) throw new Error('المفتاح للقراءة بس — give it Contents: Read and write.');
        localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); localStorage.removeItem(SKIP_KEY);
        msg.textContent = 'تمام ✓ Connected'; setTimeout(function () { location.reload() }, 500);
      } catch (e) { msg.className = 'mzg-m e'; msg.textContent = (e && e.message) || 'Error' }
    }
    var kids = [
      el('h2', { text: CFG ? 'متصل بـ GitHub' : 'اربط مشهد بـ GitHub' }),
      el('p', { text: CFG ? ('السيناريوهات بتتحفظ في ' + CFG.owner + '/' + CFG.repo + '. تقدر تغيّر المفتاح أو تفصل.') : 'الصق المفتاح (fine-grained token) مرة واحدة، والسيناريوهات هتتحفظ في مستودعك الخاص وتوصل لأي جهاز ولـ Claude.' }),
      el('label', { text: CFG ? 'مفتاح جديد (اختياري)' : 'المفتاح — GitHub token' }), tok,
      el('details', { class: 'mzg-adv' }, [el('summary', { text: 'المستودع — Repository' }), el('label', { text: 'Owner' }), own, el('label', { text: 'Repository' }), rep, el('label', { text: 'Branch' }), br]),
      msg,
      el('div', { class: 'mzg-r' }, [
        el('button', { class: 'p', text: CFG ? 'حفظ' : 'اتصال', onclick: connect }),
        el('button', { text: CFG ? 'إغلاق' : 'بعدين', onclick: function () { if (!CFG) localStorage.setItem(SKIP_KEY, '1'); close() } })
      ].concat(CFG ? [el('button', { text: 'فصل', onclick: function () { if (confirm('فصل مشهد عن GitHub على الجهاز ده؟ السيناريوهات هتفضل في المستودع.')) { localStorage.removeItem(CFG_KEY); location.reload() } } })] : []))
    ];
    wrap.append(el('div', { class: 'mzg-c' }, kids));
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close() });
    document.body.append(wrap);
  }
  window.MashhadGH.openConnect = openConnect;
  document.addEventListener('click', function (e) { var t = e.target; if (t && t.closest && t.closest('.home .sync #syncinfo, .home .sync #dot')) openConnect() });

  /* ---------- import a full backup (.json) through the app's own Import button ---------- */
  function looksLikeBackup(o) { return o && typeof o === 'object' && Array.isArray(o.scripts) }
  async function importBackup(o) {
    var scripts = o.scripts.filter(function (s) { return s && s.id && !s.deleted && Array.isArray(s.blocks) });
    var versions = (o.versions || []).filter(function (v) { return v && v.sid && v.at && Array.isArray(v.blocks) });
    scripts.forEach(function (s) { try { Store.saveLocal(s); localStorage.removeItem('mashhad:dirty:' + s.id) } catch (e) {} });
    if (CFG) {
      var files = scripts.map(function (s) { return { path: 'scripts/' + s.id + '.json', data: s } })
        .concat(versions.map(function (v) { return { path: 'versions/' + v.sid + '_' + v.at + '.json', data: v } }));
      await commitMany(files, 'Import backup — ' + scripts.length + ' scripts, ' + versions.length + ' versions');
    } else {
      versions.forEach(function (v) { try { var k = 'mashhad:v:' + v.sid, l = JSON.parse(localStorage.getItem(k) || '[]'); if (!l.some(function (x) { return x.at === v.at })) { l.push(v); l.sort(function (a, b) { return b.at - a.at }); localStorage.setItem(k, JSON.stringify(l.slice(0, 15))) } } catch (e) {} });
    }
    return { scripts: scripts.length, versions: versions.length };
  }
  document.addEventListener('change', async function (e) {
    var fi = e.target; if (!fi || fi.id !== 'file' || !fi.files || !fi.files[0]) return;
    var f = fi.files[0]; if (!/\.json$/i.test(f.name) && f.type !== 'application/json') return;
    e.stopImmediatePropagation();
    var o = null; try { o = JSON.parse(await f.text()) } catch (x) {}
    var say = function (m, ms) { try { toast(m, ms) } catch (x) { alert(m) } };
    if (!looksLikeBackup(o)) { say('الملف ده مش نسخة احتياطية من مشهد'); return }
    say('بيستورد… Importing…', 60000);
    try { var n = await importBackup(o); var sc = document.querySelector('.scrim'); if (sc && sc.close) sc.close(); say('اتستورد ' + n.scripts + ' سيناريو و' + n.versions + ' نسخة ✓', 4000); showHome() }
    catch (x) { say('الاستيراد ما كملش: ' + ((x && x.message) || x), 6000) }
  }, true);
  function widenAccept() { var fi = document.getElementById('file'); if (fi && fi.accept.indexOf('.json') < 0) fi.accept += ',.json,application/json' }

  window.addEventListener('DOMContentLoaded', function () {
    widenAccept();
    if (!CFG && !localStorage.getItem(SKIP_KEY)) setTimeout(openConnect, 600);
  });
})();
