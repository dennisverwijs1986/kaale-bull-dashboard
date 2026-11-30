// ══════════════════════════════════════════
//  AVONDPLANNER — gedeelde rekenkern
//  Gebruikt door optimaliseer.html (avondplanner) en index.html (verzet-modal).
//
//  Regel: tussen twee wedstrijden van dezelfde speler minstens 2 lege tijdsloten.
//  Eén slot ertussen = spelen → schrijven → spelen (een uur aan het bord),
//  direct achter elkaar = twee keer spelen zonder pauze.
//  Er wordt alleen binnen een avond geschoven; de slotcapaciteit blijft gelijk.
//
//  Gebruik:  const AP = AvondPlanner.maak(PT_SLOTS);
//  Wedstrijden (ms) zijn objecten met thuis, uit, tijdstip en optioneel:
//    vast:true        → mag niet schuiven (gespeeld, op een bord, ...)
//    vrijeKeuze:true  → schuiven kost niets (bv. de wedstrijd die je net verzet)
//    vroegst:<index>  → slot-index waarvóór de wedstrijd liever niet begint ("Ik ben later")
//
//  optimaliseer(ms, { aanvullen:true }) vult daarna de avond van voren af aan op
//  (zo veel mogelijk volle tijdsloten), zonder dat er een rustconflict bijkomt.
// ══════════════════════════════════════════
(function (global) {
  const GEWICHT = { zelfde: 1000, direct: 10, eenErtussen: 4, verschuiving: 1, teVroeg: 30 };
  // Bij aanvullen (tweede ronde, na het oplossen van de rustconflicten): elk slot later kost 1,
  // een verschuiving 0,5. Rust en "Ik ben later" tellen dan ×1000, zodat die altijd voorgaan.
  const VUL = { perSlot: 1, verschuiving: 0.5, rust: 1000 };

  function maak(SLOTS) {
    const slotIndex = tijd => SLOTS.findIndex(s => s.tijd === tijd);
    const spelersVan = w => [w.thuis, w.uit].filter(n => n && n !== 'Vrije Ronde');

    // Knelpunten bij een slot-toewijzing (slots[i] hoort bij ms[i]).
    function knelpunten(ms, slots) {
      const per = new Map();
      ms.forEach((w, i) => spelersVan(w).forEach(n => { if (!per.has(n)) per.set(n, []); per.get(n).push(i); }));
      const lijst = [];
      for (const [speler, idx] of per) {
        idx.sort((a, b) => slots[a] - slots[b]);
        for (let k = 1; k < idx.length; k++) {
          const a = idx[k - 1], b = idx[k], gap = slots[b] - slots[a] - 1;
          if (gap < 0) lijst.push({ speler, soort: 'zelfde', a, b });
          else if (gap === 0) lijst.push({ speler, soort: 'direct', a, b });
          else if (gap === 1) lijst.push({ speler, soort: 'eenErtussen', a, b });
        }
      }
      return lijst;
    }
    function telKnelpunten(lijst) {
      const t = { zelfde: 0, direct: 0, eenErtussen: 0 }; lijst.forEach(k => t[k.soort]++); return t;
    }
    // Per speler de indexen van zijn wedstrijden (eenmalig per wedstrijdlijst, voor snelle kosten-berekening).
    const indexCache = new WeakMap();
    function indexPerSpeler(ms) {
      let lijst = indexCache.get(ms);
      if (!lijst) {
        const per = new Map();
        ms.forEach((w, i) => spelersVan(w).forEach(n => { if (!per.has(n)) per.set(n, []); per.get(n).push(i); }));
        lijst = [...per.values()].filter(idx => idx.length > 1);
        indexCache.set(ms, lijst);
      }
      return lijst;
    }
    // Zelfde uitkomst als de knelpunten() optellen, maar zonder tussenobjecten (snel genoeg voor de server).
    function kosten(ms, slots, orig, vul = false) {
      let c = 0;
      const s = [];
      for (const idx of indexPerSpeler(ms)) {
        s.length = 0;
        for (const i of idx) {   // invoegen op volgorde (lijstjes van 2-4)
          let k = s.length; s.push(slots[i]);
          while (k > 0 && s[k - 1] > s[k]) { const t = s[k]; s[k] = s[k - 1]; s[k - 1] = t; k--; }
        }
        for (let k = 1; k < s.length; k++) {
          const gap = s[k] - s[k - 1] - 1;
          if (gap < 0) c += GEWICHT.zelfde; else if (gap === 0) c += GEWICHT.direct; else if (gap === 1) c += GEWICHT.eenErtussen;
        }
      }
      if (vul) c *= VUL.rust;
      for (let i = 0; i < slots.length; i++) {
        if (slots[i] !== orig[i] && !ms[i].vrijeKeuze) c += vul ? VUL.verschuiving : GEWICHT.verschuiving;
        if (vul) c += VUL.perSlot * slots[i];
        if (ms[i].vroegst != null && slots[i] < ms[i].vroegst) c += GEWICHT.teVroeg * (ms[i].vroegst - slots[i]) * (vul ? VUL.rust : 1);
        else if (ms[i].vroegst != null && slots[i] !== orig[i]) c += 0.01 * (slots[i] - ms[i].vroegst);   // liefst zo dicht mogelijk bij de aankomsttijd
      }
      return c;
    }
    function capaciteiten(orig, laatste) {
      const cnt = new Array(SLOTS.length).fill(0); orig.forEach(s => cnt[s]++);
      return SLOTS.map((s, i) => i > laatste ? 0 : Math.max(s.cap, cnt[i]));
    }
    // Pseudo-random met seed: dezelfde avond geeft telkens hetzelfde voorstel.
    function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

    // Geeft nieuwe slot-indexen terug. opts.laatste = hoogste slot dat gebruikt mag worden
    // (standaard: het laatste slot dat nu al gebruikt wordt, zodat de avond niet later wordt).
    function optimaliseer(ms, opts = {}) {
      const { iteraties = 30000, pogingen = 6 } = opts;
      const orig = ms.map(w => slotIndex(w.tijdstip));
      const laatste = opts.laatste ?? Math.max(...orig);
      const cap = capaciteiten(orig, laatste);
      const vrij = ms.map((w, i) => w.vast ? -1 : i).filter(i => i >= 0);
      if (!vrij.length) return orig.slice();
      // Ronde 1: rustconflicten oplossen met zo min mogelijk verschuivingen.
      const rust = opruimen(ms, zoek(ms, orig, orig, cap, vrij, laatste, iteraties, pogingen, false), orig, cap);
      if (!opts.aanvullen) return rust;
      // Ronde 2: vanuit dat resultaat de avond van voren af aan opvullen, zonder dat de rust slechter wordt.
      const vol = zoek(ms, rust, orig, cap, vrij, laatste, iteraties, Math.ceil(pogingen / 2), true);
      return opruimen(ms, vulAan(ms, vol, orig, cap), orig, cap, true);
    }

    // Simulated annealing: willekeurig verplaatsen naar een slot met plek of ruilen, beste uitkomst onthouden.
    function zoek(ms, start, orig, cap, vrij, laatste, iteraties, pogingen, vul) {
      let besteS = start.slice(), besteC = kosten(ms, start, orig, vul);
      for (let p = 0; p < pogingen; p++) {
        const r = rng(1234567 + p * 7919 + ms.length + (vul ? 31 : 0));
        let slots = start.slice(), cur = kosten(ms, slots, orig, vul);
        const bezet = new Array(SLOTS.length).fill(0); slots.forEach(s => bezet[s]++);
        for (let it = 0; it < iteraties; it++) {
          const T = 5 * (1 - it / iteraties) + 0.01;
          const i = vrij[Math.floor(r() * vrij.length)];
          const t = Math.floor(r() * (laatste + 1));
          if (t === slots[i]) continue;
          const nieuw = slots.slice();
          let j = -1;
          if (bezet[t] < cap[t] && r() < 0.5) {
            nieuw[i] = t;
          } else {
            const kand = vrij.filter(k => slots[k] === t);
            if (!kand.length) continue;
            j = kand[Math.floor(r() * kand.length)];
            nieuw[i] = t; nieuw[j] = slots[i];
          }
          const c = kosten(ms, nieuw, orig, vul);
          if (c <= cur || r() < Math.exp((cur - c) / T)) {
            if (j < 0) { bezet[slots[i]]--; bezet[t]++; }
            slots = nieuw; cur = c;
            if (c < besteC) { besteC = c; besteS = nieuw.slice(); }
          }
        }
      }
      return besteS;
    }

    // Avond van voren af aan opvullen: steeds de beste verplaatsing naar een eerder slot met plek
    // zolang de kosten dalen. Rust weegt veel zwaarder dan vullen, dus er komt geen rustconflict bij.
    function vulAan(ms, slots, orig, cap) {
      slots = slots.slice();
      let cur = kosten(ms, slots, orig, true);
      for (let ronde = 0; ronde < 500; ronde++) {
        const bezet = new Array(SLOTS.length).fill(0); slots.forEach(s => bezet[s]++);
        let beste = null, besteC = cur;
        for (let i = 0; i < slots.length; i++) {
          if (ms[i].vast) continue;
          for (let t = 0; t < slots[i]; t++) {
            if (bezet[t] < cap[t]) {
              const n = slots.slice(); n[i] = t;
              const c = kosten(ms, n, orig, true);
              if (c < besteC) { besteC = c; beste = n; }
            }
          }
        }
        if (!beste) break;
        slots = beste; cur = besteC;
      }
      return slots;
    }

    // Zet verschuivingen terug (los, of als ruil-paar) zolang de uitkomst niet slechter wordt.
    function opruimen(ms, slots, orig, cap, vul = false) {
      slots = slots.slice();
      let cur = kosten(ms, slots, orig, vul), beter = true;
      while (beter) {
        beter = false;
        const bezet = new Array(SLOTS.length).fill(0); slots.forEach(s => bezet[s]++);
        for (let i = 0; i < slots.length; i++) {
          if (slots[i] === orig[i]) continue;
          if (bezet[orig[i]] < cap[orig[i]]) {
            const n = slots.slice(); n[i] = orig[i];
            const c = kosten(ms, n, orig, vul);
            if (c < cur) { slots = n; cur = c; beter = true; break; }
          }
          for (let j = 0; j < slots.length; j++) {
            if (j === i || slots[j] !== orig[i] || ms[j].vast) continue;
            const n = slots.slice(); n[i] = orig[i]; n[j] = slots[i];
            const c = kosten(ms, n, orig, vul);
            if (c < cur) { slots = n; cur = c; beter = true; break; }
          }
          if (beter) break;
        }
      }
      return slots;
    }

    const slotsMetSelectie = (orig, voorstel, gekozen) => orig.map((s, i) => gekozen.has(i) ? voorstel[i] : s);
    function overvol(slots, cap) {
      const cnt = new Array(SLOTS.length).fill(0); slots.forEach(s => cnt[s]++);
      return cnt.map((n, i) => ({ i, n, cap: cap[i] })).filter(x => x.n > x.cap);
    }

    // Rustniveau voor één speler(paar) op een tijd, op basis van minuten (werkt ook met afwijkende tijden).
    //  'zelfde' (<20 min) · 'krap' (direct of één slot ertussen, <60 min) · 'ok'
    function rustNiveau(nieuwMin, andereMinuten) {
      let niveau = 'ok';
      for (const m of andereMinuten) {
        const d = Math.abs(m - nieuwMin);
        if (d < 20) return 'zelfde';
        if (d < 60) niveau = 'krap';
      }
      return niveau;
    }

    // Wedstrijden die beginnen vóór de doorgegeven aankomsttijd (index-lijst)
    const teVroeg = (ms, slots) => ms.map((w, i) => (w.vroegst != null && slots[i] < w.vroegst) ? i : -1).filter(i => i >= 0);
    // Eerste slot-index op of na een kloktijd ("20:30")
    const slotVanaf = tijd => { const m = /^(\d{1,2}):(\d{2})/.exec(tijd || ''); if (!m) return null; const min = +m[1] * 60 + +m[2];
      const i = SLOTS.findIndex(s => { const t = /^(\d{1,2}):(\d{2})/.exec(s.tijd); return +t[1] * 60 + +t[2] >= min; }); return i < 0 ? SLOTS.length - 1 : i; };

    return { teVroeg, slotVanaf, GEWICHT, slotIndex, spelersVan, knelpunten, telKnelpunten, kosten, capaciteiten, optimaliseer, slotsMetSelectie, overvol, rustNiveau };
  }

  global.AvondPlanner = { maak };
})(typeof window !== 'undefined' ? window : globalThis);
