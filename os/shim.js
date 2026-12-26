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
  const AUTOMAIL_AFZENDERS = ['alexander@salarazimi.nl']; // alleen deze sessies versturen automatische klantmails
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
    // Screenshots van een telefoon zijn vaak meerdere MB per stuk en de server neemt verzoeken tot ongeveer 4,5 MB aan.
    // Daarom verkleinen we ze hier in de browser (lange zijde hooguit 1568 px, JPEG). Zo passen ook twaalf screenshots
    // in één verzoek en blijft de tekst goed leesbaar.
    const MAXN = 12, BUDGET = 3400000; // BUDGET = base64-tekens voor alle afbeeldingen samen
    const b64 = async (blob) => {
      const buf = new Uint8Array(await blob.arrayBuffer()); let t = '';
      for (let i = 0; i < buf.length; i += 0x8000) t += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return btoa(t);
    };
    const klein = async (blob, rand, kwal) => {
      let bm = null; try { bm = await createImageBitmap(blob); } catch (e) { return null; }
      try {
        const sc = Math.min(1, rand / Math.max(bm.width, bm.height));
        const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(bm.width * sc)); c.height = Math.max(1, Math.round(bm.height * sc));
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bm, 0, 0, c.width, c.height);
        const u = c.toDataURL('image/jpeg', kwal); const d = u.slice(u.indexOf(',') + 1);
        return d ? { type: 'image/jpeg', data: d } : null;
      } catch (e) { return null; } finally { try { bm.close(); } catch (e) {} }
    };
    const maak = async (blobs) => {
      const lijst = blobs.slice(-MAXN), per = Math.floor(BUDGET / Math.max(1, lijst.length)), uit = [];
      for (const b of lijst) {
        let im = null;
        for (const [rand, kwal] of [[1568, 0.82], [1568, 0.68], [1280, 0.62], [1024, 0.55]]) { im = await klein(b, rand, kwal); if (!im || im.data.length <= per) break; }
        if (!im && /^image\/(png|jpeg|gif|webp)$/.test(b.type || '')) { const d = await b64(b); if (d.length <= per) im = { type: b.type, data: d }; } // verkleinen lukte niet: alleen meesturen als hij past
        if (im && im.data.length <= Math.max(per, 900000)) uit.push(im);
      }
      let totaal = uit.reduce((n, x) => n + x.data.length, 0);
      while (totaal > 4000000 && uit.length > 1) totaal -= uit.shift().data.length; // past het nog niet: de oudste laten vallen
      return uit;
    };
    const call = async (prompt, opts, mode) => {
      const bron = ((opts && opts.images) || []).filter(Boolean);
      const images = bron.length ? await maak(bron) : [];
      if (bron.length && !images.length) throw { code: 'image_rejected' };
      let r;
      try {
        r = await fetch('/api/os-ai', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + B.token() }, body: JSON.stringify({ prompt: String(prompt), images, mode: mode || 'json' }) });
      } catch (e) { throw { code: 'empty_completion' }; }
      if (r.status === 404 || r.status === 501) throw { code: 'not_granted' };
      if (r.status === 413) throw { code: 'image_rejected' };
      const j = await r.json().catch(() => null);
      if (r.status === 401) throw { code: 'session_expired' };
      if (!r.ok || !j) throw { code: (j && j.code) || (r.status === 504 ? 'empty_completion' : 'invalid_json'), detail: j && j.detail };
      return j.result;
    };
    return { json: (p, o) => call(p, o, 'json'), text: (p, o) => call(p, o, 'text'), limits: async () => ({ images: { maxCount: MAXN } }) };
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
<div class="k"><div class="mono"><img src="/os/logo.png" alt=""></div><h1>Salar Azimi <em>OS</em></h1><p class="s">Log in met je e-mailadres. Je krijgt een inlogcode per mail.</p>
<form id="olM"><label for="olE">E-mailadres</label><input id="olE" type="email" autocomplete="email" placeholder="naam@bedrijf.nl" required><button>Stuur code</button></form>
<form id="olC" hidden><label for="olK">Code uit je mail</label><input id="olK" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="••••••••"><button>Inloggen</button><button type="button" id="olT" style="background:none;color:var(--t2);box-shadow:none;margin-top:6px;height:36px;font-weight:500">Ander e-mailadres of nieuwe code</button></form>
<div class="olmsg" id="olMsg"></div><div class="olf">app.salarazimi.nl</div></div>`;
      document.body.appendChild(w);
      const msg = (t, b) => { const m = w.querySelector('#olMsg'); m.textContent = t || ''; m.className = 'olmsg' + (b ? ' b' : ''); };
      if (melding) msg(melding, true);
      let mail = '';
      w.querySelector('#olM').onsubmit = async e => {
        e.preventDefault(); mail = w.querySelector('#olE').value.trim().toLowerCase();
        const bt = e.target.querySelector('button'); bt.disabled = true;
        bt.textContent = 'Code wordt verstuurd…';
        let r = null;
        try {
          const res = await fetch(SB_URL + '/functions/v1/os-uitnodiging', { method: 'POST', headers: { 'content-type': 'application/json', apikey: SB_KEY }, body: JSON.stringify({ action: 'code', email: mail }) });
          r = await res.json().catch(() => null);
        } catch (er) { r = null; }
        if (!r) { // server niet bereikbaar: val terug op de gewone code van Supabase
          const { error } = await sb.auth.signInWithOtp({ email: mail, options: { shouldCreateUser: false } });
          r = error ? { ok: false, fout: /not found|not allowed|signups/i.test(error.message) ? 'Dit adres heeft geen toegang. Gebruik het adres waarop je de uitnodiging kreeg.' : error.message } : { ok: true };
        }
        bt.disabled = false; bt.textContent = 'Stuur code';
        if (!r.ok && !r.wacht) return msg(r.fout || 'Er ging iets mis. Probeer het opnieuw.', true);
        w.querySelector('#olM').hidden = true; w.querySelector('#olC').hidden = false; w.querySelector('#olK').focus();
        msg(r && r.wacht ? r.fout : 'Code verstuurd naar ' + mail + '. Hij komt binnen van Salar Azimi. Check ook je spam.');
      };
      w.querySelector('#olT').onclick = () => { w.querySelector('#olC').hidden = true; w.querySelector('#olM').hidden = false; w.querySelector('#olK').value = ''; msg(''); w.querySelector('#olE').focus(); };
      w.querySelector('#olC').onsubmit = async e => {
        e.preventDefault(); const code = w.querySelector('#olK').value.replace(/\D/g, '');
        if (code.length < 6) return msg('Vul de code uit je mail in.', true);
        for (const type of ['email', 'magiclink']) {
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
          window.__OS_ROL = B.lid().rol;
          // Automatische klantmails voor het dashboard (uitnodiging en herinnering) gaan alleen uit vanuit de sessie van de
          // vaste afzender. Opent een andere eigenaar het OS, dan mailt zijn eigen Gmail dus niet ongemerkt klanten.
          try { window.__OS_AUTOMAIL_UIT = !AUTOMAIL_AFZENDERS.includes(String((B.email && B.email()) || B.lid().email || '').trim().toLowerCase()); } catch (e) { window.__OS_AUTOMAIL_UIT = true; }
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
      // Klanten toegang geven vanuit het OS (osGrant): als deelnemer, zonder extra mail (het OS stuurt zelf de dashboardmail).
      // Bestaat de persoon al (bijv. een setter), dan blijft zijn rol staan en wordt hij alleen weer actief gezet.
      // Toegang intrekken (Klant verwijderen of Toegang intrekken in het OS) komt hier binnen met actief:false.
      // Dat geldt alleen voor klanten; teamleden zet je uit onder Toegang.
      if (B.sb && B.lid() && B.lid().rol === 'eigenaar') window.osLidZet = async ({ email, naam, rol, actief }) => {
        email = String(email || '').trim().toLowerCase();
        const { data: L, error: le } = await B.sb.rpc('os_leden_lijst'); if (le) throw le;
        const bestaand = (L || []).find(x => String(x.email).toLowerCase() === email);
        if (actief === false) {
          if (!bestaand || !bestaand.actief) return { ok: true };
          if (bestaand.rol !== 'deelnemer') throw new Error('Dit is een teamlid. Zet teamleden uit onder Toegang (tandwiel rechtsonder).');
          const { data: u, error: ue } = await B.sb.rpc('os_lid_zet', { p_email: email, p_naam: bestaand.naam || naam || '', p_rol: bestaand.rol, p_actief: false }); if (ue) throw ue;
          if (!u || !u.ok) throw new Error((u && u.reden) || 'Toegang intrekken lukte niet');
          return { ok: true };
        }
        const p = bestaand ? { p_email: email, p_naam: bestaand.naam || naam || '', p_rol: bestaand.rol, p_actief: true }
          : { p_email: email, p_naam: naam || '', p_rol: (!rol || rol === 'lid') ? 'deelnemer' : rol, p_actief: true };
        if (bestaand && bestaand.actief) return { ok: true };
        const { data: r, error } = await B.sb.rpc('os_lid_zet', p); if (error) throw error;
        if (!r || !r.ok) throw new Error((r && r.reden) || 'Toegang geven lukte niet');
        return { ok: true };
      };
      setTimeout(() => { toegangKnop(B); koppelKnop(B); versieKnop(B); funnelKnop(B); beheerDock(); testBalk(); }, 1500);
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
          <td style="padding:8px 6px;white-space:nowrap">${l.rol === 'eigenaar' ? '<span style="color:#6F6F78;font-size:12.5px">Funnels: altijd</span>' : l.rol === 'deelnemer' ? '' : `<label title="Mag funnel-pagina's van salarazimi.nl aanpassen via app.salarazimi.nl/os/funnels" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px;color:${l.funnels ? '#C9A24A' : '#A3A3AC'}"><input type="checkbox" data-fun="${esc(l.email)}" ${l.funnels ? 'checked' : ''} style="accent-color:#C9A24A;width:15px;height:15px;margin:0">Funnels</label>`}</td>
          <td style="padding:8px 6px;white-space:nowrap">${l.actief ? `<button data-mail="${esc(l.email)}" title="Stuur de uitnodiging met de knop Direct inloggen opnieuw" style="background:none;border:1px solid #26262C;border-radius:8px;color:#C9A24A;padding:5px 9px;cursor:pointer;margin-right:6px">Mail</button>` : ''}<button data-aan="${esc(l.email)}" data-v="${l.actief ? 0 : 1}" style="background:none;border:1px solid #26262C;border-radius:8px;color:${l.actief ? '#d03b3b' : '#F2F2F4'};padding:5px 9px;cursor:pointer">${l.actief ? 'Uitzetten' : 'Aanzetten'}</button></td></tr>`;
        w.innerHTML = `<div style="width:min(760px,100%);max-height:90vh;overflow:auto;background:#131316;border:1px solid #26262C;border-radius:14px;padding:20px;color:#F2F2F4">
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0;font-size:18px">Toegang tot het OS</h2><button data-dicht style="background:none;border:0;color:#A3A3AC;font-size:18px;cursor:pointer">✕</button></div>
          <p style="color:#A3A3AC;margin:6px 0 14px;font-size:13px">Eigenaar: alles. Editor: alles behalve de wachtwoordkluis. Lid: teamportaal (setters). Deelnemer: alleen het eigen deelnemersportaal (klanten). Bij uitnodigen gaat er automatisch een mail met de knop Direct inloggen. Vinkje Funnels: die persoon mag de funnel-pagina's van salarazimi.nl aanpassen op <a href="/os/funnels" target="_blank" rel="noopener" style="color:#C9A24A">app.salarazimi.nl/os/funnels</a>.</p>
          ${error ? `<p style="color:#d03b3b">${esc(error.message)}</p>` : `<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse">${(data || []).map(rij).join('')}</table></div>`}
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
        w.querySelectorAll('[data-fun]').forEach(c => c.onchange = async () => {
          c.disabled = true; const aan = c.checked, wie = c.dataset.fun;
          const { data: r, error: e } = await B.sb.rpc('os_lid_funnels', { p_email: wie, p_aan: aan });
          teken(e ? e.message : (r && r.ok ? (aan ? wie + ' mag nu funnel-pagina\'s aanpassen op app.salarazimi.nl/os/funnels.' : 'Funnels staat uit voor ' + wie + '.') : (r && r.reden) || 'Niet gelukt.'));
        });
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


  /* ------------------------------------------------------------ funnels (eigenaar en mensen met het vinkje Funnels)
     Opent de aparte pagina waar de funnel-pagina's van salarazimi.nl worden vervangen door een geüploade HTML. */
  function funnelKnop(B) {
    const l = B.lid && B.lid();
    if (!B.sb || !l || !l.funnels || l.rol === 'deelnemer' || window.__OS_TESTVERSIE || document.getElementById('osFunnels')) return;
    const k = document.createElement('button');
    k.id = 'osFunnels'; k.type = 'button'; k.textContent = 'Funnels';
    k.onclick = () => { window.open('/os/funnels', '_blank', 'noopener'); };
    k.style.display = 'none'; document.body.appendChild(k);
  }

  /* ------------------------------------------------------------ beheerknop (alleen eigenaar)
     De losse knoppen Versies, Koppelingen en Toegang gaan in één klein rondje. Dat rondje verdwijnt
     in het deelnemersportaal en zodra er een scherm over de hele pagina ligt (zoals Bekijk als). */
  function beheerDock() {
    const knoppen = ['osFunnels', 'osVersies', 'osKoppel', 'osToegang'].map(id => document.getElementById(id)).filter(Boolean);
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
    const rond = document.createElement('button'); rond.type = 'button'; rond.className = 'dk-rond'; rond.title = knoppen.length > 1 ? 'Beheer (alleen eigenaar)' : 'Funnels';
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

  /* ============================================================ formulieren in Typeform-stijl
     De Persoonlijke en zakelijke analyse (1-op-1 de vragen uit de Google Form), de feedback en de maandupdate.
     Eén vraag per scherm, in de stijl van de Infoscale-intake. Opslaan gaat via de eigen functies van het OS
     (prtSave → prtResp/<uid>), dus alles komt op precies dezelfde plek in de CRM, de Formulieren en het Portaal Salar. */
  (function () {
    const vandaag = new Date(); vandaag.setHours(0, 0, 0, 0);
    // Event-opties uit de Google Form; data die al voorbij zijn vallen vanzelf weg.
    const EVENTS = [
      'Azimi Netwerk event (Azimi Transformatie Mastermind) 28/11/2026',
      'Azimi Netwerk event (Azimi Transformatie Mastermind) 16/01/2027',
      'Azimi Netwerk event (Azimi Transformatie Mastermind) 20/02/2027',
      'Strategische Mastermind Marrakech 21 t/m 25 januari 2027',
      'Diamond Business Club', 'Inner Circle Club', '1:1 consultancy gesprek (60 minuten)'
    ].filter(o => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(o); return !m || new Date(+m[3], +m[2] - 1, +m[1]) >= vandaag; });
    // [id, vraag, type, verplicht, opties, max]  ·  ids gelijk aan de bestaande, zodat eerdere antwoorden blijven staan.
    window.OS_AQ = [
      ['Over jou', [['naam', 'Naam en voornaam', 'kort', 1], ['bedrijf', 'Bedrijfsnaam', 'kort', 0], ['datum', 'Datum van vandaag invullen', 'datum', 1],
        ['leeftijd', 'Leeftijd', 'kort', 1], ['event', 'Voor welk event heeft u zich aangemeld?', 'keuze', 1, EVENTS]]],
      ['Huidige persoonlijke situatie', [['p1', 'Hoe ziet je leven buiten je bedrijf eruit op dit moment?', 'lang', 1], ['p2', 'Wat geeft jou het meeste energie buiten werk?', 'lang', 1],
        ['p3', 'Hoe ziet jouw ideale leven eruit als geld geen rol zou spelen?', 'lang', 1], ['p4', 'Hoe combineer je ondernemerschap met relaties, familie of persoonlijke tijd?', 'lang', 1]]],
      ['Persoonlijkheid & mindset', [['m1', 'Hoe reageren mensen meestal op jouw persoonlijkheid wanneer ze je voor het eerst ontmoeten?', 'lang', 1],
        ['m2', 'Wat is een ervaring uit je verleden die jou sterk heeft gevormd als persoon?', 'lang', 1],
        ['m3', 'Wat zijn volgens jou je drie sterkste eigenschappen als ondernemer?', 'meer', 1, ['Creatief denken en kansen zien', 'Mensen inspireren en meenemen in ideeën', 'Groot denken en nieuwe markten spotten', 'Sterk in analyse en strategie', 'Lange termijn plannen maken', 'Complexe problemen structureren', 'Discipline en consistentie', 'Snel uitvoeren van ideeën', 'Sterke focus op resultaat', 'Sterk in relaties bouwen', 'Mensen verbinden', 'Deals en samenwerkingen creëren', 'Snel leren', 'Feedback accepteren', 'Continu verbeteren', 'Anders'], 3],
        ['m4', 'Wat is een persoonlijke zwakte waar je bewust aan probeert te werken?', 'lang', 1]]],
      ['Basis vragen over je business', [['b1', 'Wat beschrijft jou als ondernemer het beste?', 'keuze', 1, ['Visionair / ideeënmachine', 'Builder / uitvoerder', 'Strategist', 'Netwerker']],
        ['b2', 'Hoe ziet een typische werkweek er voor jou uit?', 'lang', 1],
        ['b3', 'Hoe lang onderneem je al?', 'keuze', 0, ['< 1 jaar', '1–3 jaar', '3–7 jaar', '7–10 jaar', '10–15 jaar', '15–20 jaar', '20–25 jaar', '25–30 jaar', '30–35 jaar', '35 jaar+']],
        ['b4', 'Wat is je core business?', 'kort', 1], ['b5', 'Heb je nevenactiviteiten of nevensectoren? Zo ja, welke?', 'lang', 1],
        ['b6', 'Ben je daarnaast van plan een andere of nieuwe sector te betreden? Zo ja, welke?', 'kort', 1],
        ['b7', 'In welke omzetfase zit je momenteel (alles bij elkaar opgeteld)?', 'keuze', 1, ['Omzet onder €10.000 per jaar', 'Omzet tussen €10.000 – €50.000 per jaar', 'Omzet tussen €50.000 – €100.000 per jaar', 'Omzet tussen €100.000 – €250.000 per jaar', 'Omzet tussen €250.000 – €500.000 per jaar', 'Omzet tussen €500.000 – €1.000.000 per jaar', 'Omzet tussen €1.000.000 – €5.000.000 per jaar', 'Omzet tussen €5.000.000 – €10.000.000 per jaar', 'Omzet tussen €10.000.000 – €25.000.000 per jaar', 'Omzet tussen €25.000.000 – €50.000.000 per jaar', 'Omzet boven €50.000.000 per jaar']],
        ['b8', 'Exacte omzet cijfer 2025', 'kort', 1], ['b9', 'Exacte winst cijfer 2025', 'kort', 1],
        ['b10', 'Wat is momenteel het saldo van je rekening(en), zowel privé als zakelijk?', 'lang', 1],
        ['b11', 'Welk bedrag zou u binnen een jaar graag op uw rekening willen hebben?', 'lang', 1],
        ['b12', 'Wat is momenteel je grootste bottleneck in je business?', 'lang', 1], ['b13', 'Waar wil je met je bedrijf staan over 12 maanden?', 'lang', 1]]],
      ['Lifestyle & privé situatie', [['l1', 'Hoe belangrijk is vrijheid in je leven?', 'schaal', 1, [1, 10]], ['l2', 'Wat doe je het liefst buiten je business?', 'kort', 1]]],
      ['Persoonlijkheid & beslissingen', [['d1', 'Hoe neem jij meestal belangrijke beslissingen in je business?', 'keuze', 1, ['Snel op gevoel', 'Data / analyse', 'Advies van anderen', 'Eerst uitgebreid onderzoek']],
        ['d2', 'Waar krijg je het meeste energie van in je business?', 'lang', 1], ['d3', 'Wat motiveert jou het meest om te blijven groeien?', 'lang', 1],
        ['d4', 'Wat betekent succes voor jou persoonlijk?', 'lang', 1], ['d5', 'Wanneer voel je dat een samenwerking echt goed voelt voor jou?', 'lang', 1],
        ['d6', 'Wat moet iemand absoluut begrijpen over jou om goed met je samen te werken?', 'lang', 1]]],
      ['Investerings mindset', [['i1', 'Hoeveel investeer je gemiddeld per jaar in coaching / groei / business development?', 'keuze', 1, ['–€5000', '€5000 – €20k', '€20000 – €50k', '€50K – €100K', '€100.000 – €250.000', '€250.000+']],
        ['i2', 'Welke investering in je groei voelt momenteel realistisch voor jou als de juiste kans zich voordoet?', 'keuze', 1, ['Tot €500', '€500 – €2.000', '€2.000 – €5.000', '€5.000 – €10.000', '€10.000 – €25.000', '€25.000 – €50.000', '€50.000 – €100.000', '€100.000+']],
        ['i3', 'Wat moet er gebeuren zodat een samenwerking voor jou een duidelijke “ja” wordt?', 'lang', 1]]],
      ['Waarom een event van Salar Azimi?', [['w1', 'Wat spreekt jou het meest aan in het werken met of leren van een ondernemer zoals Salar Azimi?', 'lang', 1],
        ['w2', 'Welke specifieke ervaringen of successen van Salar Azimi inspireren jou om dit event bij te wonen?', 'lang', 1],
        ['w3', 'Stel dat je een dag met Salar Azimi doorbrengt: wat zou jou het meest overtuigen dat dit jouw tijd en investering waard is?', 'lang', 1],
        ['w4', 'Wat zou voor jou de belangrijkste reden zijn om actief deel te nemen aan dit event van Salar Azimi?', 'keuze', 1, ['Inspiratie en motivatie opdoen', 'Concrete strategieën leren voor groei', 'Netwerken met gelijkgestemde ondernemers', 'Persoonlijke begeleiding of mentorship ervaren', 'Anders']],
        ['w5', 'Hoe belangrijk is het voor jou om de inzichten van Salar Azimi direct toe te passen in je business?', 'keuze', 1, ['Zeer belangrijk – ik wil actie ondernemen', 'Belangrijk – ik ben benieuwd wat toepasbaar is', 'Neutraal – ik kijk vooral hoe anderen dit doen', 'Minder belangrijk – vooral inspiratie opdoen', 'Anders']],
        ['w6', 'Bijkomende informatie die je graag zou willen delen', 'lang', 1]]]
    ];

    const FOTO = { 'Over jou': 'lx-toast', 'Huidige persoonlijke situatie': 'lx-marrakech', 'Persoonlijkheid & mindset': 'lx-speech', 'Basis vragen over je business': 'lx-stage',
      'Lifestyle & privé situatie': 'lx-marrakech', 'Persoonlijkheid & beslissingen': 'lx-speech', 'Investerings mindset': 'lx-stage', 'Waarom een event van Salar Azimi?': 'lx-toast' };
    const foto = sec => '/os/img/' + (FOTO[sec] || 'lx-stage') + '.jpg';
    const h = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const ANDERS = 'Anders';
    const isAnders = v => typeof v === 'string' && (v === ANDERS || v.startsWith(ANDERS + ': '));
    const leeg = v => v == null || v === '' || (Array.isArray(v) && !v.length);
    const vandaagTxt = () => { const d = new Date(); return String(d.getDate()).padStart(2, '0') + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + d.getFullYear(); };

    const CSS = `
#osTf{position:fixed;inset:0;z-index:99990;background:#0b0b0c;color:#f5f5f7;font:400 16px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;overflow:hidden}
#osTf *{box-sizing:border-box}
#osTf .tf-bg{position:absolute;inset:0;background-size:cover;background-position:70% center;opacity:0;transition:opacity .9s ease;transform:scale(1.03)}
#osTf .tf-bg.on{opacity:1}
#osTf .tf-shade{position:absolute;inset:0;background:linear-gradient(90deg,rgba(11,11,12,.97) 0%,rgba(11,11,12,.9) 38%,rgba(11,11,12,.55) 70%,rgba(11,11,12,.35) 100%)}
#osTf .tf-bar{position:absolute;top:0;left:0;right:0;height:3px;background:rgba(255,255,255,.08);z-index:3}
#osTf .tf-bar i{display:block;height:100%;background:linear-gradient(90deg,#b8893a,#e4c37a);transition:width .45s cubic-bezier(.2,.8,.2,1)}
#osTf .tf-hd{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;justify-content:space-between;padding:18px 28px;z-index:3}
#osTf .tf-brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:14px;letter-spacing:-.01em;color:#fff}
#osTf .tf-brand img{width:26px;height:26px;border-radius:7px}
#osTf .tf-brand span{color:rgba(255,255,255,.5);font-weight:500}
#osTf .tf-x{all:unset;cursor:pointer;font-size:13px;color:rgba(255,255,255,.65);padding:8px 12px;border-radius:999px;background:rgba(255,255,255,.06)}
#osTf .tf-x:hover{color:#fff;background:rgba(255,255,255,.12)}
#osTf .tf-main{position:absolute;inset:0;display:flex;flex-direction:column;padding:84px 8vw 84px;z-index:2;overflow-y:auto;overscroll-behavior:contain}
#osTf .tf-card{width:min(640px,100%);margin:auto 0 auto max(0px,calc(18vw - 120px))}
#osTf .tf-card.in{animation:tfUp .5s cubic-bezier(.2,.8,.2,1)} #osTf .tf-card.terug{animation:tfDown .5s cubic-bezier(.2,.8,.2,1)}
@keyframes tfUp{from{opacity:0;transform:translateY(36px)}to{opacity:1;transform:none}}
@keyframes tfDown{from{opacity:0;transform:translateY(-36px)}to{opacity:1;transform:none}}
#osTf .tf-sec{font-size:11.5px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:#d9b469;margin-bottom:16px}
#osTf .tf-nr{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:#d9b469;margin-bottom:8px}
#osTf h1,#osTf h2{color:#fff}
#osTf h1{font:700 clamp(30px,4.2vw,46px)/1.06 -apple-system,BlinkMacSystemFont,"SF Pro Display",Inter,sans-serif;letter-spacing:-.03em;margin:0 0 14px}
#osTf h2{font:650 clamp(22px,2.6vw,30px)/1.22 -apple-system,BlinkMacSystemFont,"SF Pro Display",Inter,sans-serif;letter-spacing:-.02em;margin:0 0 22px}
#osTf h2 i{color:#d9b469;font-style:normal;margin-left:4px}
#osTf .tf-p{color:rgba(255,255,255,.72);font-size:16.5px;margin:0 0 26px;max-width:520px}
#osTf .tf-in{width:100%;background:transparent;border:0;border-bottom:1.5px solid rgba(255,255,255,.22);color:#fff;font:400 clamp(20px,2.2vw,26px)/1.35 inherit;padding:8px 0 10px;outline:none;transition:border-color .2s;resize:none;border-radius:0}
#osTf .tf-in::placeholder{color:rgba(255,255,255,.3)}
#osTf .tf-in:focus{border-bottom-color:#d9b469}
#osTf textarea.tf-in{min-height:52px;max-height:40vh}
#osTf input[type=date].tf-in{color-scheme:dark;max-width:320px}
#osTf .tf-opts{display:flex;flex-direction:column;gap:8px;max-width:520px}
#osTf .tf-opts.veel{display:grid;grid-template-columns:1fr 1fr;max-width:640px;gap:6px}
#osTf .tf-opts.veel .tf-opt{padding:8px 12px;font-size:14.5px}
#osTf .tf-opt{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:12px;padding:11px 14px;border-radius:10px;background:rgba(255,255,255,.06);box-shadow:inset 0 0 0 1px rgba(255,255,255,.12);font-size:15.5px;color:#f5f5f7;transition:background .15s,box-shadow .15s,transform .1s;-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}
#osTf .tf-opt:hover{background:rgba(255,255,255,.1)}
#osTf .tf-opt:active{transform:scale(.99)}
#osTf .tf-opt kbd{flex:none;display:grid;place-items:center;min-width:24px;height:24px;border-radius:6px;font:600 11.5px Inter,sans-serif;background:rgba(255,255,255,.08);box-shadow:inset 0 0 0 1px rgba(255,255,255,.22);color:rgba(255,255,255,.8)}
#osTf .tf-opt span{flex:1}
#osTf .tf-opt.on{background:rgba(217,180,105,.16);box-shadow:inset 0 0 0 1.5px #d9b469}
#osTf .tf-opt.on kbd{background:#d9b469;color:#16120a;box-shadow:none}
#osTf .tf-opt .vk{opacity:0;color:#d9b469}#osTf .tf-opt.on .vk{opacity:1}
#osTf .tf-opt.flits{animation:tfFlits .28s ease 2}
@keyframes tfFlits{50%{background:rgba(217,180,105,.32)}}
#osTf .tf-anders{margin-top:12px;max-width:520px}
#osTf .tf-scale{display:flex;gap:6px;flex-wrap:wrap;max-width:620px}
#osTf .tf-scale button{all:unset;cursor:pointer;width:48px;height:52px;display:grid;place-items:center;border-radius:10px;background:rgba(255,255,255,.06);box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);font-weight:600;font-size:17px;transition:background .15s}
#osTf .tf-scale button:hover{background:rgba(255,255,255,.12)}
#osTf .tf-scale button.on{background:#d9b469;color:#16120a;box-shadow:none}
#osTf .tf-labs{display:flex;justify-content:space-between;max-width:560px;margin-top:8px;font-size:12.5px;color:rgba(255,255,255,.5)}
#osTf .tf-acts{display:flex;align-items:center;gap:14px;margin-top:26px;flex-wrap:wrap}
#osTf .tf-ok{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:8px;padding:11px 20px;border-radius:10px;background:#fff;color:#0b0b0c;font-weight:650;font-size:15.5px;box-shadow:0 10px 30px -12px rgba(0,0,0,.6);transition:transform .12s,box-shadow .2s}
#osTf .tf-ok:hover{transform:translateY(-1px)}
#osTf .tf-ok.goud{background:linear-gradient(180deg,#e7c97f,#c9a24a);color:#16120a}
#osTf .tf-ok[disabled]{opacity:.6;pointer-events:none}
#osTf .tf-hint{font-size:12.5px;color:rgba(255,255,255,.45)}
#osTf .tf-hint b{color:rgba(255,255,255,.75);font-weight:600}
#osTf .tf-err{display:inline-flex;align-items:center;gap:8px;margin-top:16px;padding:8px 12px;border-radius:8px;background:rgba(229,72,77,.16);color:#ffb4b6;font-size:13.5px}
#osTf .tf-ft{position:absolute;left:0;right:0;bottom:0;display:flex;align-items:center;justify-content:space-between;padding:18px 28px;z-index:3;font-size:12.5px;color:rgba(255,255,255,.5)}
#osTf .tf-nav{display:flex;gap:4px}
#osTf .tf-nav button{all:unset;cursor:pointer;width:36px;height:32px;display:grid;place-items:center;border-radius:8px;background:rgba(255,255,255,.08);color:#fff}
#osTf .tf-nav button:hover{background:rgba(255,255,255,.16)}
#osTf .tf-nav button[disabled]{opacity:.3;pointer-events:none}
#osTf .tf-voorbeeld{position:absolute;bottom:20px;left:50%;transform:translateX(-50%);z-index:4;font-size:12px;font-weight:600;color:#16120a;background:#d9b469;padding:5px 12px;border-radius:999px}
#osTf .tf-check{width:64px;height:64px;border-radius:50%;display:grid;place-items:center;background:rgba(217,180,105,.16);box-shadow:inset 0 0 0 1.5px #d9b469;color:#d9b469;margin-bottom:22px}
#osTf .tf-meta{display:flex;gap:18px;flex-wrap:wrap;margin:-8px 0 28px;color:rgba(255,255,255,.55);font-size:13.5px}
#osTf .tf-meta b{color:#fff;font-weight:600}
@media (max-width:760px){
 #osTf .tf-bg{background-position:center 20%}
 #osTf .tf-shade{background:linear-gradient(180deg,rgba(11,11,12,.55) 0%,rgba(11,11,12,.88) 34%,rgba(11,11,12,.97) 60%)}
 #osTf .tf-main{padding:76px 22px 84px}
 #osTf .tf-voorbeeld{bottom:auto;top:56px}
 #osTf .tf-card{margin:auto 0 0}
 #osTf .tf-hd{padding:14px 18px}#osTf .tf-ft{padding:14px 18px}
 #osTf .tf-opts.veel{grid-template-columns:1fr}
 #osTf .tf-scale button{width:calc(20% - 5px);height:48px}
 #osTf .tf-hint.enter{display:none}
}`;

    let T = null, ctx = null, el = null, richting = 'in', bezig = false, saveT = null;

    function vragen(key, opt) {
      if (!ctx) return window.OS_AQ.flatMap(([s, L]) => L.map(q => ({ id: q[0], t: q[1], type: q[2], req: !!q[3], opts: q[4] || null, max: typeof q[5] === 'number' ? q[5] : null, labs: Array.isArray(q[5]) ? q[5] : null, sec: s })));
      const acc = ctx.PRT.me.acc, isA = key === 'analyse', isM = String(key).startsWith('mo_');
      return isA ? ctx.prtQs(ctx.AQ_SEC, acc && acc.eventId ? ['event'] : []) : isM ? ctx.prtQs(ctx.MQ_SEC) : ctx.prtQs(ctx.FQ_SEC);
    }
    function titel(key, opt) {
      if (key === 'analyse') return 'Persoonlijke en zakelijke analyse';
      if (String(key).startsWith('mo_')) { const [y, m] = key.slice(3).split('-'); return 'Maandupdate · ' + ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'][m - 1] + ' ' + y; }
      const acc = ctx && ctx.PRT.me.acc; return 'Feedback · ' + ((opt && opt.evName) || (acc && acc.eventName) || 'event');
    }
    function fout(q, v) {
      if (q.type === 'bedrag' && !leeg(v) && !/\d/.test(String(v))) return 'Vul een bedrag in, bijvoorbeeld 45.000.';
      if (q.req && leeg(v)) return q.type === 'meer' ? 'Kies minstens één antwoord.' : 'Dit is een verplichte vraag.';
      const and = Array.isArray(v) ? v.find(isAnders) : (isAnders(v) ? v : null);
      if (and && !String(and).slice(ANDERS.length + 2).trim()) return 'Vul in wat je bij “Anders” bedoelt.';
      if (q.type === 'meer' && q.max && Array.isArray(v) && v.length > q.max) return `Kies er maximaal ${q.max}.`;
      return '';
    }
    function opslaan(submit) {
      if (!ctx || T.voorbeeld) return Promise.resolve(true);
      const P = ctx.PRT; P.tf = T; let p; try { p = ctx.prtSave(submit); } finally { P.tf = null; }
      return Promise.resolve(p).then(ok => ok !== false && !T.err);
    }
    const bewaar = () => { clearTimeout(saveT); saveT = setTimeout(() => opslaan(false), 400); };

    function open(key, opt, c) {
      ctx = c || null; opt = opt || {};
      const qs = vragen(key, opt);
      const st = (ctx && ctx.prtState(key)) || { a: {} };
      const a = { ...(st.a || {}) };
      if (key === 'analyse') {
        if (!a.naam && ctx) a.naam = (ctx.PRT.me.prof && ctx.PRT.me.prof.name) || ctx.AUTH.name || '';
        if (!a.datum) a.datum = vandaagTxt();
      }
      const eerste = qs.findIndex(q => leeg(a[q.id]));
      const done = !!st.submittedAt, begonnen = qs.some(q => q.id !== 'naam' && q.id !== 'datum' && !leeg(a[q.id]));
      T = { key, qs, a, done, evId: opt.evId || '', evName: opt.evName || '', titel: titel(key, opt), voorbeeld: !ctx, msg: '', err: '',
        i: done ? 0 : (key === 'analyse' && !begonnen ? -1 : (eerste < 0 ? qs.length : eerste)) };
      if (!document.getElementById('osTfCss')) { const s = document.createElement('style'); s.id = 'osTfCss'; s.textContent = CSS; document.head.appendChild(s); }
      el = document.getElementById('osTf');
      if (!el) {
        el = document.createElement('div'); el.id = 'osTf'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
        el.innerHTML = '<div class="tf-bg"></div><div class="tf-bg"></div><div class="tf-shade"></div><div class="tf-bar"><i></i></div><div class="tf-hd"></div><div class="tf-main"></div><div class="tf-ft"></div>';
        document.body.appendChild(el);
        el.addEventListener('click', klik); el.addEventListener('input', typ); el.addEventListener('keydown', toets);
      }
      document.body.classList.add('prt-tfon'); document.documentElement.style.overflow = 'hidden';
      richting = 'in'; teken();
      return true;
    }
    function sluit() {
      clearTimeout(saveT);
      const klaar = () => { if (el) el.remove(); el = null; document.body.classList.remove('prt-tfon'); document.documentElement.style.overflow = ''; const c = ctx; T = null; ctx = null; if (c) try { c.render(); } catch (e) { } };
      if (T && !T.done && ctx) opslaan(false).finally(klaar); else klaar();
    }
    let fotoNu = '';
    function zetFoto(src) {
      if (src === fotoNu) return; fotoNu = src;
      const [a, b] = el.querySelectorAll('.tf-bg'); const nieuw = a.classList.contains('on') ? b : a, oud = nieuw === a ? b : a;
      const img = new Image(); img.onload = () => { nieuw.style.backgroundImage = `url("${src}")`; nieuw.classList.add('on'); oud.classList.remove('on'); }; img.src = src;
    }
    function teken() {
      if (!T || !el) return;
      const n = T.qs.length, q = T.i >= 0 && T.i < n ? T.qs[T.i] : null;
      zetFoto(foto(q ? q.sec : (T.key === 'analyse' ? 'Over jou' : '')));
      el.querySelector('.tf-bar i').style.width = (T.done ? 100 : Math.round(Math.max(0, Math.min(T.i, n)) / n * 100)) + '%';
      el.querySelector('.tf-hd').innerHTML = `<div class="tf-brand"><img src="/os/logo.png" alt="">Salar Azimi <span>· ${h(T.titel)}</span></div><button class="tf-x" data-a="sluit">${T.done || T.voorbeeld ? 'Sluiten' : 'Opslaan en later verder'}</button>`;
      const vb = T.voorbeeld ? '<div class="tf-voorbeeld">Voorbeeld · antwoorden worden niet opgeslagen</div>' : '';
      let body;
      if (T.i === -1) {
        body = `<div class="tf-sec">Vóór het event</div><h1>Persoonlijke en zakelijke analyse</h1>
          <p class="tf-p">Om ervoor te zorgen dat wij iedereen goed leren kennen en begrijpen, vragen we je om jezelf goed voor te stellen. Het team van Salar Azimi gebruikt je antwoorden om je komst voor te bereiden.</p>
          <div class="tf-meta"><span><b>${n}</b> vragen</span><span>Eén vraag per scherm</span><span>Tussendoor stoppen kan</span></div>
          <div class="tf-acts"><button class="tf-ok goud" data-a="volgende">Start ${pijl()}</button><span class="tf-hint enter">druk op <b>Enter ↵</b></span></div>`;
      } else if (T.done && T.i >= n) {
        body = `<div class="tf-check">${vink(26)}</div><h1>Ontvangen. Dank je wel${voornaam()}.</h1><p class="tf-p">${String(T.key).startsWith('mo_') ? 'Je maandupdate staat in je dashboard. Loop je ergens tegenaan, dan neemt het team contact met je op.' : T.key === 'analyse' ? 'Je antwoorden zijn direct bij het team van Salar Azimi. We nemen ze mee in de voorbereiding. Tot op het event.' : 'Je feedback helpt ons om elk event beter te maken.'}</p>
          <div class="tf-acts"><button class="tf-ok" data-a="sluit">Terug naar je portaal</button></div>`;
      } else if (T.i >= n) {
        body = `<div class="tf-sec">Laatste stap</div><h1>Klaar om te versturen?</h1><p class="tf-p">Je hebt alle vragen beantwoord. Na het versturen komt alles direct bij het team van Salar Azimi terecht.</p>
          ${T.err ? `<div class="tf-err">${h(T.err)}</div>` : ''}<div class="tf-acts"><button class="tf-ok goud" data-a="verstuur">${T.voorbeeld ? 'Versturen (voorbeeld)' : 'Versturen'} ${pijl()}</button><span class="tf-hint enter">druk op <b>Enter ↵</b></span></div>`;
      } else {
        const v = T.a[q.id], ro = T.done ? 'disabled' : '';
        let inp = '';
        if (q.type === 'kort' || q.type === 'bedrag') inp = `<input class="tf-in" data-in value="${h(v || '')}" placeholder="${q.type === 'bedrag' ? 'bijv. 45.000' : 'Typ je antwoord hier…'}" ${q.type === 'bedrag' ? 'inputmode="decimal"' : ''} autocomplete="off" ${ro}>`;
        else if (q.type === 'lang') inp = `<textarea class="tf-in" data-in rows="1" placeholder="Typ je antwoord hier…" ${ro}>${h(v || '')}</textarea>`;
        else if (q.type === 'datum') { const iso = (/^(\d{2})-(\d{2})-(\d{4})$/.exec(v || '') || []).slice(1).reverse().join('-'); inp = `<input type="date" class="tf-in" data-in data-datum value="${h(iso)}" ${ro}>`; }
        else if (q.type === 'keuze' || q.type === 'meer') {
          const sel = q.type === 'meer' ? (v || []) : (leeg(v) ? [] : [v]);
          const aan = o => o === ANDERS ? sel.some(isAnders) : sel.includes(o);
          inp = `<div class="tf-opts${q.opts.length > 8 ? ' veel' : ''}">${q.opts.map((o, j) => `<button type="button" class="tf-opt${aan(o) ? ' on' : ''}" data-opt="${j}" ${ro}><kbd>${String.fromCharCode(65 + j)}</kbd><span>${h(o)}</span><svg class="vk" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>`).join('')}</div>`;
          const and = sel.find(isAnders);
          if (and) inp += `<input class="tf-in tf-anders" data-anders value="${h(String(and).slice(ANDERS.length + 2))}" placeholder="Wat bedoel je met Anders?" autocomplete="off" ${ro}>`;
          if (q.type === 'meer' && q.max) inp += `<div class="tf-hint" style="margin-top:12px">Kies er ${q.max}. ${sel.length ? `<b>${sel.length} gekozen</b>` : ''}</div>`;
        } else if (q.type === 'schaal') {
          const [lo, hi] = q.opts || [1, 10], r = []; for (let k = lo; k <= hi; k++) r.push(k);
          inp = `<div class="tf-scale">${r.map(k => `<button type="button" class="${String(v) === String(k) ? 'on' : ''}" data-sc="${k}" ${ro}>${k}</button>`).join('')}</div>${q.labs ? `<div class="tf-labs"><span>${h(q.labs[0])}</span><span>${h(q.labs[1])}</span></div>` : ''}`;
        }
        const tekst = q.type === 'kort' || q.type === 'lang' || q.type === 'bedrag' || q.type === 'datum';
        body = `<div class="tf-sec">${h(q.sec)}</div><div class="tf-nr">${T.i + 1} ${pijl(12)}</div><h2>${h(q.t)}${q.req ? '<i>*</i>' : ''}</h2>${inp}
          ${T.msg ? `<div class="tf-err">${h(T.msg)}</div>` : ''}
          <div class="tf-acts"><button class="tf-ok" data-a="volgende">${T.done ? 'Volgende' : 'OK'} ${vink(15)}</button>${!T.done ? `<span class="tf-hint enter">${q.type === 'lang' ? 'druk op <b>Enter ↵</b> · Shift + Enter voor een nieuwe regel' : tekst ? 'druk op <b>Enter ↵</b>' : (q.type === 'keuze' || q.type === 'meer') ? 'of druk op de letter' : ''}</span>` : ''}</div>`;
      }
      const main = el.querySelector('.tf-main');
      main.innerHTML = `<div class="tf-card ${richting}">${body}</div>`;
      let vbe = el.querySelector('.tf-voorbeeld'); if (vb && !vbe) el.insertAdjacentHTML('beforeend', vb);
      main.scrollTop = 0;
      el.querySelector('.tf-ft').innerHTML = `<span>${T.i >= 0 && T.i < n ? `${T.i + 1} van ${n}` : T.i < 0 ? `${n} vragen` : 'Klaar'}</span><div class="tf-nav"><button data-a="vorige" aria-label="Vorige vraag" ${T.i <= (T.key === 'analyse' && !T.done ? -1 : 0) ? 'disabled' : ''}>${chev('up')}</button><button data-a="volgende" aria-label="Volgende vraag" ${T.i >= n ? 'disabled' : ''}>${chev('down')}</button></div>`;
      const f = main.querySelector('[data-anders]') || main.querySelector('[data-in]');
      if (f && !f.disabled) { groei(f); f.focus({ preventScroll: true }); try { const l = f.value.length; if (f.type !== 'date') f.setSelectionRange(l, l); } catch (e) { } }
      else { const b = main.querySelector('.tf-ok'); if (b) b.focus({ preventScroll: true }); }
    }
    const pijl = (s = 15) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`;
    const vink = (s = 15) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
    const chev = d => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="${d === 'up' ? 'M6 15l6-6 6 6' : 'M6 9l6 6 6-6'}"/></svg>`;
    const voornaam = () => { const n = String((T.a && T.a.naam) || (ctx && ctx.prtFirst && ctx.prtFirst()) || '').trim().split(/\s+/)[0]; return n ? ', ' + h(n) : ''; };
    const groei = t => { if (t.tagName === 'TEXTAREA') { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, innerHeight * .4) + 'px'; } };

    function ga(d) {
      if (!T || bezig) return;
      const n = T.qs.length;
      if (d > 0 && T.i >= 0 && T.i < n && !T.done) {
        const q = T.qs[T.i], m = fout(q, T.a[q.id]);
        if (m) { T.msg = m; teken(); return; }
        T.msg = ''; bewaar();
      }
      const min = T.key === 'analyse' && !T.done ? -1 : 0;
      const nieuw = Math.max(min, Math.min(n, T.i + d));
      if (T.done && T.i >= n - 1 && d > 0) { T.i = n; richting = 'in'; teken(); return; }
      if (nieuw === T.i) return;
      richting = d > 0 ? 'in' : 'terug'; T.i = nieuw; T.msg = ''; teken();
    }
    async function verstuur() {
      const bad = T.qs.findIndex(q => fout(q, T.a[q.id]));
      if (bad >= 0) { T.i = bad; T.msg = fout(T.qs[bad], T.a[T.qs[bad].id]); richting = 'terug'; teken(); return; }
      const b = el.querySelector('[data-a="verstuur"]'); if (b) { b.disabled = true; b.textContent = 'Versturen…'; }
      bezig = true; clearTimeout(saveT);
      const ok = await opslaan(true); bezig = false;
      if (ok) { T.done = true; T.i = T.qs.length; T.err = ''; } else T.err = T.err || 'Versturen lukte niet. Controleer je verbinding en probeer het opnieuw.';
      richting = 'in'; teken();
    }
    function kies(j) {
      const q = T.qs[T.i]; if (!q || T.done) return; const o = q.opts[j]; if (o == null) return;
      const knop = el.querySelector(`[data-opt="${j}"]`);
      if (q.type === 'meer') {
        const cur = [...(T.a[q.id] || [])];
        const k = o === ANDERS ? cur.findIndex(isAnders) : cur.indexOf(o);
        if (k >= 0) cur.splice(k, 1);
        else { if (q.max && cur.length >= q.max) { T.msg = `Je kunt er maximaal ${q.max} kiezen. Haal er eerst één weg.`; teken(); return; } cur.push(o === ANDERS ? ANDERS + ': ' : o); }
        T.a[q.id] = cur; T.msg = ''; bewaar(); teken();
      } else {
        T.a[q.id] = o === ANDERS ? (isAnders(T.a[q.id]) ? T.a[q.id] : ANDERS + ': ') : o; T.msg = ''; bewaar(); teken();
        if (o !== ANDERS) { const k2 = el.querySelector(`[data-opt="${j}"]`); if (k2) k2.classList.add('flits'); setTimeout(() => ga(1), 380); }
      }
    }
    function klik(e) {
      if (!T) return;
      const o = e.target.closest('[data-opt]'); if (o) return kies(+o.dataset.opt);
      const s = e.target.closest('[data-sc]'); if (s) { if (T.done) return; T.a[T.qs[T.i].id] = +s.dataset.sc; T.msg = ''; bewaar(); teken(); setTimeout(() => ga(1), 300); return; }
      const b = e.target.closest('[data-a]'); if (!b) return;
      const a = b.dataset.a;
      if (a === 'sluit') sluit(); else if (a === 'volgende') { if (T.i >= T.qs.length && !T.done) verstuur(); else ga(1); } else if (a === 'vorige') ga(-1); else if (a === 'verstuur') verstuur();
    }
    function typ(e) {
      const t = e.target; if (!T || T.done) return; const q = T.qs[T.i]; if (!q) return;
      if (t.matches('[data-anders]')) {
        const val = ANDERS + ': ' + t.value;
        if (q.type === 'meer') { const cur = [...(T.a[q.id] || [])]; const k = cur.findIndex(isAnders); if (k >= 0) cur[k] = val; else cur.push(val); T.a[q.id] = cur; }
        else T.a[q.id] = val;
      } else if (t.matches('[data-datum]')) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t.value); T.a[q.id] = m ? `${m[3]}-${m[2]}-${m[1]}` : ''; }
      else if (t.matches('[data-in]')) { T.a[q.id] = t.value; groei(t); }
      if (T.msg) { T.msg = ''; const er = el.querySelector('.tf-err'); if (er) er.remove(); }
      bewaar();
    }
    function toets(e) {
      if (!T) return;
      const q = T.i >= 0 ? T.qs[T.i] : null, inVeld = /INPUT|TEXTAREA/.test(e.target.tagName);
      if (e.key === 'Escape') { e.preventDefault(); sluit(); return; }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        if (e.target.tagName === 'BUTTON' && !e.target.classList.contains('tf-ok')) return;
        e.preventDefault(); if (T.i >= T.qs.length && !T.done) verstuur(); else ga(1); return;
      }
      if (!inVeld && (e.key === 'ArrowDown' || e.key === 'PageDown')) { e.preventDefault(); ga(1); return; }
      if (!inVeld && (e.key === 'ArrowUp' || e.key === 'PageUp')) { e.preventDefault(); ga(-1); return; }
      if (q && !T.done && !inVeld && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if ((q.type === 'keuze' || q.type === 'meer') && /^[a-z]$/i.test(e.key)) { const j = e.key.toUpperCase().charCodeAt(0) - 65; if (j < q.opts.length) { e.preventDefault(); kies(j); } }
        else if (q.type === 'schaal' && /^[0-9]$/.test(e.key)) { const k = e.key === '0' ? 10 : +e.key; const [lo, hi] = q.opts || [1, 10]; if (k >= lo && k <= hi) { e.preventDefault(); T.a[q.id] = k; bewaar(); teken(); setTimeout(() => ga(1), 300); } }
      }
    }
    // Teruggaan in de browser sluit het formulier (opgeslagen), in plaats van de pagina te verlaten.
    window.OS_TF = { open, sluit, voorbeeld: () => open('analyse', {}, null) };

    // Link uit de mail: /os?formulier=analyse  → na het inloggen direct de vragenlijst openen.
    try {
      const u = new URL(location.href), w = u.searchParams.get('formulier');
      if (w) {
        u.searchParams.delete('formulier'); history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
        let n = 0; const t = setInterval(() => {
          n++; const P = window.OS_PRT, rol = window.__OS_ROL;
          if (n > 120) return clearInterval(t);
          if (rol && rol !== 'deelnemer' && rol !== 'lid' && w === 'analyse') { if (document.readyState === 'complete' && n > 6) { clearInterval(t); open('analyse', {}, null); } return; }
          if (!P || !P.me || !P.me.ok || !P.me.ok.r) return;
          clearInterval(t);
          setTimeout(() => { try { if (w === 'analyse') { if (window.OS_START_FORM) window.OS_START_FORM(); else if (window.prtOpenForm) window.prtOpenForm('analyse'); } else if (/^fb_/.test(w) && window.prtOpenForm) window.prtOpenForm(w, { evId: w.slice(3) }); } catch (e) { console.warn('formulier', e); } }, 600);
        }, 500);
      }
    } catch (e) { }
  })();
