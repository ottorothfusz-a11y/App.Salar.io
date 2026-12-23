/* Salar Azimi OS · runtime-adapter
   Het OS is gebouwd als Claude-artifact en praat met `claude.use(...)`.
   Deze adapter levert dezelfde functies, maar dan op de eigen Supabase-database:
     db        → tabel os_docs (beveiligd met RLS, live updates via Realtime)
     user      → Supabase-login (code per mail) + rol uit os_leden
     assets    → privé opslag-bucket os-assets, geserveerd via /_blob/<id> (service worker)
     downloads → gewone browserdownload
     sample    → /api/os-ai (Claude via de server, sleutel staat nooit in de browser)
     mcp       → Gmail via Edge Function os-google (rolcheck op de server); andere koppelingen volgen
   De sleutel hieronder is de publieke "publishable" sleutel; zonder login geeft die nergens toegang toe. */
window.__OS_SUPA = true;

(function () {
  'use strict';
  const SB_URL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co';
  const SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
  const BUCKET = 'os-assets';

  /* ------------------------------------------------------------ backend */
  // Een backend heeft: ready(), uid(), lid(), read(col,id), list(col), write(col,id,data), patch(col,id,data),
  // remove(col,id), watch(cb) -> unsub, upload(file) -> id, token()
  function supabaseBackend() {
    const sb = window.supabase.createClient(SB_URL, SB_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: 'os-auth', detectSessionInUrl: false },
    });
    let session = null, lid = null;
    const listeners = new Set();
    let channel = null;
    let rtOk = false, rtSeen = false; // Realtime-verbinding gezond?
    const B = {
      sb,
      async ready() {
        // Bij een drukke database kan de eerste poging mislukken: een paar keer opnieuw proberen
        // voordat iemand het inlogscherm krijgt.
        const opgeslagen = () => { try { return Object.keys(localStorage).some(k => k === 'os-auth' || /^sb-.*-auth-token$/.test(k)); } catch (e) { return false; } };
        // Knop "Direct inloggen" uit de uitnodigingsmail: ?inlog=<sleutel> eenmalig inwisselen voor een sessie.
        try {
          const u = new URL(location.href), h = u.searchParams.get('inlog');
          if (h) {
            u.searchParams.delete('inlog'); history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
            const { error: ve } = await sb.auth.verifyOtp({ token_hash: h, type: 'magiclink' });
            if (ve) window.__OS_INLOG_FOUT__ = 'De inloglink is al gebruikt of verlopen. Vul je e-mailadres in, dan krijg je een code.';
          } else if (u.searchParams.get('uitnodiging')) {
            const w = u.searchParams.get('uitnodiging');
            window.__OS_INLOG_FOUT__ = w === 'verlopen' ? 'Je uitnodigingslink is verlopen. Vul je e-mailadres in, dan krijg je een code.' : w === 'geen-toegang' ? 'Deze uitnodiging is niet meer actief. Vraag Alexander om je opnieuw uit te nodigen.' : 'De inloglink werkte niet. Vul je e-mailadres in, dan krijg je een code.';
            u.searchParams.delete('uitnodiging'); u.searchParams.delete('e'); history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
          }
        } catch (e) { console.warn('inlog', e); }
        for (let poging = 0; poging < 4; poging++) {
          const { data, error } = await sb.auth.getSession();
          session = data && data.session;
          if (session || !opgeslagen() || (error && !/fetch|network|timeout|50\d|52\d/i.test(String(error.message || error.status || '')))) break;
          await new Promise(r => setTimeout(r, 1500 * (poging + 1)));
        }
        if (!session) return false;
        let rows = null, error = null;
        for (let poging = 0; poging < 4; poging++) {
          ({ data: rows, error } = await sb.rpc('os_ik'));
          if (!error) break;
          await new Promise(r => setTimeout(r, 1500 * (poging + 1)));
        }
        if (error) throw error;
        lid = rows || null;
        sb.auth.onAuthStateChange((_e, s) => { session = s; sendToken(); });
        sendToken();
        return true;
      },
      uid: () => session && session.user.id,
      email: () => session && session.user.email,
      lid: () => lid,
      token: () => session && session.access_token,
      async read(col, id) {
        const { data, error } = await sb.from('os_docs').select('data').eq('col', col).eq('id', id).maybeSingle();
        if (error) throw error;
        return data ? data.data : null;
      },
      async list(col) {
        const out = []; let from = 0; const step = 1000;
        for (;;) {
          const { data, error } = await sb.from('os_docs').select('id,data').eq('col', col).order('id').range(from, from + step - 1);
          if (error) throw error;
          out.push(...data);
          if (data.length < step) break;
          from += step;
        }
        return out;
      },
      async write(col, id, data) {
        const { error } = await sb.from('os_docs').upsert({ col, id, data, updated_by: B.uid() });
        if (error) throw error;
      },
      async patch(col, id, part) {
        const { error } = await sb.rpc('os_patch', { p_col: col, p_id: id, p_part: part });
        if (error) throw error;
      },
      async remove(col, id) {
        const { error } = await sb.from('os_docs').delete().eq('col', col).eq('id', id);
        if (error) throw error;
      },
      rtOk: () => rtOk,
      watch(cb) {
        listeners.add(cb);
        if (!channel) {
          channel = sb.channel('os_docs')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'os_docs' }, p => {
              const row = p.new && p.new.col ? p.new : p.old;
              if (row && row.col) listeners.forEach(f => { try { f(row.col, row.id) } catch (e) { console.error(e) } });
            })
            .subscribe(st => {
              const was = rtOk; rtOk = st === 'SUBSCRIBED';
              if (rtOk && !was && rtSeen) listeners.forEach(f => { try { f('*', null) } catch (e) { console.error(e) } }); // weer verbonden: één keer bijlezen
              if (rtOk) rtSeen = true;
            });
        }
        return () => listeners.delete(cb);
      },
      async upload(file) {
        const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)) + extOf(file);
        const { error } = await sb.storage.from(BUCKET).upload(id, file, { contentType: file.type || 'application/octet-stream', upsert: false });
        if (error) throw error;
        return id;
      },
    };
    function sendToken() {
      if (!navigator.serviceWorker || !navigator.serviceWorker.controller) return;
      navigator.serviceWorker.controller.postMessage({ t: 'token', token: session && session.access_token, url: SB_URL, bucket: BUCKET });
    }
    B.sendToken = sendToken;
    return B;
  }
  const extOf = f => { const m = /\.[a-z0-9]{1,5}$/i.exec((f && f.name) || ''); return m ? m[0].toLowerCase() : ''; };

  /* ------------------------------------------------------------ Firestore-achtige db */
  function splitPath(p) {
    const s = String(p).split('/').filter(Boolean);
    return { col: s.slice(0, -1).join('/'), id: s[s.length - 1] };
  }
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const META = { fromCache: false, hasPendingWrites: false };
  function docSnap(id, data) { return { id, exists: data != null, metadata: META, data: () => clone(data) || undefined, get: k => (data || {})[k] }; }
  function querySnap(rows) {
    const docs = rows.map(r => docSnap(r.id, r.data));
    return { docs, size: docs.length, empty: !docs.length, metadata: META, forEach: f => docs.forEach(f) };
  }
  const newId = () => {
    const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; let s = '';
    const r = crypto.getRandomValues(new Uint8Array(20)); for (const x of r) s += a[x % a.length]; return s;
  };

  function makeDb(B) {
    // lokale cache + abonnementen per collectie/document
    const subs = new Map(); // key -> {kind,col,id,fns:Set}
    let pending = new Set(), timer = null;
    const flush = () => {
      timer = null; const cols = pending; pending = new Set();
      subs.forEach(s => { if (cols.has(s.col) || cols.has(s.col + '/' + s.id)) refresh(s); });
    };
    const touch = (col, id) => { if (col === '*') { subs.forEach(refresh); return; } pending.add(col); if (id) pending.add(col + '/' + id); if (!timer) timer = setTimeout(flush, 120); };
    B.watch(touch);
    // Vangnet: werkt Realtime, dan komen wijzigingen vanzelf binnen en lezen we maar elke 10 minuten alles bij.
    // Valt Realtime weg, dan elke 60 s. Alleen als het scherm zichtbaar is (spaart de database).
    let laatst = Date.now();
    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const wacht = (B.rtOk && B.rtOk()) ? 600000 : 60000;
      if (Date.now() - laatst < wacht) return;
      laatst = Date.now(); subs.forEach(refresh);
    }, 15000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - laatst > 120000) { laatst = Date.now(); subs.forEach(refresh); } });

    async function refresh(s) {
      try {
        const snap = s.kind === 'c' ? querySnap(await B.list(s.col)) : docSnap(s.id, await B.read(s.col, s.id));
        s.fns.forEach(f => { try { f(snap) } catch (e) { console.error(e) } });
      } catch (e) { s.errs.forEach(f => { try { f(e) } catch (_) {} }); }
    }
    function subscribe(kind, col, id, fn, err) {
      const key = kind + ':' + col + (id ? '/' + id : '');
      let s = subs.get(key);
      if (!s) { s = { kind, col, id, fns: new Set(), errs: new Set() }; subs.set(key, s); }
      s.fns.add(fn); if (err) s.errs.add(err);
      refresh({ ...s, fns: new Set([fn]), errs: new Set(err ? [err] : []) });
      return () => { s.fns.delete(fn); if (err) s.errs.delete(err); if (!s.fns.size) subs.delete(key); };
    }
    const after = (col, id) => { touch(col, id); };

    // De wachtwoordkluis wordt niet meer gebruikt (inloggen gaat met een mailcode): nooit wachtwoorden opslaan.
    const KLUIS = c => c === 'pwvault' || c.startsWith('pwvault/');
    function docRef(path) {
      const { col, id } = splitPath(path);
      if (KLUIS(col)) return { id, path: col + '/' + id, get: async () => docSnap(id, null), set: async () => {}, update: async () => {}, delete: async () => {}, onSnapshot(fn) { setTimeout(() => fn(docSnap(id, null))); return () => {}; }, collection: sub => colRef(col + '/' + id + '/' + sub) };
      return {
        id, path: col + '/' + id,
        async get() { return docSnap(id, await B.read(col, id)); },
        async set(data, opts) {
          if (opts && opts.merge) { await B.patch(col, id, clone(data) || {}); }
          else await B.write(col, id, clone(data) || {});
          after(col, id);
        },
        async update(part) { await B.patch(col, id, clone(part) || {}); after(col, id); },
        async delete() { await B.remove(col, id); after(col, id); },
        onSnapshot(fn, err) { return subscribe('d', col, id, fn, err); },
        collection(sub) { return colRef(col + '/' + id + '/' + sub); },
      };
    }
    function colRef(path) {
      const col = String(path).split('/').filter(Boolean).join('/');
      if (KLUIS(col)) return { id: col.split('/').pop(), path: col, doc: id => docRef(col + '/' + (id || newId())), add: async () => docRef(col + '/' + newId()), get: async () => querySnap([]), onSnapshot(fn) { setTimeout(() => fn(querySnap([]))); return () => {}; } };
      return {
        id: col.split('/').pop(), path: col,
        doc(id) { return docRef(col + '/' + (id || newId())); },
        async add(data) { const id = newId(); await B.write(col, id, clone(data) || {}); after(col, id); return docRef(col + '/' + id); },
        async get() { return querySnap(await B.list(col)); },
        onSnapshot(fn, err) { return subscribe('c', col, null, fn, err); },
      };
    }
    return { doc: docRef, collection: colRef };
  }

  /* ------------------------------------------------------------ overige onderdelen */
  function makeUser(B) {
    const l = () => B.lid() || {};
    return {
      // het eigen id is het oude Claude-id (u_...) als die er is: zo blijven alle bestaande documenten van jou
      id: async () => l().id || B.uid(),
      isOwner: async () => l().rol === 'eigenaar',
      canEdit: async () => l().rol === 'eigenaar' || l().rol === 'editor',
      me: async () => {
        const em = B.email() || '';
        const vb = em.split('@')[0].split(/[._-]/)[0];
        return { id: l().id || B.uid(), name: l().naam || (vb ? vb[0].toUpperCase() + vb.slice(1) : ''), email: em };
      },
    };
  }
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = filename || 'download'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    },
  };
  function makeSample(B) {
    const call = async (prompt, opts) => {
      const images = [];
      for (const b of ((opts && opts.images) || []).slice(0, 5)) {
        const buf = new Uint8Array(await b.arrayBuffer()); let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        images.push({ type: b.type || 'image/jpeg', data: btoa(s) });
      }
      const r = await fetch('/api/os-ai', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + B.token() }, body: JSON.stringify({ prompt, images }) });
      if (r.status === 404 || r.status === 501) throw { code: 'not_granted' };
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) throw { code: (j && j.code) || 'invalid_json' };
      return j.result;
    };
    return { json: call, limits: async () => ({ images: { maxCount: 5 } }) };
  }
  function makeAssets(B) { return { upload: async f => ({ id: await B.upload(f) }) }; }

  /* ------------------------------------------------------------ inloggen */
  function loginScreen(sb, melding) {
    return new Promise(done => {
      const w = document.createElement('div');
      w.id = 'osLogin';
      w.innerHTML = `<style>
#osLogin{--bg:#F5F4F0;--t1:#1D1D1F;--t2:#6E6E73;--t3:#A1A1A6;--glass:rgba(255,255,255,.66);--glass-hair:rgba(40,35,25,.09);--fill:rgba(120,120,128,.10);
 --spec:inset 0 1px 0 rgba(255,255,255,.9),inset 0 0 0 .5px rgba(255,255,255,.55);--shl:0 2px 6px rgba(20,15,5,.06),0 24px 64px -16px rgba(20,15,5,.22);
 --btn:#0C0C0E;--btn-t:#fff;--acc:#97721F;--crit:#D70015;
 --ambient:radial-gradient(1100px 700px at 8% -10%,rgba(235,212,154,.42),transparent 60%),radial-gradient(900px 640px at 100% 0%,rgba(201,162,74,.16),transparent 62%),radial-gradient(1200px 900px at 70% 110%,rgba(170,140,90,.14),transparent 60%);
 position:fixed;inset:0;z-index:99999;display:grid;place-items:center;padding:20px;background:var(--ambient),var(--bg);
 font:15px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Helvetica Neue",system-ui,sans-serif;letter-spacing:-.011em;color:var(--t1);-webkit-font-smoothing:antialiased}
@media (prefers-color-scheme:dark){#osLogin{--bg:#0B0B0D;--t1:#F2F1EE;--t2:#A8A59E;--t3:#6F6D68;--glass:rgba(30,30,33,.58);--glass-hair:rgba(255,255,255,.08);--fill:rgba(118,118,128,.20);
 --spec:inset 0 1px 0 rgba(255,255,255,.10),inset 0 0 0 .5px rgba(255,255,255,.06);--shl:0 2px 8px rgba(0,0,0,.4),0 30px 80px -16px rgba(0,0,0,.8);
 --btn:linear-gradient(135deg,#F3E0A6 0%,#D4AE57 45%,#A9812E 100%);--btn-t:#1a1405;--acc:#EBD49A;--crit:#FF6961;
 --ambient:radial-gradient(1000px 680px at 6% -12%,rgba(201,162,74,.20),transparent 60%),radial-gradient(900px 600px at 100% 4%,rgba(151,114,31,.12),transparent 62%),radial-gradient(1200px 900px at 70% 115%,rgba(120,90,40,.12),transparent 60%)}}
#osLogin *{box-sizing:border-box}
#osLogin .k{width:100%;max-width:392px;padding:30px 26px 22px;border-radius:28px;background:var(--glass);-webkit-backdrop-filter:saturate(180%) blur(28px);backdrop-filter:saturate(180%) blur(28px);
 box-shadow:var(--spec),0 0 0 .5px var(--glass-hair),var(--shl);animation:olIn .5s cubic-bezier(.32,.72,0,1)}
@keyframes olIn{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:none}}
#osLogin .mono{width:64px;height:64px;margin:0 auto 16px;border-radius:18px;display:grid;place-items:center;overflow:hidden;
 background:radial-gradient(120% 140% at 0% 0%,#26221a 0%,#121214 45%,#0b0b0d 100%);box-shadow:0 0 0 .5px rgba(235,212,154,.35),inset 0 1px 0 rgba(255,255,255,.08),0 10px 26px -8px rgba(0,0,0,.45)}
#osLogin .mono img{width:100%;height:100%;object-fit:cover}
#osLogin h1{all:unset;display:block;text-align:center;font:650 24px/1.2 -apple-system,BlinkMacSystemFont,"SF Pro Display","Inter Tight","Inter",system-ui,sans-serif!important;letter-spacing:-.022em;color:var(--t1)!important;-webkit-text-fill-color:var(--t1)!important;background:none!important}
#osLogin h1 em{font-style:normal;color:var(--acc)!important;-webkit-text-fill-color:var(--acc)!important}
#osLogin p.s{margin:6px 0 22px;color:var(--t2);text-align:center;font-size:14px}
#osLogin label{display:block;font-size:12.5px;color:var(--t2);font-weight:600;margin:0 0 7px 4px}
#osLogin input{width:100%;height:48px;border-radius:14px;border:0;padding:0 16px;background:var(--fill);color:var(--t1);font:inherit;font-size:16px;outline:none;box-shadow:inset 0 0 0 .5px var(--glass-hair);transition:box-shadow .2s}
#osLogin input:focus{box-shadow:inset 0 0 0 1.5px var(--acc),0 0 0 4px color-mix(in srgb,var(--acc) 18%,transparent)}
#osLogin input#olK{text-align:center;letter-spacing:.35em;font-weight:600;font-size:20px}
#osLogin button{width:100%;height:48px;margin-top:14px;border:0;border-radius:999px;background:var(--btn);color:var(--btn-t);font:inherit;font-weight:600;font-size:15px;cursor:pointer;
 box-shadow:inset 0 1px 0 rgba(255,255,255,.18),0 6px 18px -6px rgba(0,0,0,.35);transition:transform .15s cubic-bezier(.34,1.36,.64,1),opacity .15s}
#osLogin button:active{transform:scale(.98)}#osLogin button:disabled{opacity:.6;cursor:default}
#osLogin .olmsg{all:unset;display:block;min-height:20px;margin-top:14px;font-size:13px;color:var(--t2);text-align:center}#osLogin .olmsg.b{color:var(--crit)}
#osLogin .olf{all:unset;display:block;margin-top:18px;text-align:center;font-size:12px;color:var(--t3)}</style>
<div class="k"><div class="mono"><img src="/os/logo.png" alt=""></div><h1>Salar Azimi <em>OS</em></h1><p class="s">Log in met je e-mailadres. Je krijgt een inlogcode per mail (afzender Infoscale).</p>
<form id="olM"><label for="olE">E-mailadres</label><input id="olE" type="email" autocomplete="email" placeholder="naam@bedrijf.nl" required><button>Stuur code</button></form>
<form id="olC" hidden><label for="olK">Code uit je mail</label><input id="olK" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="••••••••"><button>Inloggen</button></form>
<div class="olmsg" id="olMsg"></div><div class="olf">app.salarazimi.nl</div></div>`;
      document.body.appendChild(w);
      const msg = (t, b) => { const m = w.querySelector('#olMsg'); m.textContent = t || ''; m.className = 'olmsg' + (b ? ' b' : ''); };
      if (melding) msg(melding, true);
      let mail = '';
      w.querySelector('#olM').onsubmit = async e => {
        e.preventDefault(); mail = w.querySelector('#olE').value.trim().toLowerCase();
        const bt = e.target.querySelector('button'); bt.disabled = true;
        const { error } = await sb.auth.signInWithOtp({ email: mail, options: { shouldCreateUser: false } });
        bt.disabled = false;
        if (error) return msg(/not found|not allowed|signups/i.test(error.message) ? 'Dit adres heeft geen toegang. Vraag Alexander of Otto om een uitnodiging.' : error.message, true);
        w.querySelector('#olM').hidden = true; w.querySelector('#olC').hidden = false; w.querySelector('#olK').focus();
        msg('Code verstuurd naar ' + mail + '. Check ook je spam.');
      };
      w.querySelector('#olC').onsubmit = async e => {
        e.preventDefault(); const code = w.querySelector('#olK').value.replace(/\D/g, '');
        for (const type of ['email', 'magiclink', 'invite', 'signup']) {
          const { error } = await sb.auth.verifyOtp({ email: mail, token: code, type });
          if (!error) { w.remove(); return done(); }
        }
        msg('Deze code klopt niet of is verlopen.', true);
      };
    });
  }

  /* ------------------------------------------------------------ opstarten */
  // De app vraagt `claude.use(...)` direct bij het laden. We geven één belofte terug die pas
  // vervult als de gebruiker is ingelogd en toegang heeft.
  let bootP = null;
  function boot() {
    if (bootP) return bootP;
    bootP = (async () => {
      const B = window.__OS_BACKEND__ ? window.__OS_BACKEND__ : supabaseBackend();
      if (navigator.serviceWorker && !window.__OS_BACKEND__) {
        try { await navigator.serviceWorker.register('/os/sw.js', { scope: '/os' }); await navigator.serviceWorker.ready; } catch (e) { console.warn('sw', e); }
      }
      let melding = '';
      for (let eerste = true;; eerste = false) {
        let ok = false;
        try { ok = await B.ready(); } catch (e) { melding = 'Er ging iets mis bij het laden van je account.'; console.error(e); }
        if (ok && B.lid() && B.lid().actief !== false) {
          if (B.lid().rol === 'deelnemer' && location.hash !== '#deelnemer') { location.hash = 'deelnemer'; location.reload(); await new Promise(() => {}); }
          break;
        }
        if (ok) { melding = 'Je bent ingelogd, maar dit account heeft (nog) geen toegang tot het OS. Vraag Alexander of Otto om je toe te voegen.'; await B.sb.auth.signOut(); }
        if (eerste && window.__OS_INLOG_FOUT__) { melding = melding || window.__OS_INLOG_FOUT__; window.__OS_INLOG_FOUT__ = ''; }
        await loginScreen(B.sb, melding);
        melding = '';
      }
      if (B.sendToken && navigator.serviceWorker) {
        B.sendToken();
        navigator.serviceWorker.addEventListener('controllerchange', B.sendToken);
        navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.t === 'need-token') B.sendToken(); });
      }
      setTimeout(() => { toegangKnop(B); koppelKnop(B); versieKnop(B); beheerDock(); testBalk(); }, 1500);
      return { B, db: makeDb(B), user: makeUser(B), assets: makeAssets(B), sample: makeSample(B), mcp: makeMcp(B) };
    })();
    return bootP;
  }

  /* ------------------------------------------------------------ toegangsbeheer (eigenaar) */
  async function uCall(B, body) {
    try {
      const { data } = await B.sb.auth.getSession();
      const t = data && data.session && data.session.access_token;
      if (!t) return { ok: false, fout: 'Niet ingelogd' };
      const r = await fetch(SB_URL + '/functions/v1/os-uitnodiging', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, apikey: SB_KEY }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => null);
      return j || { ok: false, fout: 'Server gaf geen antwoord (' + r.status + ')' };
    } catch (e) { return { ok: false, fout: 'Server niet bereikbaar' }; }
  }
  function toegangKnop(B) {
    if (!B.sb || !B.lid() || B.lid().rol !== 'eigenaar') return;
    const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const k = document.createElement('button');
    k.id = 'osToegang'; k.type = 'button'; k.textContent = 'Toegang';
    k.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:9990;height:34px;padding:0 14px;border-radius:999px;border:0;background:rgba(255,255,255,.62);-webkit-backdrop-filter:saturate(180%) blur(20px);backdrop-filter:saturate(180%) blur(20px);box-shadow:inset 0 1px 0 rgba(255,255,255,.9),0 0 0 .5px rgba(40,35,25,.12),0 8px 24px -10px rgba(20,15,5,.35);color:#1D1D1F;font:600 12.5px -apple-system,BlinkMacSystemFont,Inter,sans-serif;cursor:pointer';
    document.body.appendChild(k);
    k.onclick = async () => {
      const w = document.createElement('div');
      w.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.6);display:grid;place-items:center;padding:16px;font:14px Inter,-apple-system,sans-serif';
      const teken = async (melding) => {
        const { data, error } = await B.sb.rpc('os_leden_lijst');
        const rij = l => `<tr><td style="padding:8px 6px"><b>${esc(l.naam || '')}</b><div style="color:#A3A3AC;font-size:12.5px">${esc(l.email)}${l.account ? '' : ' · nog niet ingelogd'}</div></td>
          <td style="padding:8px 6px"><select data-rol="${esc(l.email)}" style="background:#0B0B0D;color:#F2F2F4;border:1px solid #26262C;border-radius:8px;padding:5px">${['eigenaar', 'editor', 'lid', 'deelnemer'].map(r => `<option ${r === l.rol ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
          <td style="padding:8px 6px;white-space:nowrap">${l.actief ? `<button data-mail="${esc(l.email)}" title="Stuur de uitnodiging met de knop Direct inloggen opnieuw" style="background:none;border:1px solid #26262C;border-radius:8px;color:#C9A24A;padding:5px 9px;cursor:pointer;margin-right:6px">Mail</button>` : ''}<button data-aan="${esc(l.email)}" data-v="${l.actief ? 0 : 1}" style="background:none;border:1px solid #26262C;border-radius:8px;color:${l.actief ? '#d03b3b' : '#F2F2F4'};padding:5px 9px;cursor:pointer">${l.actief ? 'Uitzetten' : 'Aanzetten'}</button></td></tr>`;
        w.innerHTML = `<div style="width:min(640px,100%);max-height:90vh;overflow:auto;background:#131316;border:1px solid #26262C;border-radius:14px;padding:20px;color:#F2F2F4">
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0;font-size:18px">Toegang tot het OS</h2><button data-dicht style="background:none;border:0;color:#A3A3AC;font-size:18px;cursor:pointer">✕</button></div>
          <p style="color:#A3A3AC;margin:6px 0 14px;font-size:13px">Eigenaar: alles. Editor: alles behalve de wachtwoordkluis. Lid: teamportaal (setters). Deelnemer: alleen het eigen deelnemersportaal (klanten). Bij uitnodigen gaat er automatisch een mail met de knop Direct inloggen.</p>
          ${error ? `<p style="color:#d03b3b">${esc(error.message)}</p>` : `<table style="width:100%;border-collapse:collapse">${(data || []).map(rij).join('')}</table>`}
          <form id="osNieuw" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:16px">
            <input name="naam" placeholder="Naam" style="flex:1 1 140px;background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:9px;color:#F2F2F4">
            <input name="email" type="email" placeholder="E-mailadres" required style="flex:2 1 200px;background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:9px;color:#F2F2F4">
            <select name="rol" style="background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:9px;color:#F2F2F4"><option>deelnemer</option><option>lid</option><option>editor</option><option>eigenaar</option></select>
            <button style="background:#C9A24A;color:#1B1B1B;border:0;border-radius:10px;padding:0 14px;font-weight:650;cursor:pointer">Uitnodigen</button></form>
          <div style="margin-top:10px"><button data-test style="background:none;border:1px solid #26262C;border-radius:10px;color:#F2F2F4;padding:7px 12px;cursor:pointer;font-size:13px">Testmail naar mij</button> <span style="color:#A3A3AC;font-size:12.5px">zo ziet de uitnodiging eruit, met een werkende inlogknop</span></div>
          <p style="min-height:18px;margin:10px 0 0;font-size:13px;color:#A3A3AC">${esc(melding || '')}</p></div>`;
        w.querySelector('[data-dicht]').onclick = () => w.remove();
        const zet = async (l, wijz) => { const { data: r, error: e } = await B.sb.rpc('os_lid_zet', { p_email: l.email, p_naam: l.naam, p_rol: wijz.rol || l.rol, p_actief: wijz.actief == null ? l.actief : wijz.actief }); teken(e ? e.message : (r && r.ok ? 'Bijgewerkt.' : (r && r.reden) || 'Niet gelukt.')); };
        w.querySelectorAll('[data-rol]').forEach(s => s.onchange = () => zet((data || []).find(x => x.email === s.dataset.rol), { rol: s.value }));
        w.querySelectorAll('[data-aan]').forEach(b => b.onclick = () => zet((data || []).find(x => x.email === b.dataset.aan), { actief: b.dataset.v === '1' }));
        w.querySelectorAll('[data-mail]').forEach(b => b.onclick = async () => {
          b.disabled = true; b.textContent = '…';
          const r = await uCall(B, { action: 'uitnodig', email: b.dataset.mail, alleenMail: true });
          teken(r.ok ? 'Uitnodiging opnieuw gestuurd naar ' + b.dataset.mail + '.' : 'Mail ging niet weg: ' + r.fout);
        });
        w.querySelector('[data-test]').onclick = async e => {
          e.target.disabled = true; e.target.textContent = 'Versturen…';
          const r = await uCall(B, { action: 'test', rol: w.querySelector('#osNieuw').rol.value });
          teken(r.ok ? 'Testmail gestuurd naar ' + r.naar + '. Check je inbox (en eventueel spam).' : 'Testmail ging niet weg: ' + r.fout);
        };
        w.querySelector('#osNieuw').onsubmit = async e => {
          e.preventDefault(); const f = e.target; const email = f.email.value.trim().toLowerCase();
          const knop = f.querySelector('button'); knop.disabled = true; knop.textContent = 'Bezig…';
          const r = await uCall(B, { action: 'uitnodig', email, naam: f.naam.value.trim(), rol: f.rol.value });
          teken(r.ok ? 'Uitgenodigd. ' + email + ' krijgt nu een mail met de knop Direct inloggen.' : 'Niet gelukt: ' + r.fout);
        };
      };
      document.body.appendChild(w); teken('');
    };
  }


  /* ------------------------------------------------------------ beheerknop (alleen eigenaar)
     De losse knoppen Versies, Koppelingen en Toegang gaan in één klein rondje. Dat rondje verdwijnt
     in het deelnemersportaal en zodra er een scherm over de hele pagina ligt (zoals Bekijk als). */
  function beheerDock() {
    const knoppen = ['osVersies', 'osKoppel', 'osToegang'].map(id => document.getElementById(id)).filter(Boolean);
    if (!knoppen.length || document.getElementById('osDock')) return;
    const css = document.createElement('style');
    css.textContent = `
#osDock{position:fixed;right:14px;bottom:calc(env(safe-area-inset-bottom,0px) + 14px);z-index:9990;display:flex;flex-direction:column;align-items:flex-end;gap:8px;font:600 13px -apple-system,BlinkMacSystemFont,Inter,sans-serif;transition:opacity .2s}
#osDock.weg{opacity:0;pointer-events:none}
#osDock .dk-menu{display:none;flex-direction:column;gap:2px;padding:6px;border-radius:16px;background:rgba(255,255,255,.78);-webkit-backdrop-filter:saturate(180%) blur(24px);backdrop-filter:saturate(180%) blur(24px);box-shadow:inset 0 1px 0 rgba(255,255,255,.9),0 0 0 .5px rgba(40,35,25,.14),0 18px 40px -14px rgba(20,15,5,.4)}
#osDock.open .dk-menu{display:flex}
#osDock .dk-menu button{all:unset;box-sizing:border-box;cursor:pointer;padding:10px 16px;border-radius:11px;color:#1D1D1F;font:600 14px -apple-system,BlinkMacSystemFont,Inter,sans-serif;min-width:150px}
#osDock .dk-menu button:hover{background:rgba(0,0,0,.06)}
#osDock .dk-rond{all:unset;cursor:pointer;width:38px;height:38px;border-radius:50%;display:grid;place-items:center;background:rgba(255,255,255,.7);-webkit-backdrop-filter:saturate(180%) blur(20px);backdrop-filter:saturate(180%) blur(20px);box-shadow:inset 0 1px 0 rgba(255,255,255,.9),0 0 0 .5px rgba(40,35,25,.14),0 8px 22px -10px rgba(20,15,5,.4);color:#6E6E73}
#osDock .dk-rond:hover{color:#1D1D1F}
@media (max-width:820px){#osDock{bottom:calc(env(safe-area-inset-bottom,0px) + 104px);right:10px}#osDock .dk-rond{width:34px;height:34px}}`;
    document.head.appendChild(css);
    const dock = document.createElement('div'); dock.id = 'osDock';
    const menu = document.createElement('div'); menu.className = 'dk-menu';
    knoppen.forEach(k => { k.removeAttribute('style'); menu.appendChild(k); k.addEventListener('click', () => dock.classList.remove('open')); });
    const rond = document.createElement('button'); rond.type = 'button'; rond.className = 'dk-rond'; rond.title = 'Beheer (alleen eigenaar)';
    rond.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';
    rond.onclick = e => { e.stopPropagation(); dock.classList.toggle('open'); };
    document.addEventListener('click', e => { if (!dock.contains(e.target)) dock.classList.remove('open'); });
    dock.append(menu, rond); document.body.appendChild(dock);
    // Verbergen in het deelnemersportaal en als er een volledig scherm overheen ligt (Bekijk als, rondleiding, pop-ups).
    const bedekt = () => {
      if (/deelnemer/i.test(location.hash)) return true;
      const vw = innerWidth, vh = innerHeight;
      for (const el of document.body.children) {
        if (el === dock || el.id === 'osTestBalk' || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < .05 || cs.pointerEvents === 'none') continue;
        const r = el.getBoundingClientRect();
        if (r.width >= vw * .9 && r.height >= vh * .85) return true;
      }
      return false;
    };
    const kijk = () => { const w = bedekt(); dock.classList.toggle('weg', w); if (w) dock.classList.remove('open'); };
    setInterval(kijk, 600); addEventListener('hashchange', kijk); kijk();
  }

  /* ------------------------------------------------------------ versies (uploaden, testen, live zetten) */
  const VFN_URL = SB_URL + '/functions/v1/os-versie';
  async function vCall(B, body) {
    const { data } = await B.sb.auth.getSession();
    const t = data && data.session && data.session.access_token;
    if (!t) throw { message: 'Niet ingelogd' };
    let r; try { r = await fetch(VFN_URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, apikey: SB_KEY }, body: JSON.stringify(body) }); }
    catch (e) { throw { message: 'Server niet bereikbaar' }; }
    let j = null; try { j = await r.json(); } catch (e) { /* */ }
    if (!j) throw { message: 'Leeg antwoord van de server' };
    if (j.error) throw { message: j.error.message || j.error.code };
    return j;
  }
  function testBalk() {
    const id = window.__OS_TESTVERSIE; if (!id) return;
    const b = document.createElement('div');
    b.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99997;display:flex;gap:10px;align-items:center;padding:8px 10px 8px 16px;border-radius:999px;background:rgba(255,159,10,.92);color:#1D1D1F;font:600 13px -apple-system,BlinkMacSystemFont,Inter,sans-serif;box-shadow:0 10px 30px -10px rgba(0,0,0,.35)';
    b.innerHTML = '<span>Testversie · de data is wel echt</span><a href="/os" style="background:rgba(255,255,255,.8);color:#1D1D1F;text-decoration:none;border-radius:999px;padding:5px 12px">Naar live</a>';
    document.body.appendChild(b);
  }
  function versieKnop(B) {
    if (!B.sb || !B.lid() || B.lid().rol !== 'eigenaar' || window.__OS_TESTVERSIE) return;
    const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const k = document.createElement('button');
    k.id = 'osVersies'; k.type = 'button'; k.textContent = 'Versies';
    const t = document.getElementById('osToegang'), kp = document.getElementById('osKoppel');
    k.style.cssText = (t ? t.style.cssText : '') + ';right:' + (18 + (t ? t.offsetWidth + 8 : 0) + (kp ? kp.offsetWidth + 8 : 0)) + 'px';
    document.body.appendChild(k);
    const tijd = v => { try { return new Date(v).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
    const kb = (k2) => ({ test: ['Test', '#FF9F0A'], live: ['Live', '#30A46C'], oud: ['Oud', '#8E8E93'], afgewezen: ['Afgewezen', '#E5484D'] }[k2] || [k2, '#8E8E93']);
    const btn = (p) => `border:0;border-radius:999px;padding:8px 14px;font-weight:600;font-size:13px;cursor:pointer;${p ? 'background:#1F7AE0;color:#fff' : 'background:rgba(0,0,0,.06);color:#1D1D1F'}`;
    k.onclick = () => {
      const w = document.createElement('div');
      w.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(20,30,50,.28);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);display:grid;place-items:center;padding:16px;font:14px -apple-system,BlinkMacSystemFont,Inter,sans-serif';
      w.addEventListener('click', e => { if (e.target === w) w.remove(); });
      document.body.appendChild(w);
      const teken = async (melding, fout) => {
        let rows = [], ik = '', err = '';
        try { const r = await vCall(B, { action: 'lijst' }); rows = r.rows || []; ik = r.ik; } catch (e) { err = e.message; }
        const heeftLive = rows.some(r => r.status === 'live');
        const rij = r => {
          const [lab, kl] = kb(r.status); const eigen = r.door === ik;
          const mis = (r.rapport || []).filter(x => !x.ok);
          const acties = r.status === 'test'
            ? `<a href="/os?versie=${esc(r.id)}" target="_blank" rel="noopener" style="${btn(0)};text-decoration:none;display:inline-block">Bekijk test</a>`
              + (eigen ? `<span title="Zijn alle controles groen, dan gaat hij 3 minuten na uploaden vanzelf live. Anders keurt een andere eigenaar goed." style="${btn(0)};opacity:.6;cursor:default">${mis.length ? 'Wacht op goedkeuring' : 'Gaat vanzelf live (± 3–5 min)'}</span>` : `<button data-live="${esc(r.id)}" style="${btn(1)}">Live zetten</button>`)
              + `<button data-weg="${esc(r.id)}" style="${btn(0)}">Afwijzen</button>`
            : r.status === 'oud' && r.live_at ? `<button data-live="${esc(r.id)}" style="${btn(0)}">Terugzetten</button>` : '';
          return `<div style="padding:12px 14px;border-radius:16px;background:${r.status === 'live' ? 'rgba(48,164,108,.08)' : 'rgba(0,0,0,.03)'};margin-top:8px">
            <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap">
              <div><span style="display:inline-block;font-size:11.5px;font-weight:700;color:#fff;background:${kl};border-radius:999px;padding:2px 9px;margin-right:6px">${lab}</span><b>${esc(r.notitie || 'Nieuwe versie')}</b>
              <div style="color:#6E6E73;font-size:12.5px;margin-top:3px">${esc(r.door_naam || '')} · ${esc(tijd(r.created_at))}${r.live_at ? ' · live gezet ' + esc(tijd(r.live_at)) + (r.live_door_naam ? ' door ' + esc(r.live_door_naam) : '') : ''}</div></div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">${acties}</div>
            </div>
            ${mis.length ? `<div style="margin-top:8px;font-size:12.5px;color:${r.status === 'afgewezen' ? '#C4314B' : '#8A5A00'}">${r.status === 'afgewezen' ? 'Niet geschikt: ' : 'Let op: '}${mis.map(x => esc(x.naam)).join(', ')}. ${r.status === 'afgewezen' ? 'Laat Otto even kijken.' : 'Deze onderdelen werken in deze versie anders.'}</div>` : ''}
          </div>`;
        };
        w.innerHTML = `<div style="width:min(640px,100%);max-height:90vh;overflow:auto;background:rgba(255,255,255,.92);border-radius:22px;padding:22px;color:#1D1D1F;box-shadow:0 20px 60px -20px rgba(31,122,224,.35)">
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0;font-size:19px">Versies van het OS</h2><button data-dicht style="background:none;border:0;color:#6E6E73;font-size:18px;cursor:pointer">✕</button></div>
          <p style="color:#6E6E73;font-size:13px;line-height:1.5;margin:8px 0 14px">Upload een nieuwe versie (de <b>index.html</b> uit de export). Hij komt eerst als <b>test</b> klaar, met dezelfde echte data. Zijn alle controles groen, dan gaat hij na ± 3 minuten <b>vanzelf live</b> (afwijzen kan tot dan). Is er iets niet groen, dan zet een andere eigenaar hem live. Inloggen, rechten en beveiliging blijven altijd van de server.</p>
          <label data-drop style="display:block;border:1.5px dashed rgba(31,122,224,.45);border-radius:16px;padding:18px;text-align:center;cursor:pointer;background:rgba(31,122,224,.04)">
            <input type="file" accept=".html,text/html" style="display:none" data-file>
            <b data-fnaam>Kies of sleep index.html hierheen</b><div style="color:#6E6E73;font-size:12.5px;margin-top:4px">Alleen het OS-bestand, max 12 MB</div>
          </label>
          <div style="display:flex;gap:8px;margin-top:10px"><input data-notitie placeholder="Wat is er veranderd? (bijv. nieuwe KPI-tegel)" maxlength="200" style="flex:1;border:0;border-radius:12px;padding:10px 12px;background:rgba(0,0,0,.05);font:inherit"><button data-up style="${btn(1)}" disabled>Uploaden</button></div>
          <p style="min-height:18px;margin:10px 2px 0;font-size:13px;color:${fout ? '#C4314B' : '#1F7AE0'}">${esc(melding || err || '')}</p>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px"><h3 style="font-size:14px;margin:0">Geschiedenis</h3>${heeftLive ? `<button data-terug style="${btn(0)}">Terug naar vorige versie</button>` : '<span style="color:#6E6E73;font-size:12.5px">Live: vaste basisversie</span>'}</div>
          ${rows.length ? rows.map(rij).join('') : '<p style="color:#6E6E73;font-size:13px">Nog geen versies geüpload.</p>'}
        </div>`;
        w.querySelector('[data-dicht]').onclick = () => w.remove();
        const f = w.querySelector('[data-file]'), up = w.querySelector('[data-up]'), drop = w.querySelector('[data-drop]');
        let bestand = null;
        const kies = (x) => { bestand = x || null; up.disabled = !bestand; w.querySelector('[data-fnaam]').textContent = bestand ? bestand.name + ' · ' + Math.round(bestand.size / 1024) + ' KB' : 'Kies of sleep index.html hierheen'; };
        f.onchange = () => kies(f.files[0]);
        drop.addEventListener('dragover', e => { e.preventDefault(); drop.style.background = 'rgba(31,122,224,.1)'; });
        drop.addEventListener('dragleave', () => { drop.style.background = 'rgba(31,122,224,.04)'; });
        drop.addEventListener('drop', e => { e.preventDefault(); drop.style.background = 'rgba(31,122,224,.04)'; kies(e.dataTransfer.files[0]); });
        up.onclick = async () => {
          if (!bestand) return; if (bestand.size > 12 * 1024 * 1024) return teken('Bestand is te groot.', true);
          up.disabled = true; up.textContent = 'Bezig…';
          try {
            const html = await bestand.text();
            const r = await vCall(B, { action: 'upload', html, notitie: w.querySelector('[data-notitie]').value });
            teken(r.ok ? 'Geüpload als testversie. Bekijk hem met "Bekijk test".' : 'Deze versie past niet op de server. Zie de melding hieronder.', !r.ok);
          } catch (e) { teken(e.message, true); }
        };
        w.querySelectorAll('[data-live]').forEach(b => b.onclick = async () => {
          if (!confirm('Deze versie live zetten voor het hele team?')) return;
          b.disabled = true; try { await vCall(B, { action: 'live', id: b.dataset.live }); teken('Live gezet. Iedereen krijgt hem bij de volgende keer laden.'); } catch (e) { teken(e.message, true); }
        });
        w.querySelectorAll('[data-weg]').forEach(b => b.onclick = async () => { b.disabled = true; try { await vCall(B, { action: 'afwijzen', id: b.dataset.weg }); teken('Afgewezen.'); } catch (e) { teken(e.message, true); } });
        const tb = w.querySelector('[data-terug]');
        if (tb) tb.onclick = async () => { if (!confirm('Terug naar de vorige versie?')) return; tb.disabled = true; try { const r = await vCall(B, { action: 'terug' }); teken(r.naar === 'basis' ? 'Terug op de vaste basisversie.' : 'Vorige versie staat weer live.'); } catch (e) { teken(e.message, true); } };
      };
      teken('');
    };
  }

  /* ------------------------------------------------------------ koppelingen (Gmail via server) */
  const FN_URL = SB_URL + '/functions/v1/os-google';
  async function fnCall(B, body) {
    const { data } = await B.sb.auth.getSession();
    const t = data && data.session && data.session.access_token;
    if (!t) throw { code: 'not_granted', message: 'Niet ingelogd' };
    let r;
    try { r = await fetch(FN_URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, apikey: SB_KEY }, body: JSON.stringify(body) }); }
    catch (e) { throw { code: 'upstream_error', message: 'Server niet bereikbaar', retryable: true }; }
    let j = null; try { j = await r.json(); } catch (e) { /* */ }
    if (!j) throw { code: 'upstream_error', message: 'Leeg antwoord' };
    if (j.error) throw { code: j.error.code || 'upstream_error', message: j.error.message || '' };
    return j;
  }
  function makeMcp(B) {
    if (!B.sb) return null;
    const GMAIL = ['send_message', 'create_draft', 'update_draft', 'get_draft', 'search_threads', 'get_thread'];
    const DRIVE = ['search_files', 'read_file_content', 'download_file_content', 'create_file'];
    const SHEETS = ['get_values', 'update_values'];
    const call = async (server, tool, input) => {
      if (server === 'Claude Code Remote' && tool === 'fire_trigger' && input && input.trigger_id === 'trig_011qi5soctbjCjdqhC3REb4x') {
        // "Nu ophalen" bij Fireflies: direct via de server (os-fireflies)
        const { data } = await B.sb.auth.getSession(); const t = data && data.session && data.session.access_token;
        const r = await fetch(FN_URL.replace('/os-google', '/os-fireflies'), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t, apikey: SB_KEY }, body: '{}' });
        const j = await r.json().catch(() => null); if (!j || j.error) throw { code: (j && j.error && j.error.code) || 'tool_error', message: (j && j.error && j.error.message) || '' };
        return { payload: j };
      }
      const CAL = ['list_calendars', 'list_events', 'get_event', 'create_event', 'update_event', 'delete_event', 'respond_to_event'];
      if (!((server === 'Gmail' && GMAIL.includes(tool)) || (server === 'Google Calendar' && CAL.includes(tool)) || (server === 'Google Drive' && DRIVE.includes(tool)) || (server === 'Google Sheets' && SHEETS.includes(tool)))) throw { code: 'not_granted', message: server + ' is nog niet gekoppeld' };
      try { return await fnCall(B, { action: 'tool', server, tool, input: input || {} }); }
      catch (e) {
        if (e && ['server_not_connected', 'needs_reauth', 'not_granted'].includes(e.code)) throw { code: 'tool_error', message: (e.message || 'Google is nog niet gekoppeld') + (e.code === 'not_granted' ? '' : ' (Alexander koppelt Google via de knop Koppelingen rechtsonder)') };
        throw e;
      }
    };
    return {
      callTool: call,
      watchTool(server, tool, input, cb) {
        let dood = false;
        call(server, tool, input).then(res => { if (!dood) cb({ type: 'data', result: res }); }, e => { if (!dood) cb({ type: 'error', error: e }); });
        return () => { dood = true; };
      },
      invalidate: async () => {},
      listTools: async () => ({ tools: [], fileArgs: false }),
    };
  }
  function koppelKnop(B) {
    if (!B.sb || !B.lid() || B.lid().rol !== 'eigenaar') return;
    const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const k = document.createElement('button');
    k.id = 'osKoppel'; k.type = 'button'; k.textContent = 'Koppelingen';
    const t = document.getElementById('osToegang');
    k.style.cssText = (t ? t.style.cssText : '') + ';right:' + (t ? (18 + t.offsetWidth + 8) : 110) + 'px';
    document.body.appendChild(k);
    const q = new URLSearchParams(location.search);
    const open = async () => {
      const w = document.createElement('div');
      w.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(20,30,50,.28);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);display:grid;place-items:center;padding:16px;font:14px -apple-system,BlinkMacSystemFont,Inter,sans-serif';
      const card = 'width:min(560px,100%);max-height:90vh;overflow:auto;background:rgba(255,255,255,.92);border-radius:22px;padding:22px;color:#1D1D1F;box-shadow:0 20px 60px -20px rgba(31,122,224,.35)';
      const btn = (c) => `border:0;border-radius:999px;padding:9px 16px;font-weight:600;cursor:pointer;${c ? 'background:#1F7AE0;color:#fff' : 'background:rgba(0,0,0,.06);color:#1D1D1F'}`;
      const teken = async (melding) => {
        let st = null, log = [], fout = '';
        try { st = await fnCall(B, { action: 'status' }); } catch (e) { fout = e.message || e.code; }
        try { log = (await fnCall(B, { action: 'runlog' })).rows || []; } catch (e) { /* */ }
        const tijd = v => { try { return new Date(v).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
        const regel = r => `<tr><td style="padding:4px 6px;color:#6E6E73;white-space:nowrap">${esc(tijd(r.started_at))}</td><td style="padding:4px 6px">${r.ok ? '✅' : '⚠️'} ${esc(r.job)}</td><td style="padding:4px 6px;color:#6E6E73;font-size:12.5px">${esc(r.info ? (r.info.sent != null ? r.info.sent + ' verstuurd' + (r.info.failed ? ', ' + r.info.failed + ' mislukt' : '') + (r.info.blocked ? ', ' + r.info.blocked + ' geblokkeerd' : '') : (r.info.email || r.info.subject || r.info.message || r.info.error || '')) : '')}</td></tr>`;
        w.innerHTML = `<div style="${card}">
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0;font-size:19px">Koppelingen</h2><button data-dicht style="background:none;border:0;color:#6E6E73;font-size:18px;cursor:pointer">✕</button></div>
          <div style="margin-top:14px;padding:14px;border-radius:16px;background:rgba(31,122,224,.06)">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
              <div><b>Google (Gmail, Agenda, Drive en Sheets)</b><div style="color:#6E6E73;font-size:13px;margin-top:3px">${fout ? esc(fout) : st && st.connected ? 'Gekoppeld met ' + esc(st.email) + ' · sinds ' + esc(tijd(st.at)) : st && !st.appReady ? 'De Google-app wordt nog ingesteld.' : 'Nog niet gekoppeld. Mails vanuit het OS gaan pas weg na koppelen.'}</div></div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">${st && st.connected && (st.mist || []).length ? `<button data-aan style="${btn(1)}">Opnieuw koppelen (nieuwe rechten)</button>` : ''}${st && st.connected ? `<button data-test style="${btn(0)}">Testmail naar mij</button><button data-nu style="${btn(0)}">Wachtrij nu versturen</button><button data-uit style="${btn(0)}">Ontkoppelen</button>` : `<button data-aan style="${btn(1)}" ${st && st.appReady ? '' : 'disabled'}>Koppel Google</button>`}</div>
            </div>
            ${st && st.connected && (st.mist || []).length ? `<div style="margin-top:10px;font-size:13px;color:#1D1D1F">Nieuw: het OS kan nu ook mails van leads in de tijdlijn zetten, de Drive bijwerken en Google Sheets lezen. Klik één keer op <b>Opnieuw koppelen</b> en geef bij Google toestemming.</div>` : ''}
          </div>
          <p style="color:#6E6E73;font-size:12.5px;margin:10px 2px">Mails gaan weg vanuit het gekoppelde Gmail-account, met de handtekening. De agenda in het OS toont die Google Agenda, en nieuwe boekingen komen in de pijplijn zodra iemand van de leiding de agenda open heeft. De wachtrij (event-mails) wordt elke 10 minuten automatisch verstuurd, nooit dubbel.</p>
          <p style="min-height:18px;margin:6px 2px;font-size:13px;color:#1F7AE0">${esc(melding || '')}</p>
          ${log.length ? `<h3 style="font-size:14px;margin:14px 2px 6px">Logboek</h3><table style="width:100%;border-collapse:collapse;font-size:13px">${log.map(regel).join('')}</table>` : ''}
        </div>`;
        w.querySelector('[data-dicht]').onclick = () => w.remove();
        const a = w.querySelector('[data-aan]'); if (a) a.onclick = async () => { a.disabled = true; try { const r = await fnCall(B, { action: 'connect' }); location.href = r.url; } catch (e) { teken(e.message || e.code); } };
        const u = w.querySelector('[data-uit]'); if (u) u.onclick = async () => { if (!confirm('Google ontkoppelen? Mails vanuit het OS gaan dan niet meer weg.')) return; try { await fnCall(B, { action: 'disconnect' }); teken('Ontkoppeld.'); } catch (e) { teken(e.message || e.code); } };
        const tm = w.querySelector('[data-test]'); if (tm) tm.onclick = async () => { tm.disabled = true; try { const r = await fnCall(B, { action: 'testmail' }); teken('Testmail verstuurd naar ' + (r.to || 'jou') + '. Kijk in je inbox.'); } catch (e) { teken(e.message || e.code); } };
        const n = w.querySelector('[data-nu]'); if (n) n.onclick = async () => { n.disabled = true; try { const r = await fnCall(B, { action: 'mailq-now' }); teken(r.due ? r.sent + ' verstuurd' + (r.failed ? ', ' + r.failed + ' mislukt' : '') + (r.blocked ? ', ' + r.blocked + ' geblokkeerd' : '') : 'Er staat nu niets klaar om te versturen.'); } catch (e) { teken(e.message || e.code); } };
      };
      document.body.appendChild(w); teken(q.get('google') === 'gekoppeld' ? 'Google is gekoppeld.' : q.get('google') === 'mislukt' ? 'Koppelen is niet gelukt. Probeer het opnieuw.' : '');
    };
    k.onclick = open;
    // niet over de 'live meeting'-balk van de app heen
    setInterval(() => {
      const live = [...document.querySelectorAll('.live')].find(e => e.offsetParent && e.getBoundingClientRect().bottom > innerHeight - 90);
      const d = document.getElementById('osDock'); if (!d) return;
      const b = live ? (innerHeight - live.getBoundingClientRect().top + 10) + 'px' : '';
      if (d.style.bottom !== b) d.style.bottom = b;
    }, 1500);
    if (q.has('google')) { open(); history.replaceState(null, '', location.pathname + location.hash); }
  }

  // Stripe-betalingen (door de server os-stripe in 'payments' gezet): ticket + fase, net als een handmatige betaling.
  // Draait alleen bij de eigenaar; elke betaling één keer (verwerkt: true).
  setInterval(async () => {
    try {
      if (typeof S === 'undefined' || !S.owner || S.viewAs || !Array.isArray(S.payments) || !Array.isArray(S.deals)) return;
      if (typeof issueTickets !== 'function' || typeof syncCash !== 'function' || typeof patch !== 'function') return;
      if (stripeBezig) return; stripeBezig = true;
      for (const p of S.payments.filter(x => x.bron === 'stripe' && !x.verwerkt && x.dealId && x.status === 'received')) {
        const d = S.deals.find(x => x.id === p.dealId); if (!d) continue;
        p.verwerkt = true;
        if (!p.refund) await issueTickets(p.dealId);
        await syncCash(d.contactId);
        await patch('payments/' + p.id, { verwerkt: true });
      }
    } catch (e) { console.warn('stripe-verwerking', e); } finally { stripeBezig = false; }
  }, 20000);
  let stripeBezig = false;

  window.claude = {
    async use(name) {
      const R = await boot();
      switch (name) {
        case 'db': return R.db;
        case 'user': return R.user;
        case 'assets': return R.assets;
        case 'downloads': return downloads;
        case 'sample': return R.sample;
        case 'mcp': return R.mcp; // Gmail via server (os-google); andere koppelingen volgen
        default: return null;
      }
    },
  };
  // uitloggen vanuit de console of een knop: osLogout()
  window.osLogout = async () => { const R = await boot(); if (R.B.sb) await R.B.sb.auth.signOut(); location.reload(); };
})();
