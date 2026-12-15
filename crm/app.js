/* Setter CRM · crm.salarazimi.nl
   Alle data loopt via beveiligde databasefuncties (sp_*). De sleutel hieronder is de
   publieke "publishable" sleutel: die geeft zonder login nergens toegang toe. */
(() => {
  'use strict';
  const SB_URL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co';
  const SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
  const sb = window.supabase.createClient(SB_URL, SB_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'setter-crm-auth', detectSessionInUrl: false },
  });

  const STATUS = {
    nieuw: ['Nieuw', '#94a3b8'], contact: ['In gesprek', '#6aa5ff'], geboekt: ['Geboekt', '#a58bff'],
    no_show: ['No-show', '#f39a4a'], verschenen: ['Verschenen', '#4cc9d9'], aanbod: ['Aanbod gedaan', '#e3a33b'],
    gewonnen: ['Gewonnen', '#5fbf7f'], verloren: ['Verloren', '#8a8a8a'], gediskwalificeerd: ['Gediskwalificeerd', '#e0645a'],
  };
  const SETTER_STATUS = ['contact', 'geboekt', 'verloren', 'gediskwalificeerd'];
  const TYPES = { dm: 'DM', whatsapp: 'WhatsApp', bellen: 'Bellen', sms: 'SMS', email: 'E-mail', voice: 'Voice', video: 'Video' };
  const BRON = { meta_ad: 'Meta-ad', instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', snapchat: 'Snapchat', warm_netwerk: 'Warm netwerk', referral: 'Referral', event: 'Event', overig: 'Overig' };
  const INTAKE = [['product_interesse', 'Interesse'], ['bron', 'Bron'], ['rol', 'Rol'], ['branche', 'Branche'], ['omzet_band', 'Omzet'], ['winst_band', 'Winst'],
    ['medewerkers', 'Medewerkers'], ['jaren_actief', 'Jaren actief'], ['doel', 'Doel'], ['obstakel', 'Obstakel'], ['obstakel_tekst', 'Toelichting obstakel'],
    ['speelt_sinds', 'Speelt sinds'], ['kost_nu', 'Wat kost het nu'], ['regio', 'Regio'], ['leeftijd_band', 'Leeftijd'], ['editie', 'Editie'], ['diskwalificatie_reden', 'Reden diskwalificatie']];

  const S = { ik: null, leads: [], stats: {}, closers: [], inhoud: null, team: null, tab: 'vandaag', f: { q: '', soort: 'mijn', status: '' }, scr: 'routes' };
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const voorletters = n => String(n || '?').trim().split(/\s+/).slice(0, 2).map(x => x[0] || '').join('').toUpperCase() || '?';
  const tz = { timeZone: 'Europe/Amsterdam' };
  const dt = v => v ? new Date(v).toLocaleString('nl-NL', { ...tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const dag = v => v ? new Date(v).toLocaleDateString('nl-NL', { ...tz, day: 'numeric', month: 'short' }) : '';
  const geleden = v => {
    if (!v) return '';
    const m = Math.round((Date.now() - new Date(v)) / 60000);
    if (m < 1) return 'net'; if (m < 60) return m + ' min'; const u = Math.round(m / 60); if (u < 24) return u + ' u'; return Math.round(u / 24) + ' d';
  };
  const chip = s => { const [l, c] = STATUS[s] || [s || '?', '#888']; return `<span class="chip" style="--c:${c}">${esc(l)}</span>`; };

  function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('on'), 2600); }
  async function rpc(naam, args) {
    const { data, error } = await sb.rpc(naam, args || {});
    if (error) {
      if (/JWT|token|not authenticated/i.test(error.message || '')) { await sb.auth.signOut(); location.reload(); }
      throw new Error(error.message || 'Er ging iets mis.');
    }
    return data;
  }
  async function kopieer(t) { try { await navigator.clipboard.writeText(t); toast('Gekopieerd'); } catch (_) { toast('Kopiëren lukt niet in deze browser'); } }

  /* ------------------------------------------------------------ inloggen */
  let mail = '';
  function loginScherm(t, slecht) {
    $('#portaal').hidden = true; $('#login').hidden = false;
    const m = $('#login-msg'); m.textContent = t || ''; m.classList.toggle('bad', !!slecht);
  }
  $('#f-mail').addEventListener('submit', async e => {
    e.preventDefault();
    mail = $('#i-mail').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return loginScherm('Vul een geldig e-mailadres in.', true);
    const b = e.submitter || $('#f-mail button'); b.disabled = true;
    const { error } = await sb.auth.signInWithOtp({ email: mail, options: { shouldCreateUser: false } });
    b.disabled = false;
    if (error) return loginScherm(/not found|not allowed|signups/i.test(error.message) ? 'Dit adres heeft geen toegang. Vraag Alexander of Otto om een uitnodiging.' : error.message, true);
    $('#f-mail').hidden = true; $('#f-code').hidden = false; $('#i-code').focus();
    loginScherm('Code verstuurd naar ' + mail + '. Check ook je spam.');
  });
  $('#f-code').addEventListener('submit', async e => {
    e.preventDefault();
    const code = $('#i-code').value.replace(/\D/g, '');
    if (code.length < 6) return loginScherm('Vul de code uit je mail in.', true);
    const b = e.submitter || $('#f-code button'); b.disabled = true;
    let gelukt = false;
    for (const type of ['email', 'magiclink', 'invite', 'signup']) {
      const { error } = await sb.auth.verifyOtp({ email: mail, token: code, type });
      if (!error) { gelukt = true; break; }
    }
    b.disabled = false;
    if (!gelukt) return loginScherm('Deze code klopt niet of is verlopen.', true);
    start();
  });
  $('#b-terug').onclick = () => { $('#f-code').hidden = true; $('#f-mail').hidden = false; loginScherm(''); };
  $('#b-uit').onclick = async () => { await sb.auth.signOut(); location.hash = ''; location.reload(); };

  /* ------------------------------------------------------------ start */
  async function start() {
    const { data } = await sb.auth.getSession();
    if (!data.session) return loginScherm('');
    let ik;
    try { ik = await rpc('sp_ik'); } catch (e) { return loginScherm(e.message, true); }
    if (!ik || !ik.toegang) {
      await sb.auth.signOut();
      $('#f-code').hidden = true; $('#f-mail').hidden = false;
      return loginScherm('Je bent ingelogd, maar dit account heeft geen toegang tot het setter-CRM. Vraag Alexander of Otto om je als setter toe te voegen.', true);
    }
    S.ik = ik;
    $('#login').hidden = true; $('#portaal').hidden = false;
    tabs();
    await laad();
    route();
    setInterval(() => { if (document.visibilityState === 'visible' && $('#modal').hidden) laad().then(render); }, 60000);
  }
  async function laad() {
    const [leads, stats, closers] = await Promise.all([rpc('sp_leads'), rpc('sp_stats'), rpc('sp_closers')]);
    S.leads = leads || []; S.stats = stats || {}; S.closers = closers || [];
  }
  async function inhoud() { if (!S.inhoud) S.inhoud = await rpc('sp_inhoud'); return S.inhoud || {}; }

  const ICON = {
    vandaag: '<path d="M3 12l9-8 9 8"/><path d="M5 10v10h14V10"/>',
    leads: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7"/><path d="M18.5 14.8c1.7.8 2.7 2.5 3 5.2"/>',
    scripts: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/><path d="M9 13h7M9 17h7"/>',
    team: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>',
  };
  function tabs() {
    const t = [['vandaag', 'Vandaag'], ['leads', 'Leads'], ['scripts', 'Scripts']];
    if (S.ik.admin) t.push(['team', 'Team']);
    $('#tabs').innerHTML = t.map(([k, n]) => `<a href="#${k}" data-tab="${k}">${n}</a>`).join('');
    $('#bar').innerHTML = t.map(([k, n]) => `<a href="#${k}" data-tab="${k}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[k]}</svg>${n}</a>`).join('');
  }
  function route() {
    const h = (location.hash || '#vandaag').slice(1);
    S.tab = ['vandaag', 'leads', 'scripts', 'team'].includes(h) && (h !== 'team' || S.ik.admin) ? h : 'vandaag';
    $$('[data-tab]').forEach(a => a.classList.toggle('on', a.dataset.tab === S.tab));
    render();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);
  function render() {
    ({ vandaag: rVandaag, leads: rLeads, scripts: rScripts, team: rTeam })[S.tab]();
  }

  /* ------------------------------------------------------------ rijen */
  function rij(l, extra) {
    const sub = [l.instagram ? '@' + l.instagram : '', l.telefoon || '', BRON[l.bron] || l.bron || ''].filter(Boolean).join(' · ');
    let tag = '';
    if (extra === 'opvolgen') {
      tag = l.laatste_contact ? `<span class="tag">contact ${geleden(l.laatste_contact)} geleden</span>` : `<span class="tag warn">binnen ${geleden(l.binnen)} · nog geen contact</span>`;
    } else if (extra === 'call') tag = `<span class="tag">${esc(dt(l.volgende_call))}</span>`;
    else tag = `<span class="tag">${esc(dag(l.binnen))}</span>`;
    const setter = S.ik.admin && l.setter_naam ? `<span class="tag">${esc(l.setter_naam)}</span>` : (!l.setter_id ? '<span class="tag warn">pool</span>' : '');
    return `<div class="lr" data-lead="${esc(l.id)}"><div class="av">${esc(voorletters(l.naam))}</div>
      <div class="wie"><b>${esc(l.naam || 'Zonder naam')}</b><small>${esc(sub || '—')}</small></div>
      <div class="rechts">${tag}${setter}${chip(l.status)}</div></div>`;
  }
  function koppelRijen(root) { $$('[data-lead]', root).forEach(el => el.onclick = () => openLead(el.dataset.lead)); }

  /* ------------------------------------------------------------ vandaag */
  function rVandaag() {
    const st = S.stats, mijn = S.leads.filter(l => l.mijn);
    const opvolgen = mijn.filter(l => ['nieuw', 'contact'].includes(l.status) && !l.kill_list)
      .sort((a, b) => (a.laatste_contact ? 1 : 0) - (b.laatste_contact ? 1 : 0) || new Date(a.laatste_contact || a.binnen) - new Date(b.laatste_contact || b.binnen));
    const calls = (S.ik.admin ? S.leads : mijn).filter(l => l.volgende_call).sort((a, b) => new Date(a.volgende_call) - new Date(b.volgende_call));
    const pool = S.leads.filter(l => !l.setter_id && ['nieuw', 'contact'].includes(l.status)).slice(0, 20);
    const voornaam = String(S.ik.naam || '').split(' ')[0];
    const datum = new Date().toLocaleDateString('nl-NL', { ...tz, weekday: 'long', day: 'numeric', month: 'long' });
    $('#view').innerHTML = `
      <div class="kop"><div><h1>Hoi ${esc(voornaam)}</h1><p>${esc(datum)}</p></div>
        <div class="row"><button class="btn" id="b-eod">EOD maken</button><button class="btn gold" id="b-nieuw">+ Lead</button></div></div>
      <div class="kpis">
        <div class="kpi goud"><b>${st.geboekt_vandaag || 0}</b><span>Geboekt vandaag</span></div>
        <div class="kpi"><b>${st.contact_vandaag || 0}</b><span>Contactmomenten vandaag</span></div>
        <div class="kpi"><b>${st.geboekt_week || 0}</b><span>Geboekt deze week</span></div>
        <div class="kpi"><b>${st.mijn_open || 0}</b><span>Mijn open leads</span></div>
        <div class="kpi"><b>${st.pool || 0}</b><span>Open in de pool</span></div>
      </div>
      <div class="cols">
        <div class="card"><h2>Nu opvolgen <span class="n">${opvolgen.length}</span></h2>
          <div class="lijst">${opvolgen.slice(0, 40).map(l => rij(l, 'opvolgen')).join('') || '<p class="leeg">Niks open. Pak een lead uit de pool.</p>'}</div></div>
        <div style="display:flex;flex-direction:column;gap:16px;min-width:0">
          <div class="card"><h2>Calls gepland <span class="n">${calls.length}</span></h2>
            <div class="lijst">${calls.slice(0, 15).map(l => rij(l, 'call')).join('') || '<p class="leeg">Nog geen calls gepland.</p>'}</div></div>
          <div class="card"><h2>Nieuw in de pool <span class="n">${st.pool || 0}</span></h2>
            <div class="lijst">${pool.map(l => rij(l)).join('') || '<p class="leeg">De pool is leeg.</p>'}</div></div>
        </div>
      </div>`;
    koppelRijen($('#view'));
    $('#b-nieuw').onclick = nieuweLead;
    $('#b-eod').onclick = eod;
  }

  async function eod() {
    const c = await inhoud();
    const naam = S.ik.naam || '';
    const datum = new Date().toLocaleDateString('nl-NL', { ...tz, day: 'numeric', month: 'long' });
    const basis = (c.eod || 'EOD [je naam] · [datum]\nGeboekt totaal: X').replace('[je naam]', naam).replace('[datum]', datum)
      .replace(/Geboekt totaal: X/, 'Geboekt totaal: ' + (S.stats.geboekt_vandaag || 0));
    sheet(`<div class="sh-top"><h2>EOD-rapport</h2><button class="ib" data-dicht aria-label="Sluiten">✕</button></div>
      <div class="sh-body"><p class="muted small">Geboekt totaal is ingevuld uit het CRM. Vul de rest aan en plak hem in de groep.</p>
      <textarea id="eod-t" style="min-height:220px">${esc(basis)}</textarea>
      <button class="btn gold" id="eod-k">Kopieer</button></div>`);
    $('#eod-k').onclick = () => kopieer($('#eod-t').value);
  }

  /* ------------------------------------------------------------ leads */
  function rLeads() {
    const f = S.f;
    const soorten = [['mijn', 'Mijn leads'], ['pool', 'Pool']].concat(S.ik.admin ? [['alles', 'Alles']] : []);
    $('#view').innerHTML = `
      <div class="kop"><div><h1>Leads</h1><p>${S.ik.admin ? 'Alle leads van Salar' : 'Jouw leads en de open pool'}</p></div><button class="btn gold" id="b-nieuw">+ Lead</button></div>
      <div class="filters">
        <input id="q" type="search" placeholder="Zoek op naam, Instagram, telefoon of mail" value="${esc(f.q)}">
        <div class="seg" id="seg">${soorten.map(([k, n]) => `<button data-s="${k}" class="${f.soort === k ? 'on' : ''}">${n}</button>`).join('')}</div>
        <select id="st"><option value="">Alle statussen</option>${Object.entries(STATUS).map(([k, [n]]) => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${n}</option>`).join('')}</select>
      </div>
      <div class="card"><div class="lijst" id="lst"></div></div>`;
    const teken = () => {
      const q = f.q.toLowerCase().replace(/^@/, '');
      let l = S.leads.filter(x => f.soort === 'alles' || (f.soort === 'mijn' ? x.mijn : !x.setter_id));
      if (f.status) l = l.filter(x => x.status === f.status);
      if (q) l = l.filter(x => [x.naam, x.instagram, x.telefoon, x.email].some(v => String(v || '').toLowerCase().includes(q)));
      $('#lst').innerHTML = l.slice(0, 300).map(x => rij(x)).join('') + (l.length > 300 ? `<p class="leeg">Eerste 300 van ${l.length}. Zoek gerichter.</p>` : '') || '<p class="leeg">Geen leads gevonden.</p>';
      koppelRijen($('#lst'));
    };
    teken();
    $('#q').oninput = e => { f.q = e.target.value; teken(); };
    $('#st').onchange = e => { f.status = e.target.value; teken(); };
    $$('#seg button').forEach(b => b.onclick = () => { f.soort = b.dataset.s; $$('#seg button').forEach(x => x.classList.toggle('on', x === b)); teken(); });
    $('#b-nieuw').onclick = nieuweLead;
  }

  function nieuweLead() {
    sheet(`<div class="sh-top"><h2>Nieuwe lead</h2><button class="ib" data-dicht aria-label="Sluiten">✕</button></div>
      <form class="sh-body" id="f-nieuw" novalidate>
        <p class="muted small">Bijvoorbeeld een outbound gesprek. Bestaat de lead al, dan krijg je die (als hij nog vrij is).</p>
        <div><label for="n-naam">Naam</label><input id="n-naam" required maxlength="200"></div>
        <div><label for="n-ig">Instagram</label><input id="n-ig" placeholder="@gebruikersnaam" maxlength="100"></div>
        <div><label for="n-tel">Telefoon</label><input id="n-tel" inputmode="tel" maxlength="40"></div>
        <div><label for="n-mail">E-mail</label><input id="n-mail" type="email" maxlength="200"></div>
        <div><label for="n-bron">Bron</label><select id="n-bron">${Object.entries(BRON).map(([k, n]) => `<option value="${k}" ${k === 'instagram' ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        <div><label for="n-not">Notitie</label><textarea id="n-not" maxlength="4000"></textarea></div>
        <button class="btn gold" type="submit">Toevoegen</button>
      </form>`);
    $('#f-nieuw').onsubmit = async e => {
      e.preventDefault();
      try {
        const r = await rpc('sp_lead_nieuw', { p_naam: $('#n-naam').value, p_telefoon: $('#n-tel').value, p_instagram: $('#n-ig').value, p_email: $('#n-mail').value, p_bron: $('#n-bron').value, p_notitie: $('#n-not').value });
        if (!r.ok) return toast(r.reden);
        toast(r.bestond ? 'Deze lead bestond al en staat nu bij jou' : 'Lead toegevoegd');
        await laad(); render(); openLead(r.id);
      } catch (err) { toast(err.message); }
    };
  }

  /* ------------------------------------------------------------ lead-detail */
  function sheet(html) {
    $('#sheet').innerHTML = html; $('#modal').hidden = false; document.body.style.overflow = 'hidden';
    $$('[data-dicht]', $('#sheet')).forEach(b => b.onclick = sluit);
  }
  function sluit() { $('#modal').hidden = true; $('#sheet').innerHTML = ''; document.body.style.overflow = ''; }
  $('#modal').addEventListener('click', e => { if (e.target.id === 'modal') sluit(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').hidden) sluit(); });

  const waNummer = t => { let d = String(t || '').replace(/[^\d+]/g, ''); if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (d.startsWith('0')) d = '31' + d.slice(1); return d; };

  async function openLead(id) {
    sheet('<div class="sh-top"><h2>Laden…</h2><button class="ib" data-dicht aria-label="Sluiten">✕</button></div>');
    let l;
    try { l = await rpc('sp_lead', { p_lead: id }); } catch (e) { sluit(); return toast(e.message); }
    const c = await inhoud().catch(() => ({}));
    if (S.ik.admin && !S.team) S.team = await rpc('sp_team').catch(() => []);
    const vrij = !l.setter_id;
    const statusOpties = S.ik.admin ? Object.keys(STATUS) : SETTER_STATUS;
    const tl = [
      ...(l.contacten || []).map(x => ({ op: x.tijdstip, k: 'c', html: `<b>${esc(TYPES[x.type] || x.type)}</b> ${x.richting === 'in' ? '(binnen)' : ''}${x.uitkomst ? ' · ' + esc(x.uitkomst) : ''}${x.notitie ? `<br>${esc(x.notitie)}` : ''}<small>${esc(dt(x.tijdstip))}${x.door ? ' · ' + esc(x.door) : ''}</small>` })),
      ...(l.afspraken || []).map(x => ({ op: x.geboekt_op || x.gepland_voor, k: 'call', html: `<b>Call ${esc(dt(x.gepland_voor))}</b> · ${esc(x.status || '')}${x.closer ? ' · closer ' + esc(x.closer) : ''}${x.notitie ? `<br>${esc(x.notitie)}` : ''}<small>geboekt ${esc(dt(x.geboekt_op))}${x.setter ? ' door ' + esc(x.setter) : ''}</small>` })),
      ...(l.log || []).filter(x => x.veld !== 'afspraak').map(x => ({ op: x.op, k: 'log', html: `${esc(x.tekst || (x.veld + ': ' + (x.van || '–') + ' → ' + (x.naar || '–')))}${x.veld === 'status' ? ` (${esc((STATUS[x.van] || [x.van || '–'])[0])} → ${esc((STATUS[x.naar] || [x.naar])[0])})` : ''}<small>${esc(dt(x.op))}${x.door ? ' · ' + esc(x.door) : ''}</small>` })),
    ].sort((a, b) => new Date(b.op) - new Date(a.op));
    const intake = INTAKE.filter(([k]) => l[k] != null && l[k] !== '').map(([k, n]) => `<dt>${n}</dt><dd>${esc(k === 'bron' ? (BRON[l[k]] || l[k]) : l[k])}</dd>`).join('');
    const cal = c.calendly || {};
    sheet(`
      <div class="sh-top"><div class="av">${esc(voorletters(l.naam))}</div><h2>${esc(l.naam || 'Zonder naam')}</h2>${chip(l.status)}<button class="ib" data-dicht aria-label="Sluiten">✕</button></div>
      <div class="sh-body">
        <div class="acties">
          ${l.telefoon ? `<a class="btn sm" target="_blank" rel="noopener" href="https://wa.me/${esc(waNummer(l.telefoon))}">WhatsApp</a><a class="btn sm" href="tel:${esc(l.telefoon)}">Bel ${esc(l.telefoon)}</a>` : ''}
          ${l.instagram ? `<a class="btn sm" target="_blank" rel="noopener" href="https://instagram.com/${esc(encodeURIComponent(l.instagram))}">@${esc(l.instagram)}</a>` : ''}
          ${l.email ? `<a class="btn sm" href="mailto:${esc(l.email)}">${esc(l.email)}</a>` : ''}
          ${vrij ? '<button class="btn sm gold" id="b-claim">Claim deze lead</button>' : `<span class="tag">Setter: ${esc(l.setter_naam || '—')}</span>`}
        </div>
        ${S.ik.admin ? `<div class="card"><h2>Toewijzen</h2><select id="sel-setter"><option value="">Pool (geen setter)</option>${(S.team || []).filter(t => t.actief).map(t => `<option value="${esc(t.id)}" ${t.id === l.setter_id ? 'selected' : ''}>${esc(t.naam)}</option>`).join('')}</select></div>` : ''}

        <div class="card"><h2>Contact loggen</h2>
          <div class="keuze" id="k-type">${Object.entries(TYPES).map(([k, n], i) => `<button type="button" data-v="${k}" class="${(l.instagram ? k === 'dm' : k === 'whatsapp') ? 'on' : ''}">${n}</button>`).join('')}</div>
          <div class="keuze" id="k-richting" style="margin-top:8px"><button type="button" data-v="uit" class="on">Ik stuurde</button><button type="button" data-v="in">Lead reageerde</button></div>
          <label for="c-uit">Stap of uitkomst</label><input id="c-uit" maxlength="200" placeholder="bv. script 2 stap 3, wacht op tijdstip">
          <label for="c-not">Notitie</label><textarea id="c-not" maxlength="2000" placeholder="Wat speelt er?"></textarea>
          <button class="btn gold" id="b-contact" style="margin-top:12px">Opslaan</button>
        </div>

        <div class="card"><h2>Call boeken</h2>
          <p class="muted small" style="margin:0">Plan in via Calendly (${cal.meta ? `<a target="_blank" rel="noopener" href="${esc(cal.meta)}">Instagram/Facebook</a>` : 'link'}${cal.tiktok ? ` · <a target="_blank" rel="noopener" href="${esc(cal.tiktok)}">TikTok</a>` : ''}) en zet hem hier vast, zodat het team hem ziet.</p>
          <div class="row"><div class="grow"><label for="a-wan">Datum en tijd</label><input id="a-wan" type="datetime-local"></div>
          <div class="grow"><label for="a-clo">Closer</label><select id="a-clo"><option value="">Nog niet bekend</option>${S.closers.map(x => `<option value="${esc(x.id)}">${esc(x.naam)}</option>`).join('')}</select></div></div>
          <label for="a-not">Notitie voor de closer</label><textarea id="a-not" maxlength="2000" placeholder="Reden aanvraag, omzet/winst als bandbreedte, doel"></textarea>
          <button class="btn gold" id="b-call" style="margin-top:12px">Call vastzetten</button>
        </div>

        <div class="card"><h2>Status</h2>
          <div class="keuze" id="k-status">${statusOpties.map(k => `<button type="button" data-v="${k}" class="${l.status === k ? 'on' : ''}">${STATUS[k][0]}</button>`).join('')}</div>
          ${S.ik.admin ? '' : '<p class="muted small" style="margin:8px 0 0">Verschenen, no-show, aanbod en gewonnen zet de closer.</p>'}
        </div>

        <div class="card"><h2>Notitie</h2><textarea id="l-not" maxlength="4000">${esc(l.notitie || '')}</textarea><button class="btn" id="b-not" style="margin-top:10px">Notitie opslaan</button></div>

        ${intake ? `<div class="card"><h2>Aanmelding</h2><dl class="kv">${intake}<dt>Binnen</dt><dd>${esc(dt(l.aangemeld_op || l.created_at))}</dd></dl></div>` : ''}

        <div class="card"><h2>Tijdlijn</h2><div class="tijdlijn">${tl.map(x => `<div class="ti"><span class="dot ${x.k}"></span><div>${x.html}</div></div>`).join('') || '<p class="leeg">Nog niks gebeurd.</p>'}</div></div>
      </div>`);

    const kies = id => { const box = $(id); $$('button', box).forEach(b => b.onclick = () => { $$('button', box).forEach(x => x.classList.toggle('on', x === b)); }); };
    kies('#k-type'); kies('#k-richting');
    const actie = async (fn, args, ok) => {
      try { const r = await rpc(fn, args); if (r && r.ok === false) return toast(r.reden || 'Niet gelukt'); toast(ok); await laad(); render(); openLead(id); }
      catch (e) { toast(e.message); }
    };
    const claim = $('#b-claim'); if (claim) claim.onclick = () => actie('sp_claim', { p_lead: id }, 'Lead staat nu bij jou');
    const sel = $('#sel-setter'); if (sel) sel.onchange = () => actie('sp_toewijzen', { p_lead: id, p_setter: sel.value || null }, 'Toegewezen');
    $('#b-contact').onclick = () => actie('sp_contact', {
      p_lead: id, p_type: $('#k-type .on').dataset.v, p_richting: $('#k-richting .on').dataset.v,
      p_doel: null, p_uitkomst: $('#c-uit').value, p_notitie: $('#c-not').value,
    }, 'Contact opgeslagen');
    $('#b-call').onclick = () => {
      const v = $('#a-wan').value; if (!v) return toast('Kies een datum en tijd');
      actie('sp_afspraak', { p_lead: id, p_wanneer: new Date(v).toISOString(), p_closer: $('#a-clo').value || null, p_notitie: $('#a-not').value }, 'Call vastgezet');
    };
    $$('#k-status button').forEach(b => b.onclick = () => {
      const s = b.dataset.v; if (s === l.status) return;
      let reden = null;
      if (s === 'gediskwalificeerd') { reden = prompt('Waarom gediskwalificeerd? (bv. geen bedrijf, minderjarig)'); if (reden === null) return; }
      actie('sp_status', { p_lead: id, p_status: s, p_reden: reden }, 'Status: ' + STATUS[s][0]);
    });
    $('#b-not').onclick = () => actie('sp_notitie', { p_lead: id, p_tekst: $('#l-not').value }, 'Notitie opgeslagen');
  }

  /* ------------------------------------------------------------ scripts */
  const bericht = (txt, label) => `<div class="bericht"><span class="t">${label ? `<span class="lbl">${esc(label)}</span>` : ''}${esc(txt)}</span><button class="kopieer" data-k="${esc(txt)}">Kopieer</button></div>`;
  async function rScripts() {
    $('#view').innerHTML = '<p class="leeg">Scripts laden…</p>';
    let c; try { c = await inhoud(); } catch (e) { $('#view').innerHTML = `<p class="leeg">${esc(e.message)}</p>`; return; }
    if (!c || !c.routes) { $('#view').innerHTML = '<div class="kop"><div><h1>Scripts</h1></div></div><p class="leeg">De scripts staan nog niet in de database.</p>'; return; }
    const delen = [['routes', 'Routes'], ['bezwaren', 'Bezwaren'], ['followups', 'Follow-ups'], ['inplannen', 'Inplannen'], ['freebies', 'Freebies'], ['regels', 'Regels'], ['docs', 'SOP’s']];
    const d = S.scr;
    let html = '';
    if (d === 'routes') {
      html = `<p class="muted">${esc(c.intro || '')}</p><ul class="punten" style="margin-bottom:16px">${(c.schakelen || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>` +
        c.routes.map(r => `<details class="route" ${r.id === 'warm' ? 'open' : ''}><summary><span class="temp ${esc(r.id)}">${esc(r.temp)}</span><div><b>Script ${esc(r.nr)} · ${esc(r.naam)}</b><div class="muted small">${esc(r.wanneer)}</div></div></summary><div class="in">
          <p class="small"><b>Kern:</b> ${esc(r.kern)}</p><p class="small muted">Toon: ${esc(r.toon)} · Eindigt in: ${esc(r.eindigt)}${r.niet ? ' · Niet voor: ' + esc(r.niet) : ''}</p>
          ${(r.stappen || []).map(s => `<div class="stap"><h3><i>${esc(s.n)}</i>${esc(s.t)}</h3>
            ${(s.msgs || []).map(m => bericht(m.txt, m.label)).join('')}
            ${(s.items || []).length ? `<ul class="punten">${s.items.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
            ${(s.takken || []).map(t => `<div class="bericht" style="display:block"><span class="lbl">${esc(t.t)} · ${esc(t.als)}</span>${t.txt ? esc(t.txt) + ` <button class="kopieer" data-k="${esc(t.txt)}">Kopieer</button>` : ''}<div class="waarom">${esc(t.doe)}</div></div>`).join('')}
            ${s.let ? `<div class="let">Let op: ${esc(s.let)}</div>` : ''}${s.waarom ? `<div class="waarom">${esc(s.waarom)}</div>` : ''}</div>`).join('')}
          ${r.klaar ? `<p class="small" style="margin-top:12px"><b>Klaar als:</b> ${esc(r.klaar)}</p>` : ''}</div></details>`).join('');
    } else if (d === 'bezwaren') {
      html = `<p class="muted">${esc(c.bezwaarRegel || '')}</p>` + (c.bezwaren || []).map(b => `<div class="card" style="margin-bottom:10px"><h2>${esc(b[0])} <span class="n">${esc(b[1])}</span></h2>${bericht(b[2])}${b[3] ? `<div class="waarom">${esc(b[3])}</div>` : ''}</div>`).join('');
    } else if (d === 'followups') {
      html = (c.followups || []).map(f => `<div class="card" style="margin-bottom:10px"><h2>${esc(f[0])} <span class="n">${esc(f[1])}</span></h2>${bericht(f[2])}</div>`).join('') + `<p class="muted">${esc(c.followupRegel || '')}</p>`;
    } else if (d === 'inplannen') {
      const cal = c.calendly || {};
      html = `<div class="card" style="margin-bottom:12px"><h2>Calendly</h2><div class="acties">${cal.meta ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(cal.meta)}">Instagram/Facebook-link</a>` : ''}${cal.tiktok ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(cal.tiktok)}">TikTok-link</a>` : ''}</div><ul class="punten">${(c.calendlyRegels || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div class="card" style="margin-bottom:12px"><h2>Na het inplannen (3 berichten)</h2>${(c.naInplannen || []).map(x => bericht(x)).join('')}</div>
        <div class="card"><h2>Melding aan Alexander</h2><ul class="punten">${(c.melding || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
    } else if (d === 'freebies') {
      html = `<div class="card" style="margin-bottom:12px"><h2>Bericht bij de freebie</h2>${bericht(c.freebieBericht || '')}<div class="waarom">${esc(c.freebieCta || '')}</div></div>
        <div class="card" style="margin-bottom:12px"><h2>Keywords</h2><div class="keuze">${(c.keywords || []).map(k => `<span class="tag">${esc(k)}</span>`).join(' ')}</div></div>
        <div class="card"><table class="t"><tr><th>Keyword</th><th>Guide</th><th>Voor ondernemers bij wie…</th></tr>${(c.freebies || []).map(f => `<tr><td><b>${esc(f[0])}</b></td><td>${esc(f[1])}</td><td class="muted">${esc(f[2])}</td></tr>`).join('')}</table></div>`;
    } else if (d === 'regels') {
      const b = c.basis || {};
      html = `<div class="card" style="margin-bottom:12px"><h2>Stem van Salar</h2><ul class="punten">${(b.stem || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div class="card" style="margin-bottom:12px"><h2>Bevestigingen</h2>${(b.bevestigingen || []).map(x => bericht(x)).join('')}<div class="waarom">${esc(b.bevestigRegel || '')}</div></div>
        <div class="card" style="margin-bottom:12px"><h2>Nooit doen</h2><table class="t">${(b.nooit || []).map(x => `<tr><td><b>${esc(x[0])}</b></td><td class="muted">${esc(x[1])}</td></tr>`).join('')}</table></div>
        <div class="card" style="margin-bottom:12px"><h2>Reactiesnelheid</h2><table class="t">${(b.snelheid || []).map(x => `<tr><td>${esc(x[0])}</td><td><b>${esc(x[1])}</b></td></tr>`).join('')}</table></div>
        <div class="card" style="margin-bottom:12px"><h2>Comments</h2><table class="t">${(c.comments || []).map(x => `<tr><td><b>${esc(x[0])}</b><div class="muted small">${esc(x[1])}</div></td><td>${esc(x[2])}${x[3] ? bericht(x[3]) : ''}</td></tr>`).join('')}</table><ul class="punten">${(c.commentRegels || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        <div class="card" style="margin-bottom:12px"><h2>Afsluiten zonder inplannen</h2><table class="t">${(c.afsluiten || []).map(x => `<tr><td><b>${esc(x[0])}</b></td><td class="muted">${esc(x[1])}</td></tr>`).join('')}</table></div>
        <div class="card"><h2>TikTok</h2><table class="t">${(c.tiktok || []).map(x => `<tr><td><b>${esc(x[0])}</b></td><td class="muted">${esc(x[1])}</td></tr>`).join('')}</table></div>`;
    } else if (d === 'docs') {
      html = `<div class="card"><table class="t"><tr><th>Document</th><th>Instagram/Facebook</th><th>TikTok</th></tr>${(c.docs || []).map(x => `<tr><td><b>${x.nr != null ? 'SOP ' + esc(x.nr) + ' · ' : ''}${esc(x.t)}</b>${x.wat ? `<div class="muted small">${esc(x.wat)}</div>` : ''}</td><td>${x.meta ? `<a target="_blank" rel="noopener" href="${esc(x.meta)}">Openen</a>` : ''}</td><td>${x.tiktok ? `<a target="_blank" rel="noopener" href="${esc(x.tiktok)}">${esc(x.tiktokT || 'Openen')}</a>` : ''}</td></tr>`).join('')}</table></div>`;
    }
    $('#view').innerHTML = `<div class="kop"><div><h1>Scripts</h1><p>${esc(c.bron || '')}${c.versie ? ' · versie ' + esc(c.versie) : ''}</p></div></div>
      <div class="sub-tabs keuze">${delen.map(([k, n]) => `<button data-d="${k}" class="${d === k ? 'on' : ''}">${n}</button>`).join('')}</div>${html}`;
    $$('[data-d]').forEach(b => b.onclick = () => { S.scr = b.dataset.d; rScripts(); });
    $$('.kopieer').forEach(b => b.onclick = e => { e.preventDefault(); kopieer(b.dataset.k); });
  }

  /* ------------------------------------------------------------ team (beheer) */
  async function rTeam() {
    $('#view').innerHTML = '<p class="leeg">Team laden…</p>';
    try { S.team = await rpc('sp_team'); } catch (e) { $('#view').innerHTML = `<p class="leeg">${esc(e.message)}</p>`; return; }
    $('#view').innerHTML = `<div class="kop"><div><h1>Team</h1><p>Setters met toegang tot dit CRM</p></div></div>
      <div class="cols">
        <div class="card"><h2>Setters <span class="n">${S.team.length}</span></h2>
          <table class="t"><tr><th>Naam</th><th>Open</th><th>Contact 7d</th><th>Geboekt 7d</th><th></th></tr>
          ${S.team.map(t => `<tr><td><b>${esc(t.naam)}</b><div class="muted small">${esc(t.email || '')} · ${t.rol === 'setter' ? 'setter' : 'sales (ook app)'}${t.account ? '' : ' · nog niet ingelogd'}</div></td>
            <td>${t.leads}</td><td>${t.contact_7d}</td><td>${t.geboekt_7d}</td>
            <td>${t.rol === 'setter' ? `<button class="btn sm ${t.actief ? 'bad' : ''}" data-act="${esc(t.id)}" data-aan="${t.actief ? '0' : '1'}">${t.actief ? 'Toegang uit' : 'Toegang aan'}</button>` : '<span class="muted small">via app</span>'}</td></tr>`).join('') || '<tr><td colspan="5" class="leeg">Nog geen setters.</td></tr>'}
          </table></div>
        <div class="card"><h2>Setter toevoegen</h2>
          <form id="f-setter" novalidate><label for="s-naam">Naam</label><input id="s-naam" maxlength="200" required>
          <label for="s-mail">E-mailadres</label><input id="s-mail" type="email" maxlength="200" required>
          <button class="btn gold" type="submit" style="margin-top:14px">Toevoegen</button></form>
          <p class="muted small">De setter logt daarna in op app.salarazimi.nl/crm met dit adres en een code uit de mail. Een setter ziet alleen zijn eigen leads en de open pool: geen bedragen, deals of andere onderdelen van de app.</p>
        </div>
      </div>`;
    $$('[data-act]').forEach(b => b.onclick = async () => {
      try { const r = await rpc('sp_setter_actief', { p_person: b.dataset.act, p_aan: b.dataset.aan === '1' }); if (!r.ok) return toast(r.reden); toast('Bijgewerkt'); rTeam(); } catch (e) { toast(e.message); }
    });
    $('#f-setter').onsubmit = async e => {
      e.preventDefault();
      try {
        const email = $('#s-mail').value.trim().toLowerCase();
        const r = await rpc('sp_setter_toevoegen', { p_naam: $('#s-naam').value, p_email: email }); if (!r.ok) return toast(r.reden);
        /* account aanmaken + inlogmail (zelfde manier als de app); de database koppelt het account aan de setter */
        const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: location.origin } });
        toast(error ? 'Setter toegevoegd, maar de mail ging niet weg: ' + error.message : 'Setter toegevoegd en uitgenodigd per mail');
        rTeam();
      } catch (err) { toast(err.message); }
    };
  }

  start();
})();
