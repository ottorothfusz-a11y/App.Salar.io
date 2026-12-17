/* Salar Azimi OS · runtime-adapter
   Het OS is gebouwd als Claude-artifact en praat met `claude.use(...)`.
   Deze adapter levert dezelfde functies, maar dan op de eigen Supabase-database:
     db        → tabel os_docs (beveiligd met RLS, live updates via Realtime)
     user      → Supabase-login (code per mail) + rol uit os_leden
     assets    → privé opslag-bucket os-assets, geserveerd via /_blob/<id> (service worker)
     downloads → gewone browserdownload
     sample    → /api/os-ai (Claude via de server, sleutel staat nooit in de browser)
     mcp       → nog niet gekoppeld (Gmail, Drive, Metricool…): het OS toont dan zelf een melding
   De sleutel hieronder is de publieke "publishable" sleutel; zonder login geeft die nergens toegang toe. */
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
    const B = {
      sb,
      async ready() {
        const { data } = await sb.auth.getSession();
        session = data.session;
        if (!session) return false;
        const { data: rows, error } = await sb.rpc('os_ik');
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
      watch(cb) {
        listeners.add(cb);
        if (!channel) {
          channel = sb.channel('os_docs')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'os_docs' }, p => {
              const row = p.new && p.new.col ? p.new : p.old;
              if (row && row.col) listeners.forEach(f => { try { f(row.col, row.id) } catch (e) { console.error(e) } });
            })
            .subscribe();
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
    const touch = (col, id) => { pending.add(col); if (id) pending.add(col + '/' + id); if (!timer) timer = setTimeout(flush, 120); };
    B.watch(touch);
    // vangnet als Realtime even wegvalt: elke 45 s alles wat open staat opnieuw lezen
    setInterval(() => { if (document.visibilityState === 'visible') subs.forEach(refresh); }, 45000);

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
      me: async () => ({ id: l().id || B.uid(), name: l().naam || '', email: B.email() || '' }),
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
      w.innerHTML = `<style>#osLogin{position:fixed;inset:0;z-index:99999;background:#0B0B0D;display:grid;place-items:center;font:14px Inter,-apple-system,sans-serif;color:#F2F2F4;padding:16px}
#osLogin .k{width:100%;max-width:380px;background:#131316;border:1px solid #26262C;border-radius:14px;padding:28px 24px;box-shadow:0 12px 40px rgba(0,0,0,.55)}
#osLogin h1{margin:0 0 6px;font-size:21px;text-align:center}#osLogin p{margin:0 0 14px;color:#A3A3AC;text-align:center}
#osLogin label{display:block;font-size:12.5px;color:#A3A3AC;font-weight:600;margin:10px 0 6px}
#osLogin input{width:100%;box-sizing:border-box;background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:11px 12px;color:#F2F2F4;font:inherit;outline:none}
#osLogin input:focus{border-color:#C9A24A}#osLogin button{width:100%;margin-top:14px;height:38px;border-radius:10px;border:0;background:#C9A24A;color:#1B1B1B;font-weight:650;font:inherit;font-weight:650;cursor:pointer}
#osLogin .m{min-height:18px;margin-top:12px;font-size:13px;color:#A3A3AC;text-align:center}#osLogin .m.b{color:#d03b3b}</style>
<div class="k"><h1>Salar Azimi OS</h1><p>Log in met je e-mailadres. Je krijgt een code van 6 cijfers.</p>
<form id="olM"><label for="olE">E-mailadres</label><input id="olE" type="email" autocomplete="email" required><button>Stuur code</button></form>
<form id="olC" hidden><label for="olK">Code uit je mail</label><input id="olK" inputmode="numeric" autocomplete="one-time-code" maxlength="8"><button>Inloggen</button></form>
<div class="m" id="olMsg"></div></div>`;
      document.body.appendChild(w);
      const msg = (t, b) => { const m = w.querySelector('#olMsg'); m.textContent = t || ''; m.className = 'm' + (b ? ' b' : ''); };
      if (melding) msg(melding, true);
      let mail = '';
      w.querySelector('#olM').onsubmit = async e => {
        e.preventDefault(); mail = w.querySelector('#olE').value.trim().toLowerCase();
        const { error } = await sb.auth.signInWithOtp({ email: mail, options: { shouldCreateUser: false } });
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
      for (;;) {
        let ok = false;
        try { ok = await B.ready(); } catch (e) { melding = 'Er ging iets mis bij het laden van je account.'; console.error(e); }
        if (ok && B.lid() && B.lid().actief !== false) break;
        if (ok) { melding = 'Je bent ingelogd, maar dit account heeft (nog) geen toegang tot het OS. Vraag Alexander of Otto om je toe te voegen.'; await B.sb.auth.signOut(); }
        await loginScreen(B.sb, melding);
        melding = '';
      }
      if (B.sendToken && navigator.serviceWorker) {
        B.sendToken();
        navigator.serviceWorker.addEventListener('controllerchange', B.sendToken);
        navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.t === 'need-token') B.sendToken(); });
      }
      setTimeout(() => toegangKnop(B), 1500);
      return { B, db: makeDb(B), user: makeUser(B), assets: makeAssets(B), sample: makeSample(B) };
    })();
    return bootP;
  }

  /* ------------------------------------------------------------ toegangsbeheer (eigenaar) */
  function toegangKnop(B) {
    if (!B.sb || !B.lid() || B.lid().rol !== 'eigenaar') return;
    const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const k = document.createElement('button');
    k.id = 'osToegang'; k.type = 'button'; k.textContent = 'Toegang';
    k.style.cssText = 'position:fixed;left:14px;bottom:14px;z-index:9990;height:32px;padding:0 12px;border-radius:10px;border:1px solid #26262C;background:#131316;color:#F2F2F4;font:600 12.5px Inter,-apple-system,sans-serif;cursor:pointer;opacity:.85';
    document.body.appendChild(k);
    k.onclick = async () => {
      const w = document.createElement('div');
      w.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.6);display:grid;place-items:center;padding:16px;font:14px Inter,-apple-system,sans-serif';
      const teken = async (melding) => {
        const { data, error } = await B.sb.rpc('os_leden_lijst');
        const rij = l => `<tr><td style="padding:8px 6px"><b>${esc(l.naam || '')}</b><div style="color:#A3A3AC;font-size:12.5px">${esc(l.email)}${l.account ? '' : ' · nog niet ingelogd'}</div></td>
          <td style="padding:8px 6px"><select data-rol="${esc(l.email)}" style="background:#0B0B0D;color:#F2F2F4;border:1px solid #26262C;border-radius:8px;padding:5px">${['eigenaar', 'editor', 'lid'].map(r => `<option ${r === l.rol ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
          <td style="padding:8px 6px"><button data-aan="${esc(l.email)}" data-v="${l.actief ? 0 : 1}" style="background:none;border:1px solid #26262C;border-radius:8px;color:${l.actief ? '#d03b3b' : '#F2F2F4'};padding:5px 9px;cursor:pointer">${l.actief ? 'Uitzetten' : 'Aanzetten'}</button></td></tr>`;
        w.innerHTML = `<div style="width:min(640px,100%);max-height:90vh;overflow:auto;background:#131316;border:1px solid #26262C;border-radius:14px;padding:20px;color:#F2F2F4">
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0;font-size:18px">Toegang tot het OS</h2><button data-dicht style="background:none;border:0;color:#A3A3AC;font-size:18px;cursor:pointer">✕</button></div>
          <p style="color:#A3A3AC;margin:6px 0 14px;font-size:13px">Eigenaar: alles. Editor: alles behalve de wachtwoordkluis. Lid: alleen eigen gegevens (deelnemers, setters).</p>
          ${error ? `<p style="color:#d03b3b">${esc(error.message)}</p>` : `<table style="width:100%;border-collapse:collapse">${(data || []).map(rij).join('')}</table>`}
          <form id="osNieuw" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:16px">
            <input name="naam" placeholder="Naam" style="flex:1 1 140px;background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:9px;color:#F2F2F4">
            <input name="email" type="email" placeholder="E-mailadres" required style="flex:2 1 200px;background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:9px;color:#F2F2F4">
            <select name="rol" style="background:#0B0B0D;border:1px solid #26262C;border-radius:10px;padding:9px;color:#F2F2F4"><option>editor</option><option>lid</option><option>eigenaar</option></select>
            <button style="background:#C9A24A;color:#1B1B1B;border:0;border-radius:10px;padding:0 14px;font-weight:650;cursor:pointer">Uitnodigen</button></form>
          <p style="min-height:18px;margin:10px 0 0;font-size:13px;color:#A3A3AC">${esc(melding || '')}</p></div>`;
        w.querySelector('[data-dicht]').onclick = () => w.remove();
        const zet = async (l, wijz) => { const { data: r, error: e } = await B.sb.rpc('os_lid_zet', { p_email: l.email, p_naam: l.naam, p_rol: wijz.rol || l.rol, p_actief: wijz.actief == null ? l.actief : wijz.actief }); teken(e ? e.message : (r && r.ok ? 'Bijgewerkt.' : (r && r.reden) || 'Niet gelukt.')); };
        w.querySelectorAll('[data-rol]').forEach(s => s.onchange = () => zet((data || []).find(x => x.email === s.dataset.rol), { rol: s.value }));
        w.querySelectorAll('[data-aan]').forEach(b => b.onclick = () => zet((data || []).find(x => x.email === b.dataset.aan), { actief: b.dataset.v === '1' }));
        w.querySelector('#osNieuw').onsubmit = async e => {
          e.preventDefault(); const f = e.target; const email = f.email.value.trim().toLowerCase();
          const { data: r, error: er } = await B.sb.rpc('os_lid_zet', { p_email: email, p_naam: f.naam.value, p_rol: f.rol.value, p_actief: true });
          if (er || !r || !r.ok) return teken(er ? er.message : (r && r.reden) || 'Niet gelukt.');
          const { error: me } = await B.sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: location.origin + '/os' } });
          teken(me ? 'Toegevoegd, maar de uitnodigingsmail ging niet weg: ' + me.message : 'Toegevoegd. ' + email + ' krijgt een mail met een inlogcode.');
        };
      };
      document.body.appendChild(w); teken('');
    };
  }

  window.claude = {
    async use(name) {
      const R = await boot();
      switch (name) {
        case 'db': return R.db;
        case 'user': return R.user;
        case 'assets': return R.assets;
        case 'downloads': return downloads;
        case 'sample': return R.sample;
        case 'mcp': return null; // koppelingen (Gmail, Drive, Metricool…) volgen later
        default: return null;
      }
    },
  };
  // uitloggen vanuit de console of een knop: osLogout()
  window.osLogout = async () => { const R = await boot(); if (R.B.sb) await R.B.sb.auth.signOut(); location.reload(); };
})();
