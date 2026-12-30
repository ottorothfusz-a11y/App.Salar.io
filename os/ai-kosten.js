/* Salar Azimi OS · AI-kosten
   Losse laag naast het OS (geladen door api/os.js), zodat hij blijft werken bij elke nieuwe OS-versie.
   1. Melding bij elke zware AI-actie: "gebruikt AI-credits" en daarna de geschatte kosten.
   2. Blok "AI-kosten" op het Dashboard voor eigenaren: vandaag, 7 dagen, maand, en een overzicht per persoon en per dag.
   Alleen het team ziet dit (eigenaar, editor, lid). Deelnemers krijgen geen melding, geen blok en geen cijfers.
   De bedragen zijn schattingen: tokens uit os_runlog maal de prijs in ai_prijzen.
   Alles staat in try/catch: een fout hier mag het OS nooit raken. */
(function () {
  'use strict';
  if (window.__OS_AI_KOSTEN) return;
  window.__OS_AI_KOSTEN = true;
  var SB_URL = 'https://rvmvabwxmwgehwsfxbrt.supabase.co';
  var SB_KEY = 'sb_publishable_2XVBN_EfweQ2BHokfwVf2w_sShErQGY';
  var ZWAAR_VANAF = 7000;   // tekens in het verzoek: daarboven telt het als zware AI-actie
  var MELD_VANAF = 0.01;    // dollar: kleinere bedragen geven geen melding

  function token() {
    try {
      var v = JSON.parse(localStorage.getItem('os-auth') || 'null');
      var s = v && (v.access_token ? v : (v.currentSession || v.session));
      return s && s.access_token ? s.access_token : null;
    } catch (e) { return null; }
  }
  function rpc(naam) {
    var t = token();
    if (!t) return Promise.resolve(null);
    return origFetch(SB_URL + '/rest/v1/rpc/' + naam, {
      method: 'POST',
      headers: { apikey: SB_KEY, authorization: 'Bearer ' + t, 'content-type': 'application/json' },
      body: '{}'
    }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
  }
  function usd(n) {
    n = Number(n) || 0;
    return '$' + n.toFixed(2).replace('.', ',');
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------------------------------------------------------- stijl */
  function stijl() {
    if (document.getElementById('osak-css')) return;
    var st = document.createElement('style');
    st.id = 'osak-css';
    st.textContent =
      '#osak-toasts{position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147483000;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none;max-width:92vw}' +
      '.osak-toast{font:500 13px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;background:#16181d;color:#fff;border:1px solid #2c313a;border-radius:10px;padding:9px 14px;box-shadow:0 6px 24px rgba(0,0,0,.35);opacity:0;transition:opacity .25s;text-align:center}' +
      '.osak-toast.aan{opacity:1}.osak-toast b{color:#ffd27a;font-weight:600}' +
      '#osak-laag{position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:5vh 12px;overflow:auto}' +
      '#osak-paneel{font:400 14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:#fff;color:#16181d;border-radius:14px;max-width:640px;width:100%;padding:20px 22px;box-shadow:0 20px 60px rgba(0,0,0,.4)}' +
      '#osak-paneel h2{font-size:18px;margin:0 0 2px}#osak-paneel h3{font-size:13px;margin:18px 0 6px;text-transform:uppercase;letter-spacing:.04em;color:#6b7280}' +
      '#osak-paneel .sub{color:#6b7280;font-size:12.5px;margin-bottom:12px}' +
      '#osak-paneel .tegels{display:flex;gap:10px;flex-wrap:wrap}#osak-paneel .tegel{flex:1 1 120px;background:#f4f5f7;border-radius:10px;padding:10px 12px}' +
      '#osak-paneel .tegel span{display:block;color:#6b7280;font-size:12px}#osak-paneel .tegel b{font-size:20px}' +
      '#osak-paneel table{width:100%;border-collapse:collapse;font-size:13px}#osak-paneel th{font-weight:600;color:#6b7280;text-align:right;padding:5px 6px;border-bottom:1px solid #e5e7eb}' +
      '#osak-paneel td{text-align:right;padding:5px 6px;border-bottom:1px solid #f0f1f3;font-variant-numeric:tabular-nums}' +
      '#osak-paneel th:first-child,#osak-paneel td:first-child{text-align:left;word-break:break-all}' +
      '#osak-paneel .sluit{float:right;border:0;background:#f4f5f7;border-radius:8px;padding:6px 10px;cursor:pointer;font:600 13px system-ui,sans-serif}';
    document.head.appendChild(st);
  }

  /* -------------------------------------------------------------- melding */
  function toast(html, ms) {
    try {
      stijl();
      var bak = document.getElementById('osak-toasts');
      if (!bak) { bak = document.createElement('div'); bak.id = 'osak-toasts'; document.body.appendChild(bak); }
      var t = document.createElement('div');
      t.className = 'osak-toast';
      t.innerHTML = html;
      bak.appendChild(t);
      requestAnimationFrame(function () { t.classList.add('aan'); });
      setTimeout(function () {
        t.classList.remove('aan');
        setTimeout(function () { try { t.remove(); } catch (e) {} }, 300);
      }, ms || 5000);
    } catch (e) {}
  }
  var laatsteId;            // id van de laatste AI-actie van deze gebruiker waarvoor al gemeld is
  var team = false;         // alleen teamleden (eigenaar, editor, lid) krijgen meldingen; deelnemers zien niets
  function naAfloop(zwaar, gelukt) {
    rpc('os_ai_kosten_mij').then(function (k) {
      if (!k || !k.ok) return;
      team = true;
      // Alleen melden als er echt een nieuwe AI-actie in het log staat (geweigerde verzoeken kosten niets).
      var nieuw = laatsteId === undefined ? gelukt : (k.id != null && k.id !== laatsteId);
      if (k.id != null) laatsteId = k.id;
      if (!nieuw) return;
      ovzAt = 0; kaart();
      var laatste = Number(k.laatste) || 0;
      if (!zwaar && laatste < MELD_VANAF) return;
      toast('AI-credits gebruikt · geschatte kosten <b>' + usd(laatste) + '</b> · jij vandaag <b>' + usd(k.vandaag) + '</b>', 7000);
    });
  }

  /* ------------------------------------------- AI-aanroepen herkennen (/api/os-ai) */
  var origFetch = window.fetch.bind(window);
  var AI_ROUTE = /\/api\/os-ai(\?|$)/;
  window.fetch = function (input, init) {
    var p = origFetch.apply(window, arguments);
    try {
      var u = typeof input === 'string' ? input : (input && input.url) || '';
      if (AI_ROUTE.test(u)) {
        var body = init && typeof init.body === 'string' ? init.body : '';
        var zwaar = body.length > ZWAAR_VANAF;
        if (zwaar && team) toast('Deze actie gebruikt <b>AI-credits</b>. De geschatte kosten volgen zo.', 4000);
        p.then(function (r) { naAfloop(zwaar, !!(r && r.ok)); }, function () {});
      }
    } catch (e) {}
    return p;
  };

  /* ------------------------------------------------------- kostenoverzicht */
  function datum(d) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ''));
    return m ? m[3] + '-' + m[2] : String(d || '');
  }
  function paneel(o) {
    stijl();
    var oud = document.getElementById('osak-laag'); if (oud) oud.remove();
    var dagen = (o.dagen || []).map(function (d) {
      return '<tr><td>' + esc(datum(d.dag)) + '</td><td>' + esc(d.runs) + '</td><td>' + esc(d.zwaar) + '</td><td>' + usd(d.kosten) + '</td></tr>';
    }).join('');
    var pers = (o.personen || []).map(function (p) {
      return '<tr><td>' + esc(p.door) + '</td><td>' + usd(p.vandaag) + '</td><td>' + usd(p.week) + '</td><td>' + usd(p.maand) + '</td></tr>';
    }).join('');
    var laag = document.createElement('div');
    laag.id = 'osak-laag';
    laag.innerHTML =
      '<div id="osak-paneel" role="dialog" aria-label="AI-kosten">' +
      '<button class="sluit" type="button">Sluiten</button>' +
      '<h2>AI-kosten</h2>' +
      '<div class="sub">Geschatte kosten van de AI-functies in het OS (screenshots uitlezen, coach, trainer, advies). Schatting op basis van verbruikte tokens, in dollars.</div>' +
      '<div class="tegels">' +
      '<div class="tegel"><span>Vandaag</span><b>' + usd(o.vandaag) + '</b></div>' +
      '<div class="tegel"><span>Laatste 7 dagen</span><b>' + usd(o.week) + '</b></div>' +
      '<div class="tegel"><span>Deze maand</span><b>' + usd(o.maand) + '</b></div>' +
      '</div>' +
      '<h3>Per persoon</h3><table><thead><tr><th>Wie</th><th>Vandaag</th><th>7 dagen</th><th>Maand</th></tr></thead><tbody>' + (pers || '<tr><td colspan="4">Nog geen verbruik.</td></tr>') + '</tbody></table>' +
      '<h3>Per dag</h3><table><thead><tr><th>Dag</th><th>AI-acties</th><th>Waarvan zwaar</th><th>Geschatte kosten</th></tr></thead><tbody>' + (dagen || '<tr><td colspan="4">Nog geen verbruik.</td></tr>') + '</tbody></table>' +
      '</div>';
    laag.addEventListener('click', function (e) {
      if (e.target === laag || (e.target.classList && e.target.classList.contains('sluit'))) laag.remove();
    });
    document.body.appendChild(laag);
  }
  function openOverzicht() {
    rpc('os_ai_kosten_overzicht').then(function (o) {
      if (o && o.ok) paneel(o); else toast('Het kostenoverzicht kon niet laden.', 4000);
    });
  }
  window.OS_AI_KOSTEN = { open: openOverzicht };

  /* ------------------------------------------------ blok op het Dashboard */
  var eigenaar = false, ovz = null, ovzAt = 0, bezig = false;
  function haalOvz() {
    if (bezig || (ovz && Date.now() - ovzAt < 120000)) return;
    bezig = true;
    rpc('os_ai_kosten_overzicht').then(function (o) {
      bezig = false;
      if (o && o.ok) { ovz = o; ovzAt = Date.now(); kaart(); }
    });
  }
  function opDashboard() {
    var a = document.querySelector('#side button.nav.on');
    return !!(a && a.dataset && a.dataset.go === 'overview');
  }
  function tegel(naam, bedrag) {
    return '<div style="text-align:right"><div style="opacity:.6;font-size:12px">' + naam + '</div>' +
      '<div style="font-weight:700;font-size:18px;font-variant-numeric:tabular-nums">' + usd(bedrag) + '</div></div>';
  }
  // Het OS tekent het Dashboard steeds opnieuw; dit zet het blok dan direct terug, onder de begroeting.
  function kaart() {
    try {
      if (!eigenaar) return;
      var main = document.getElementById('main'); if (!main) return;
      var k = document.getElementById('osak-kaart');
      if (!opDashboard()) { if (k) k.remove(); return; }
      if (!ovz) { haalOvz(); return; }
      var html = '<div class="cb" style="display:flex;align-items:center;gap:22px;flex-wrap:wrap">' +
        '<div style="flex:1 1 200px;min-width:0"><div style="font-weight:600;font-size:15px">AI-kosten</div>' +
        '<div style="opacity:.6;font-size:12.5px">Geschatte kosten van de AI-functies in het OS, in dollars</div></div>' +
        tegel('Vandaag', ovz.vandaag) + tegel('7 dagen', ovz.week) + tegel('Deze maand', ovz.maand) +
        '<button type="button" data-osak-open="1" style="font:inherit;font-size:13px;font-weight:600;border:1px solid rgba(128,128,128,.35);background:transparent;border-radius:999px;padding:7px 13px;cursor:pointer;color:inherit">Per persoon en per dag</button></div>';
      if (!k) {
        k = document.createElement('div'); k.id = 'osak-kaart'; k.className = 'card';
        k.addEventListener('click', function (e) {
          if (e.target && e.target.closest && e.target.closest('[data-osak-open]')) openOverzicht();
        });
      }
      if (k.__html !== html) { k.innerHTML = html; k.__html = html; }
      var ph = main.querySelector('.ph');
      var goed = k.parentNode === main && (ph ? k.previousElementSibling === ph : main.firstElementChild === k);
      if (!goed) main.insertBefore(k, ph ? ph.nextSibling : main.firstChild);
      haalOvz();
    } catch (e) {}
  }
  function volg() {
    var pogingen = 0;
    var t = setInterval(function () {
      try {
        pogingen++;
        var main = document.getElementById('main'), side = document.getElementById('side');
        if (!main || !side) { if (pogingen > 60) clearInterval(t); return; }
        clearInterval(t);
        new MutationObserver(kaart).observe(main, { childList: true });
        new MutationObserver(kaart).observe(side, { subtree: true, attributes: true, attributeFilter: ['class'] });
        kaart();
      } catch (e) { clearInterval(t); }
    }, 1000);
  }
  // Alleen eigenaren krijgen het blok. Wachten tot er een login is (hooguit ruim twee minuten proberen).
  var n = 0;
  var timer = setInterval(function () {
    try {
      n++;
      if (n > 45) return clearInterval(timer);
      if (!document.body || !token()) return;
      clearInterval(timer);
      rpc('os_ai_kosten_mij').then(function (k) {
        if (!k || !k.ok) return;
        team = true;
        if (laatsteId === undefined && k.id != null) laatsteId = k.id;
        if (k.rol === 'eigenaar') { eigenaar = true; volg(); }
      });
    } catch (e) { clearInterval(timer); }
  }, 3000);
})();
