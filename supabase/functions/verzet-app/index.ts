import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer/mod.ts";
import { esc, KLEUR, datumKort, datumLang, tekstRij, detailKaart, knop, mailHtml, GROET_TEKST } from "./mail-layout.ts";
import webpush from "npm:web-push@3.6.7";
import "./planner-kern.js";   // zet globalThis.AvondPlanner (zelfde rekenkern als de avondplanner)

// ══════════════════════════════════════════════════════════════════════
//  Verzetten via de spelers-app (Dashboard 2.0)
//  Spelers verzetten naar een AVOND (geen tijd), de tegenstander bevestigt.
//  Alle toegang loopt via deze functie; de tabellen zijn dicht voor anon.
//
//  Speler-acties (met persoonlijke code van 6 tekens, = begin van speler_tokens.token):
//    status        { naam }                         -> staat verzetten via de app aan voor deze speler?
//    mijn          { code, naam }                   -> aanvragen voor mij + mijn lopende voorstellen
//    avonden       { code, naam, wedstrijd_id }     -> avonden om naartoe te verzetten (met drukte)
//    voorstel      { code, naam, wedstrijd_id, datum, reden? }
//    intrekken     { code, naam, voorstel_id }
//    afmelden      { code, naam, datum, wedstrijd_ids[] }  -> wedstrijden van die avond op NNB
//    later         { code, naam, datum?, tijd }     -> "Ik ben later", vanaf de vrijdag vóór de speelavond
//    later_intrekken { code, naam, datum }
//  Tegenstander (met de geheime link uit mail/push, geen code nodig):
//    bekijk        { antwoord }
//    avonden       { antwoord }                     -> avonden voor een tegenvoorstel
//    antwoord      { antwoord, besluit:'akkoord'|'afwijzen', reden_keuze?, reden? }
//    tegenvoorstel { antwoord, datum, reden? }
//  Wedstrijdleiding:
//    wl_overzicht  { wachtwoord }                   -> beheerwachtwoord van spelerbeheer
//    wl_besluit    { wachtwoord, id, besluit }      -> akkoord/afwijzen namens de tegenstander
//  Systeem (x-cron-secret of service role):
//    opvolging                                      -> elk uur: herinneren / laten vervallen
//    auto_later    { datum?, proef? }               -> handmatig de "later"-indeling draaien (standaard alleen tonen)
//    avondplanner  { fase:'vooraf'|'speeldag'|'deadline', datum?, proef? }
//                  -> automatische avondplanner (cron 20:00 de avond ervoor, 10:11 en 12:00 op de speeldag)
//  Wedstrijdleiding (meldingen in de WL-app, los van de spelers-app):
//    wl_push_sleutel {}                             -> publieke VAPID-sleutel
//    wl_push_aan   { wachtwoord, abonnement, toestel?, door? }
//    wl_push_uit   { endpoint }
//    wl_push_status { endpoint }                    -> staat dit toestel aan?
//    wl_push_test  { wachtwoord, endpoint }
//  Wedstrijdleiding (avondplanner):
//    wl_planner    { wachtwoord, id, besluit:'goedkeuren'|'zo_laten'|'handmatig' }
//
//  Schakelaar instellingen.verzetten_app: 'uit', komma-lijst met namen, of 'iedereen'.
//  PROEF: zolang niet 'iedereen' en de tegenstander geen tester is, gaan de berichten voor de
//  tegenstander naar de aanvrager zelf (met vermelding) en wordt er niets echt verzet.
// ══════════════════════════════════════════════════════════════════════

const APP = "https://dennisverwijs1986.github.io/kaale-bull-dashboard/schema/";
const DEADLINE_MIN = 10 * 60 + 10;         // speelavond zelf: verzoeken tot 10:10 (spelers horen 10:00)
const AFMELD_DEADLINE_MIN = 19 * 60;       // speeldag zelf: afmelden voor vanavond kan tot 19:00
const VERVAL_ZELFDE_DAG_MIN = 16 * 60;     // voorstel voor dezelfde avond: bevestigen vóór 16:00
const MIN_RUST = 20;
const HERINNER_NA_DAGEN = 3;
const VERVAL_NA_DAGEN = 7;
const MAX_RONDES = 3;
const LATER_DAGEN_VOORUIT = 6;               // "Ik ben later" vanaf de vrijdag vóór de speelavond (do)                       // na 3 rondes heen-en-weer: "App elkaar even"
const BYE = /vrije ronde/i;
const STANDAARD_SLOTS: Record<string, number> = { "19:30": 4, "19:50": 4, "20:10": 4, "20:30": 4, "20:50": 4, "21:10": 4, "21:30": 4, "21:50": 3, "22:10": 3, "22:30": 3, "22:50": 3 };

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GMAIL_USER = Deno.env.get("GMAIL_USER")!;
const GMAIL_APP_PASSWORD = Deno.env.get("GMAIL_APP_PASSWORD")!;
const sb = createClient(SB_URL, SERVICE, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
class Fout extends Error { constructor(msg: string, public status = 400) { super(msg); } }

// ── Tijd (altijd Nederlandse tijd) ──
function nlNu() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { datum: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute };
}
function plusDagen(datum: string, n: number) {
  const [y, m, d] = datum.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
/** Tijdstip als ISO (UTC) voor een Nederlandse datum + kloktijd. */
function nlMoment(datum: string, minuten: number): string {
  const [y, m, d] = datum.split("-").map(Number);
  const gok = Date.UTC(y, m - 1, d, Math.floor(minuten / 60), minuten % 60);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(gok)).map((x) => [x.type, x.value]));
  const verschil = ((+p.hour % 24) * 60 + +p.minute) - (Math.floor(minuten / 60) * 60 + minuten % 60); // offset in minuten
  return new Date(gok - verschil * 60000).toISOString();
}
const naarMin = (t: string | null) => { const d = /^(\d{1,2}):(\d{2})/.exec(t || ""); return d ? +d[1] * 60 + +d[2] : null; };
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const isDatum = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const voornaam = (n: string) => String(n || "").split(" ")[0];

// ── Instellingen ──
async function config() {
  const { data } = await sb.from("instellingen").select("sleutel, waarde")
    .in("sleutel", ["verzetten_app", "wl_push_spelers", "slot_cap_standaard", "planning_kantel_dag", "wedstrijdleiding_email", "beker_deadlines"]);
  const I: Record<string, string> = Object.fromEntries((data || []).map((r: any) => [r.sleutel, r.waarde]));
  const lijst = (s: string | undefined) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
  let slots = STANDAARD_SLOTS;
  try { const p = JSON.parse(I.slot_cap_standaard || ""); if (p && typeof p === "object" && Object.keys(p).length) slots = p; } catch { /* standaard */ }
  const SLOTS = Object.entries(slots).map(([tijd, cap]) => ({ tijd, cap: Number(cap) || 0 })).sort((a, b) => a.tijd.localeCompare(b.tijd));
  const app = String(I.verzetten_app || "uit").trim();
  const kantel = parseInt(I.planning_kantel_dag || "", 10);
  let bekerDeadlines: Record<string, string> = {};
  try { const p = JSON.parse(I.beker_deadlines || "{}"); if (p && typeof p === "object") bekerDeadlines = p; } catch { /* geen */ }
  return {
    bekerDeadlines,
    iedereen: app.toLowerCase() === "iedereen",
    testers: app.toLowerCase() === "uit" ? [] : lijst(app),
    wlSpelers: lijst(I.wl_push_spelers),
    wlMail: I.wedstrijdleiding_email || null,
    SLOTS, MAX: SLOTS.reduce((t, s) => t + s.cap, 0),
    kantel: kantel >= 1 && kantel <= 28 ? kantel : 24,
  };
}
type Cfg = Awaited<ReturnType<typeof config>>;
const actiefVoor = (naam: string, cfg: Cfg) => cfg.iedereen || cfg.testers.includes(naam);
const proefVoor = (tegNaam: string, cfg: Cfg) => !cfg.iedereen && !cfg.testers.includes(tegNaam);

// Planningshorizon: voor de kanteldag t/m eind volgende maand, vanaf de kanteldag t/m eind van de maand daarna.
function horizon(vandaag: string, kantel: number) {
  const [y, m, d] = vandaag.split("-").map(Number);
  return new Date(Date.UTC(y, m + (d >= kantel ? 2 : 1), 0)).toISOString().slice(0, 10);
}

// ── Spelers ──
async function spelerVanCode(code: unknown, naam?: unknown) {
  const c = String(code || "").toLowerCase().replace(/[^0-9a-f]/g, "");
  if (c.length !== 6) throw new Fout("Vul je persoonlijke code van 6 tekens in.", 401);
  const { data } = await sb.from("speler_tokens").select("speler_id, token");
  const hits = (data || []).filter((r: any) => String(r.token).replace(/-/g, "").startsWith(c));
  if (hits.length !== 1) throw new Fout("Deze code klopt niet. Controleer de code uit je mail.", 401);
  const { data: sp } = await sb.from("spelers").select("id, naam").eq("id", hits[0].speler_id).maybeSingle();
  if (!sp) throw new Fout("Deze code klopt niet.", 401);
  if (naam && String(naam) !== sp.naam) throw new Fout(`Deze code hoort bij ${sp.naam}. Kies bij Instellingen je eigen naam, of gebruik de code uit je eigen mail.`, 403);
  return sp as { id: string; naam: string };
}
async function spelerOpNaam(naam: string) {
  const { data } = await sb.from("spelers").select("id, naam").eq("naam", naam).maybeSingle();
  return data as { id: string; naam: string } | null;
}
async function naamVan(id: string | null) {
  if (!id) return null;
  const { data } = await sb.from("spelers").select("naam").eq("id", id).maybeSingle();
  return data?.naam ?? null;
}
async function emailVan(spelerId: string | null) {
  if (!spelerId) return [];
  const { data } = await sb.from("spelers_contact").select("email").eq("speler_id", spelerId);
  return (data || []).map((r: any) => String(r.email || "").trim()).filter(Boolean);
}

// ── Wedstrijden ──
async function wedstrijd(id: string) {
  const { data } = await sb.from("wedstrijden").select("*").eq("id", id).maybeSingle();
  if (!data) throw new Fout("Wedstrijd niet gevonden.", 404);
  return data as any;
}
const isBye = (w: any) => BYE.test(w.thuis || "") || BYE.test(w.uit || "") || !w.thuis || !w.uit;
const gespeeld = (w: any) => !!w.uitslag || /gespeeld/i.test(w.status || "") || w.legs_thuis != null;
const tegenstanderVan = (w: any, naam: string) => (w.thuis === naam ? w.uit : w.thuis);
const isBeker = (w: any) => /^beker/i.test(String(w.divisie || ""));

/** Mag deze wedstrijd (nog) verzet/afgemeld worden door deze speler? Geeft een reden terug als het niet mag. */
function bezwaar(w: any, naam: string, nu = nlNu(), afmelden = false) {
  if (w.thuis !== naam && w.uit !== naam) return "Dit is niet jouw wedstrijd.";
  if (isBye(w)) return "Een vrije ronde kan niet verzet worden.";
  if (gespeeld(w)) return "Deze wedstrijd is al gespeeld.";
  if (w.bord) return "Deze wedstrijd is al bezig.";
  if (!w.datum_nnb && w.datum) {
    const d = String(w.datum);
    if (d < nu.datum) return "Deze wedstrijd ligt al in het verleden. Neem contact op met de wedstrijdleiding.";
    if (d === nu.datum && afmelden && nu.min >= AFMELD_DEADLINE_MIN) return "Afmelden voor vanavond kon tot 19:00. Neem contact op met de wedstrijdleiding.";
    if (d === nu.datum && !afmelden && nu.min >= DEADLINE_MIN) return "Verzetten van vanavond kon tot 10:00. Kun je niet? Meld je af voor vanavond (kan tot 19:00).";
  }
  return null;
}

async function avondRijen(datum: string) {
  const { data } = await sb.from("wedstrijden").select("id, datum, tijdstip, thuis, uit, datum_nnb, status").eq("datum", datum).eq("datum_nnb", false);
  return (data || []).filter((x: any) => !isBye(x));
}
const telSpeler = (rijen: any[], naam: string, behalve: string) => rijen.filter((x) => x.id !== behalve && (x.thuis === naam || x.uit === naam)).length;

/** Uiterste speelavond voor een bekerwedstrijd (instellingen.beker_deadlines per fase), of null. */
async function bekerDeadline(w: any, cfg: Cfg): Promise<string | null> {
  if (!isBeker(w) || !Object.keys(cfg.bekerDeadlines).length) return null;
  const { data } = await sb.from("beker_toernooi").select("staat");
  for (const r of (data || []) as any[]) {
    const fases = r?.staat?.fases || {};
    for (const [fase, f] of Object.entries(fases) as [string, any][]) {
      if ((f?.matches || []).some((m: any) => m?._wedstrijdId === w.id)) {
        const d = cfg.bekerDeadlines[fase];
        return isDatum(d) ? d : null;
      }
    }
  }
  return null;
}

/** Speelavonden om naartoe te verzetten, met drukte vanuit het perspectief van `ik`. */
async function avondenVoor(w: any, ik: string, cfg: Cfg, nu = nlNu()) {
  const hor = horizon(nu.datum, cfg.kantel);
  const bd = await bekerDeadline(w, cfg);
  const tot = bd && bd < hor ? bd : hor;   // bekerwedstrijd: uiterlijk op de rondedeadline
  const vanaf = plusDagen(nu.datum, 1);   // nooit naar vanavond: op de speeldag zelf alleen "Ik ben later" / afmelden
  const { data } = await sb.from("wedstrijden").select("id, datum, tijdstip, thuis, uit, datum_nnb, status")
    .gte("datum", vanaf).lte("datum", tot).eq("datum_nnb", false);
  const rijen = (data || []).filter((x: any) => !isBye(x));
  const teg = tegenstanderVan(w, ik);
  const perDatum = new Map<string, any[]>();
  rijen.forEach((x: any) => { const d = String(x.datum); if (!perDatum.has(d)) perDatum.set(d, []); perDatum.get(d)!.push(x); });
  return [...perDatum.keys()].sort().map((d) => {
    const r = perDatum.get(d)!;
    const totaal = r.filter((x) => x.id !== w.id).length;
    return {
      datum: d, totaal, max: cfg.MAX, vol: totaal >= cfg.MAX, bijna: totaal >= cfg.MAX - 3,
      ik: telSpeler(r, ik, w.id), teg: telSpeler(r, teg, w.id),
      huidig: !w.datum_nnb && String(w.datum) === d, vandaag: d === nu.datum,
    };
  });
}

/** Kies een tijdslot op de nieuwe avond: plek in het slot en zoveel mogelijk rust voor beide spelers. */
function kiesSlot(w: any, rijen: any[], cfg: Cfg) {
  const anderen = rijen.filter((x) => x.id !== w.id);
  const opties = cfg.SLOTS.map((s) => {
    const m = naarMin(s.tijd)!;
    const bezet = anderen.filter((x) => x.tijdstip === s.tijd).length;
    const gaps = anderen.filter((x) => [x.thuis, x.uit].some((n) => n === w.thuis || n === w.uit))
      .map((x) => naarMin(x.tijdstip)).filter((x) => x !== null).map((x) => Math.abs((x as number) - m));
    const gap = gaps.length ? Math.min(...gaps) : 999;
    return { tijd: s.tijd, plek: bezet < s.cap, gap };
  });
  return (opties.find((o) => o.plek && o.gap > MIN_RUST) || opties.find((o) => o.plek && o.gap >= MIN_RUST) ||
    opties.find((o) => o.plek) || opties[opties.length - 1]).tijd;
}

// ── Berichten ──
/** Wie krijgt het bericht echt? In een test (proef) altijd de tester zelf. */
async function ontvanger(v: any, id: string | null, naam: string) {
  if (v.proef && v.proef_eigenaar) {
    if (v.proef_eigenaar === id) return { id, naam, test: false };
    const n = (await naamVan(v.proef_eigenaar)) || naam;
    return { id: v.proef_eigenaar as string, naam: n, test: true };
  }
  return { id, naam, test: false };
}
let smtp: SMTPClient | null = null;
async function mail(opts: { naar: string[]; onderwerp: string; kopKlein: string; kopGroot: string; accent?: string; rijen: string; tekst: string; proefVoor?: string | null }) {
  if (!opts.naar.length) return;
  if (!smtp) smtp = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: GMAIL_USER, password: GMAIL_APP_PASSWORD } } });
  const banner = opts.proefVoor !== undefined && opts.proefVoor !== null
    ? tekstRij(`<div style="background:#fef3c7;border:1px solid #f59e0b;border-radius:6px;padding:10px 12px;font-size:14px;color:#78350f;"><strong>Test.</strong> Deze mail zou in het echt naar <strong>${esc(opts.proefVoor)}</strong> gaan. Er wordt niets echt verzet.</div>`, "16px 24px 0 24px")
    : "";
  const html = mailHtml({ kopKlein: opts.kopKlein, kopGroot: opts.kopGroot, accent: opts.accent, rijen: banner + opts.rijen }).replace(/[ \t]+\n/g, "\n");
  const voor = opts.proefVoor ? `[TEST - bedoeld voor ${opts.proefVoor}]\n\n` : "";
  for (const naar of opts.naar) {
    try {
      await smtp.send({ from: `Wedstrijdleiding De Kaale Bull <${GMAIL_USER}>`, to: naar, subject: (opts.proefVoor ? "[TEST] " : "") + opts.onderwerp, content: voor + opts.tekst + GROET_TEKST, html });
    } catch (e) { console.error("mail mislukt", naar, e); }
  }
}
async function sluitMail() { try { await smtp?.close(); } catch { /* */ } smtp = null; }

async function push(spelers: string[], titel: string, tekst: string, url: string, soort: string) {
  if (!spelers.length) return;
  try {
    await fetch(`${SB_URL}/functions/v1/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
      body: JSON.stringify({ actie: "stuur", spelers, titel, tekst, url, soort }),
    });
  } catch (e) { console.error("push mislukt", e); }
}
// ── Pushmeldingen in de WL-app (eigen abonnementen in wl_push_abonnementen, zelfde VAPID-sleutels als de spelers-app) ──
let vapidPubliek: string | null = null;
async function vapid() {
  if (vapidPubliek) return vapidPubliek;
  const { data } = await sb.from("push_config").select("sleutel, waarde").in("sleutel", ["vapid_public", "vapid_private"]);
  const m: Record<string, string> = Object.fromEntries((data || []).map((r: any) => [r.sleutel, r.waarde]));
  if (!m.vapid_public || !m.vapid_private) throw new Error("VAPID-sleutels ontbreken");
  webpush.setVapidDetails("mailto:dennisverwijs1986@gmail.com", m.vapid_public, m.vapid_private);
  vapidPubliek = m.vapid_public;
  return vapidPubliek;
}
async function wlWebPush(titel: string, tekst: string, url: string, alleenEndpoint?: string) {
  try {
    await vapid();
    let q = sb.from("wl_push_abonnementen").select("*");
    if (alleenEndpoint) q = q.eq("endpoint", alleenEndpoint);
    const { data: abos } = await q;
    let gelukt = 0;
    const payload = JSON.stringify({ titel, tekst, url, soort: "wl_melding" });
    for (const a of (abos || []) as any[]) {
      try {
        await webpush.sendNotification({ endpoint: a.endpoint, keys: { p256dh: a.p256dh, auth: a.auth } }, payload, { TTL: 60 * 60 * 12 });
        gelukt++;
        await sb.from("wl_push_abonnementen").update({ laatst_gelukt: new Date().toISOString(), fouten: 0 }).eq("id", a.id);
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from("wl_push_abonnementen").delete().eq("id", a.id);
        else await sb.from("wl_push_abonnementen").update({ fouten: (a.fouten || 0) + 1 }).eq("id", a.id);
      }
    }
    return { toestellen: (abos || []).length, gelukt };
  } catch (e) { console.error("WL-push mislukt", e); return { toestellen: 0, gelukt: 0 }; }
}
async function wlWachtwoord(b: any) {
  const { data: ok } = await sb.rpc("controleer_beheer_wachtwoord", { invoer: String(b.wachtwoord || "") });
  if (ok !== true) { await new Promise((r) => setTimeout(r, 800)); throw new Fout("Onjuist wachtwoord", 401); }
}
const geldigEndpoint = (e: unknown) => typeof e === "string" && /^https:\/\//.test(e) && e.length < 1000;
async function actieWlPush(b: any) {
  if (b.actie === "wl_push_sleutel") return { sleutel: await vapid() };
  if (b.actie === "wl_push_status") {
    if (!geldigEndpoint(b.endpoint)) return { aan: false };
    const { data } = await sb.from("wl_push_abonnementen").select("id").eq("endpoint", b.endpoint).maybeSingle();
    return { aan: !!data };
  }
  if (b.actie === "wl_push_uit") {
    if (geldigEndpoint(b.endpoint)) await sb.from("wl_push_abonnementen").delete().eq("endpoint", b.endpoint);
    return { ok: true };
  }
  await wlWachtwoord(b);
  if (b.actie === "wl_push_aan") {
    const a = b.abonnement || {};
    if (!geldigEndpoint(a.endpoint) || !a.keys?.p256dh || !a.keys?.auth) throw new Fout("Ongeldig abonnement");
    const { error } = await sb.from("wl_push_abonnementen").upsert({
      endpoint: a.endpoint, p256dh: a.keys.p256dh, auth: a.keys.auth, fouten: 0,
      toestel: String(b.toestel || "").slice(0, 120), door: String(b.door || "").slice(0, 60) || null,
    }, { onConflict: "endpoint" });
    if (error) throw new Error(error.message);
    return { ok: true };
  }
  if (b.actie === "wl_push_test") {
    if (!geldigEndpoint(b.endpoint)) throw new Fout("Geen toestel");
    return { ok: true, ...(await wlWebPush("🎯 Wedstrijdleiding", "WL-meldingen werken op dit toestel.", "./wl.html?view=aanvragen", b.endpoint)) };
  }
  throw new Fout("Onbekende actie");
}

/** Melding aan de wedstrijdleiding: push in de WL-app + mail naar het WL-adres. */
async function wlPush(cfg: Cfg, tekst: string, titel = "🎯 Wedstrijdleiding", opts: { view?: string; regels?: string[]; mailTekst?: string } = {}) {
  const view = opts.view || "aanvragen";
  await wlWebPush(titel, tekst, `./wl.html?view=${view}`);
  const mt = opts.mailTekst || tekst;
  const lijst = opts.regels?.length ? tekstRij(`<ul style="margin:0;padding-left:18px;">${opts.regels.map((r) => `<li style="margin:2px 0;">${esc(r)}</li>`).join("")}</ul>`, "10px 24px 0 24px") : "";
  if (cfg.wlMail) await mail({ naar: [cfg.wlMail], onderwerp: `${titel.replace(/^\S+\s/, "")}: ${tekst.slice(0, 60)}`, kopKlein: "Wedstrijdleiding", kopGroot: titel.replace(/^\S+\s/, ""),
    rijen: tekstRij(`<p style="margin:0;">${esc(mt)}</p>`) + lijst + knop("Open de WL-app", `https://dennisverwijs1986.github.io/kaale-bull-dashboard/wl.html?view=${view}`),
    tekst: mt + (opts.regels?.length ? "\n\n" + opts.regels.map((r) => "- " + r).join("\n") : "") });
}
const aanvraagUrl = (token: string) => `${APP}?aanvraag=${token}`;
/** Link naar de app die meteen het schema van deze speler opent (ook in de browser, zonder naam kiezen). */
const appUrl = (naam: string) => `${APP}?speler=${encodeURIComponent(naam)}`;

/** Bericht aan de tegenstander over een (tegen)voorstel. In proef: naar de aanvrager zelf. */
async function meldVoorstel(v: any, w: any, vanNaam: string, naarId: string | null, naarNaam: string) {
  const o = await ontvanger(v, naarId, naarNaam);
  const naarMails = await emailVan(o.id);
  const oud = v.oude_datum ? datumKort(v.oude_datum) : null;
  const nieuw = datumKort(v.nieuwe_datum);
  const tegen = v.ronde > 1;
  const titel = tegen ? "🔁 Tegenvoorstel" : v.soort === "inplannen" ? "🗓 Verzoek om in te plannen" : "📅 Verzoek om te verzetten";
  const zin = v.soort === "inplannen"
    ? `${vanNaam} wil jullie wedstrijd inplannen op ${nieuw}.`
    : `${vanNaam} ${tegen ? "stelt voor" : "wil"} jullie wedstrijd${oud ? ` van ${oud}` : ""} ${tegen ? "te spelen op" : "verzetten naar"} ${nieuw}.`;
  if (o.id) await push([o.naam], (o.test ? "[TEST] " : "") + titel, zin + " Tik om te reageren.", `./?aanvraag=${v.antwoord_token}`, "verzet_aanvraag");
  const kaart = detailKaart([
    ["Wedstrijd", `${esc(w.thuis)} – ${esc(w.uit)}`],
    ["Nu", oud ? `<span style="color:${KLEUR.grijs};">${esc(datumLang(v.oude_datum))}</span>` : "nog niet gepland"],
    [tegen ? "Tegenvoorstel" : "Voorstel", `<strong style="font-size:18px;">${esc(datumLang(v.nieuwe_datum))}</strong>`],
    ...(v.reden ? [["Toelichting", esc(v.reden)] as [string, string]] : []),
  ]);
  const zelfdeDag = v.vervalt_at ? "Reageer graag vóór 16:00 vandaag, anders vervalt het verzoek." : `Reageer graag binnen ${HERINNER_NA_DAGEN} dagen. Zonder reactie vervalt het verzoek na ${VERVAL_NA_DAGEN} dagen.`;
  await mail({
    naar: naarMails, proefVoor: o.test ? naarNaam : null,
    onderwerp: `${tegen ? "Tegenvoorstel" : "Verzoek"}: ${w.thuis} vs ${w.uit}`,
    kopKlein: "Verzetten", kopGroot: tegen ? "Tegenvoorstel voor jullie wedstrijd" : v.soort === "inplannen" ? "Verzoek om jullie wedstrijd in te plannen" : "Verzoek om je wedstrijd te verzetten",
    rijen: tekstRij(`<p style="margin:0 0 12px 0;">Beste ${esc(voornaam(naarNaam))},</p><p style="margin:0;">${esc(zin)}</p>`) + kaart +
      knop("Bekijken en reageren", aanvraagUrl(v.antwoord_token)) +
      tekstRij(`<span style="font-size:14px;color:${KLEUR.grijs};">${esc(zelfdeDag)} De wedstrijdleiding kijkt mee.</span>`, "10px 24px 0 24px"),
    tekst: `Beste ${voornaam(naarNaam)},\n\n${zin}${v.reden ? `\nToelichting: ${v.reden}` : ""}\n\nBekijken en reageren: ${aanvraagUrl(v.antwoord_token)}\n\n${zelfdeDag}`,
  });
}

// ── Voorstel aanmaken (ook gebruikt voor tegenvoorstel) ──
async function maakVoorstel(w: any, ini: { id: string; naam: string }, datum: string, reden: string | null, cfg: Cfg, extra: { vorige?: any } = {}) {
  const nu = nlNu();
  const avonden = await avondenVoor(w, ini.naam, cfg, nu);
  const a = avonden.find((x) => x.datum === datum);
  if (!a) throw new Fout("Kies een speelavond uit de lijst.");
  if (a.huidig) throw new Fout("De wedstrijd staat al op die avond.");
  const { count } = await sb.from("verzet_voorstel").select("id", { count: "exact", head: true }).eq("wedstrijd_id", w.id).eq("status", "voorgesteld");
  if ((count ?? 0) > 0) throw new Fout("Voor deze wedstrijd loopt al een verzoek.");
  const tegNaam = tegenstanderVan(w, ini.naam);
  const teg = await spelerOpNaam(tegNaam);
  const zelfdeDag = datum === nu.datum || (!w.datum_nnb && String(w.datum) === nu.datum);
  const v0 = extra.vorige;
  const rec = {
    wedstrijd_id: w.id, initiator_id: ini.id, tegenstander_id: teg?.id || null,
    oude_datum: w.datum_nnb ? null : w.datum, oude_tijdstip: w.datum_nnb ? null : w.tijdstip,
    nieuwe_datum: datum, nieuwe_tijdstip: null, reden: reden || null,
    proef: v0 ? v0.proef : proefVoor(tegNaam, cfg),
    proef_eigenaar: v0 ? v0.proef_eigenaar : (proefVoor(tegNaam, cfg) ? ini.id : null),
    soort: a.vol ? "wachtlijst" : w.datum_nnb ? "inplannen" : "verzetten",
    vorige_id: v0?.id || null, ronde: v0 ? (v0.ronde || 1) + 1 : 1,
    vervalt_at: zelfdeDag ? nlMoment(nu.datum, VERVAL_ZELFDE_DAG_MIN) : null,
    bron: "app",
  };
  const { data: v, error } = await sb.from("verzet_voorstel").insert(rec).select("*").single();
  if (error) throw new Error(error.message);
  await meldVoorstel(v, w, ini.naam, teg?.id || null, tegNaam);
  await sluitMail();
  return { v, avond: a };
}

async function laadVoorstel(antwoord: unknown) {
  if (!isUuid(antwoord)) throw new Fout("Ongeldige link.", 401);
  const { data: v } = await sb.from("verzet_voorstel").select("*").eq("antwoord_token", antwoord).maybeSingle();
  if (!v) throw new Fout("Dit verzoek bestaat niet (meer).", 404);
  return v as any;
}
/** Is de wedstrijd sinds het voorstel door iemand anders gewijzigd? */
function gewijzigdSinds(v: any, w: any) {
  const oud = v.oude_datum ? String(v.oude_datum) : null;
  const nu = w.datum_nnb ? null : String(w.datum);
  return oud !== nu || gespeeld(w);
}

// ══════════════════════════════════════════
//  ACTIES
// ══════════════════════════════════════════
async function actieStatus(b: any) {
  const cfg = await config();
  const naam = String(b.naam || "");
  return { actief: !!naam && actiefVoor(naam, cfg), deadline: "10:00" };
}

async function voorstelSamenvatting(v: any, ikId: string) {
  const w = await wedstrijd(v.wedstrijd_id).catch(() => null);
  if (!w) return null;
  const van = await naamVan(v.initiator_id);
  return {
    id: v.id, status: v.status, soort: v.soort, ronde: v.ronde, proef: v.proef,
    wedstrijd_id: v.wedstrijd_id, thuis: w.thuis, uit: w.uit, divisie: w.divisie,
    oude_datum: v.oude_datum, nieuwe_datum: v.nieuwe_datum, van, door_mij: v.initiator_id === ikId,
    antwoord: v.initiator_id !== ikId || (v.proef && v.proef_eigenaar === ikId) ? v.antwoord_token : null,
    reden: v.reden, antwoord_reden: v.antwoord_reden, reden_keuze: v.reden_keuze,
    created_at: v.created_at, beantwoord_at: v.beantwoord_at, vervalt_at: v.vervalt_at,
  };
}

async function actieMijn(b: any) {
  const sp = await spelerVanCode(b.code, b.naam);
  const cfg = await config();
  const sinds = new Date(Date.now() - 3 * 86400000).toISOString();
  const [{ data: open }, { data: recent }] = await Promise.all([
    sb.from("verzet_voorstel").select("*").eq("status", "voorgesteld").or(`initiator_id.eq.${sp.id},tegenstander_id.eq.${sp.id}`).order("created_at", { ascending: false }),
    sb.from("verzet_voorstel").select("*").neq("status", "voorgesteld").eq("initiator_id", sp.id).gte("beantwoord_at", sinds).order("beantwoord_at", { ascending: false }).limit(10),
  ]);
  const voorMij: any[] = [], vanMij: any[] = [], uitslag: any[] = [];
  for (const v of open || []) {
    const s = await voorstelSamenvatting(v, sp.id); if (!s) continue;
    // In de test (proef) is de aanvrager ook degene die antwoordt.
    if (v.proef ? v.proef_eigenaar === sp.id : v.tegenstander_id === sp.id) voorMij.push(s);
    if (v.initiator_id === sp.id) vanMij.push(s);
  }
  for (const v of recent || []) {
    if (v.status === "tegenvoorstel") continue;
    const s = await voorstelSamenvatting(v, sp.id); if (s) uitslag.push(s);
  }
  const { data: later } = await sb.from("speler_acties").select("datum, tijd").eq("soort", "later").eq("speler_id", sp.id).gte("datum", nlNu().datum);
  return { speler: sp.naam, actief: actiefVoor(sp.naam, cfg), voor_mij: voorMij, van_mij: vanMij, uitslag, later: later || [] };
}

async function actieAvonden(b: any) {
  const cfg = await config();
  if (b.antwoord) {
    const v = await laadVoorstel(b.antwoord);
    if (v.status !== "voorgesteld") throw new Fout("Op dit verzoek is al gereageerd.");
    const w = await wedstrijd(v.wedstrijd_id);
    const ini = await naamVan(v.initiator_id);
    const ik = tegenstanderVan(w, ini || "");
    const avonden = (await avondenVoor(w, ik, cfg)).map((a) => ({ ...a, voorgesteld: a.datum === String(v.nieuwe_datum) }));
    return { avonden, ik, teg: ini, wedstrijd: { thuis: w.thuis, uit: w.uit, datum: w.datum_nnb ? null : w.datum }, beker_deadline: await bekerDeadline(w, cfg) };
  }
  const sp = await spelerVanCode(b.code, b.naam);
  if (!actiefVoor(sp.naam, cfg)) throw new Fout("Verzetten via de app staat nog niet aan.", 403);
  if (!isUuid(b.wedstrijd_id)) throw new Fout("Geen wedstrijd gekozen.");
  const w = await wedstrijd(b.wedstrijd_id);
  const bz = bezwaar(w, sp.naam); if (bz) throw new Fout(bz);
  return { avonden: await avondenVoor(w, sp.naam, cfg), ik: sp.naam, teg: tegenstanderVan(w, sp.naam), wedstrijd: { thuis: w.thuis, uit: w.uit, datum: w.datum_nnb ? null : w.datum }, beker_deadline: await bekerDeadline(w, cfg) };
}

async function actieVoorstel(b: any) {
  const sp = await spelerVanCode(b.code, b.naam);
  const cfg = await config();
  if (!actiefVoor(sp.naam, cfg)) throw new Fout("Verzetten via de app staat nog niet aan.", 403);
  if (!isUuid(b.wedstrijd_id)) throw new Fout("Geen wedstrijd gekozen.");
  if (!isDatum(b.datum)) throw new Fout("Kies een avond.");
  const w = await wedstrijd(b.wedstrijd_id);
  const bz = bezwaar(w, sp.naam); if (bz) throw new Fout(bz);
  const nu = nlNu();
  if (b.datum <= nu.datum) throw new Fout("Verzetten naar vanavond kan niet. Kies een latere avond.");
  const reden = String(b.reden || "").trim().slice(0, 300) || null;
  const { v, avond } = await maakVoorstel(w, sp, b.datum, reden, cfg);
  return { ok: true, voorstel_id: v.id, soort: v.soort, proef: v.proef, tegenstander: tegenstanderVan(w, sp.naam), avond, vervalt_at: v.vervalt_at };
}

async function actieBekijk(b: any) {
  const v = await laadVoorstel(b.antwoord);
  const cfg = await config();
  const w = await wedstrijd(v.wedstrijd_id);
  const van = await naamVan(v.initiator_id);
  const ik = tegenstanderVan(w, van || "");
  let avond = null;
  if (v.status === "voorgesteld") avond = (await avondenVoor(w, ik, cfg)).find((a) => a.datum === String(v.nieuwe_datum)) || null;
  const vorige = v.vorige_id ? (await sb.from("verzet_voorstel").select("nieuwe_datum, antwoord_reden").eq("id", v.vorige_id).maybeSingle()).data : null;
  return {
    status: v.status, soort: v.soort, proef: v.proef, ronde: v.ronde, mag_tegenvoorstel: (v.ronde || 1) < MAX_RONDES,
    van, ik, thuis: w.thuis, uit: w.uit, divisie: w.divisie, speelronde: w.speelronde || null,
    oude_datum: v.oude_datum, nieuwe_datum: v.nieuwe_datum, reden: v.reden, vervalt_at: v.vervalt_at,
    vorige_datum: vorige?.nieuwe_datum || null, avond, gewijzigd: gewijzigdSinds(v, w),
  };
}

async function sluitAf(v: any, status: string, extra: Record<string, unknown> = {}) {
  const { data, error } = await sb.from("verzet_voorstel").update({ status, beantwoord_at: new Date().toISOString(), ...extra })
    .eq("id", v.id).eq("status", "voorgesteld").select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Fout("Op dit verzoek is al gereageerd.");
}

async function actieAntwoord(b: any) {
  return await verwerkAntwoord(await laadVoorstel(b.antwoord), b, false);
}

/** De WL zegt akkoord/afwijzen namens de tegenstander (bijv. na een mailtje of telefoontje). */
async function actieWlBesluit(b: any) {
  const { data: ok } = await sb.rpc("controleer_beheer_wachtwoord", { invoer: String(b.wachtwoord || "") });
  if (ok !== true) { await new Promise((r) => setTimeout(r, 800)); throw new Fout("Onjuist wachtwoord", 401); }
  if (!isUuid(b.id)) throw new Fout("Ongeldig verzoek.");
  const { data: v } = await sb.from("verzet_voorstel").select("*").eq("id", b.id).maybeSingle();
  if (!v) throw new Fout("Dit verzoek bestaat niet (meer).", 404);
  return await verwerkAntwoord(v, b, true);
}

async function verwerkAntwoord(v: any, b: any, viaWl: boolean) {
  if (v.status !== "voorgesteld") throw new Fout("Op dit verzoek is al gereageerd.");
  const besluit = b.besluit === "akkoord" ? "geaccepteerd" : b.besluit === "afwijzen" ? "afgewezen" : null;
  if (!besluit) throw new Fout("Kies akkoord of afwijzen.");
  const cfg = await config();
  const w = await wedstrijd(v.wedstrijd_id);
  const nu = nlNu();
  const ini = { id: v.initiator_id, naam: (await naamVan(v.initiator_id)) || "" };
  const tegNaam = tegenstanderVan(w, ini.naam);
  if (gewijzigdSinds(v, w)) {
    await sluitAf(v, "vervallen_door_wijziging");
    throw new Fout("De wedstrijd is intussen al gewijzigd. Dit verzoek is daarom vervallen.");
  }
  const reden = String(b.reden || "").trim().slice(0, 300) || null;
  const redenKeuze = String(b.reden_keuze || "").trim().slice(0, 60) || null;
  const oIni = await ontvanger(v, ini.id, ini.naam);
  const iniMails = await emailVan(oIni.id);
  const nieuw = datumKort(v.nieuwe_datum);

  if (besluit === "afgewezen") {
    await sluitAf(v, "afgewezen", { antwoord_reden: viaWl ? `[via WL] ${reden || ""}`.trim() : reden, reden_keuze: redenKeuze });
    const wat = [redenKeuze, reden].filter(Boolean).join(" · ");
    await push([oIni.naam], (v.proef ? "[TEST] " : "") + "❌ Verzoek afgewezen", `${voornaam(tegNaam)} kan niet op ${nieuw}${wat ? `: ${wat}` : "."} Stel een andere avond voor of app ${voornaam(tegNaam)}.`, "./?view=mijn", "verzet_antwoord");
    await mail({
      naar: iniMails, onderwerp: `Niet akkoord: ${w.thuis} vs ${w.uit}`, kopKlein: "Verzetten", kopGroot: "Je verzoek is afgewezen", accent: KLEUR.inhaal,
      rijen: tekstRij(`<p style="margin:0;"><strong>${esc(tegNaam)}</strong> kan helaas niet op ${esc(datumLang(v.nieuwe_datum))}.</p>`) +
        (wat ? detailKaart([["Reden", esc(wat)]], KLEUR.inhaal) : "") +
        tekstRij(`<span style="font-size:14px;color:${KLEUR.grijs};">De wedstrijd blijft staan zoals hij stond. Je kunt in de app een andere avond voorstellen of ${esc(voornaam(tegNaam))} appen.</span>`, "10px 24px 0 24px") +
        knop("Open de app", appUrl(oIni.naam)),
      tekst: `${tegNaam} kan niet op ${datumLang(v.nieuwe_datum)}.${wat ? `\nReden: ${wat}` : ""}\nDe wedstrijd blijft staan zoals hij stond.\n\nOpen de app: ${appUrl(oIni.naam)}`,
    });
    await sluitMail();
    return { ok: true, status: "afgewezen" };
  }

  // ── Akkoord ──
  if (v.vervalt_at && Date.now() > Date.parse(v.vervalt_at)) {
    await sluitAf(v, "verlopen");
    throw new Fout("Dit verzoek voor vandaag is verlopen (bevestigen kon tot 16:00).");
  }
  if (String(v.nieuwe_datum) < nu.datum) { await sluitAf(v, "verlopen"); throw new Fout("Die avond is al voorbij."); }
  const rijen = await avondRijen(String(v.nieuwe_datum));
  const totaal = rijen.filter((x) => x.id !== w.id).length;
  const naarWachtlijst = totaal >= cfg.MAX;
  await sluitAf(v, "geaccepteerd", { antwoord_reden: viaWl ? `[via WL] ${reden || ""}`.trim() : reden });
  const door = viaWl ? `${ini.naam} (app, akkoord ${tegNaam} via WL)` : `${ini.naam} (app, akkoord ${tegNaam})`;

  let tijd: string | null = null;
  if (!v.proef) {
    if (naarWachtlijst) {
      await sb.from("wachtlijst").upsert({ wedstrijd_id: w.id, datum: v.nieuwe_datum, door }, { onConflict: "wedstrijd_id,datum", ignoreDuplicates: true });
      await sb.from("wijziging_log").insert({
        wedstrijd_id: w.id, thuis: w.thuis, uit: w.uit, divisie: w.divisie || null, actie: "verzet",
        oude_datum: w.datum_nnb ? null : w.datum, nieuwe_datum: w.datum_nnb ? null : w.datum, oude_tijdstip: w.tijdstip, nieuwe_tijdstip: w.tijdstip,
        gewijzigd_door: door, notitie: `Op wachtlijst voor ${datumKort(v.nieuwe_datum)} (avond vol, via de app)`, mail_verstuurd: false,
      });
    } else {
      tijd = kiesSlot(w, rijen, cfg);
      const eersteKeerBeker = isBeker(w) && w.datum_nnb && !w.originele_datum && !w.is_inhaal;
      const inhaal = !eersteKeerBeker;
      const orig = inhaal ? (w.originele_datum || w.datum) : null;
      const { error } = await sb.from("wedstrijden").update({
        datum: v.nieuwe_datum, tijdstip: tijd, datum_nnb: false, is_inhaal: inhaal, originele_datum: orig, status: "gepland",
      }).eq("id", w.id);
      if (error) throw new Error(error.message);
      await sb.from("wachtlijst").delete().eq("wedstrijd_id", w.id);
      const { data: log } = await sb.from("wijziging_log").insert({
        wedstrijd_id: w.id, thuis: w.thuis, uit: w.uit, divisie: w.divisie || null, actie: "verzet",
        oude_datum: w.datum_nnb ? null : w.datum, nieuwe_datum: v.nieuwe_datum, oude_tijdstip: w.datum_nnb ? null : w.tijdstip, nieuwe_tijdstip: tijd,
        gewijzigd_door: door, notitie: "Verzet via de app", mail_verstuurd: false,
      }).select("id").single();
      // Gewone verzetmail + push aan beide spelers (zelfde als vanuit het dashboard)
      await fetch(`${SB_URL}/functions/v1/notify-wedstrijd`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE}` },
        body: JSON.stringify({ type: "verzet", wedstrijd_id: w.id, gewijzigd_door: door, wijziging_log_id: log?.id, oude_tijdstip: w.tijdstip, nieuwe_tijdstip: tijd }),
      }).catch((e) => console.error("notify-wedstrijd", e));
    }
  }
  // Aanvrager laten weten dat het akkoord is (de gewone verzetmail volgt apart; in test alleen dit bericht)
  const tekstAkkoord = naarWachtlijst
    ? `${voornaam(tegNaam)} is akkoord. ${nieuw} is vol, jullie staan op de wachtlijst. De wedstrijd blijft tot die tijd staan.`
    : `${voornaam(tegNaam)} is akkoord: jullie spelen op ${nieuw}. Je tijd zie je in de app.`;
  if (!v.proef && !naarWachtlijst && String(v.oude_datum) === nu.datum)
    await wlPush(cfg, `${w.thuis} – ${w.uit} speelt vanavond niet: verzet naar ${nieuw}.`, "📅 Verzet van vanavond");
  await push([oIni.naam], (v.proef ? "[TEST] " : "") + "✅ Akkoord", tekstAkkoord + (v.proef ? " (test: niets verzet)" : ""), "./?view=mijn", "verzet_antwoord");
  if (v.proef || naarWachtlijst) {
    await mail({
      naar: iniMails, onderwerp: `Akkoord: ${w.thuis} vs ${w.uit}`, kopKlein: "Verzetten", kopGroot: naarWachtlijst ? "Akkoord, jullie staan op de wachtlijst" : "Akkoord", accent: KLEUR.groen,
      rijen: tekstRij(`<p style="margin:0;">${esc(tekstAkkoord)}</p>`) + (v.proef ? tekstRij(`<span style="font-size:14px;color:${KLEUR.grijs};">Test: de wedstrijd is niet echt verzet.</span>`, "10px 24px 0 24px") : ""),
      tekst: tekstAkkoord + (v.proef ? "\nTest: de wedstrijd is niet echt verzet." : ""),
    });
  }
  await sluitMail();
  return { ok: true, status: "geaccepteerd", wachtlijst: naarWachtlijst, tijd, proef: v.proef };
}

async function actieTegenvoorstel(b: any) {
  const v = await laadVoorstel(b.antwoord);
  if (v.status !== "voorgesteld") throw new Fout("Op dit verzoek is al gereageerd.");
  if ((v.ronde || 1) >= MAX_RONDES) throw new Fout("Jullie zijn er via de app niet uitgekomen. App elkaar even om samen een avond te kiezen.");
  if (!isDatum(b.datum)) throw new Fout("Kies een avond.");
  const cfg = await config();
  const w = await wedstrijd(v.wedstrijd_id);
  if (gewijzigdSinds(v, w)) { await sluitAf(v, "vervallen_door_wijziging"); throw new Fout("De wedstrijd is intussen al gewijzigd. Dit verzoek is vervallen."); }
  const iniNaam = (await naamVan(v.initiator_id)) || "";
  const ikNaam = tegenstanderVan(w, iniNaam);
  const ik = await spelerOpNaam(ikNaam);
  if (!ik) throw new Fout("Speler niet gevonden.");
  const nu = nlNu();
  if (b.datum <= nu.datum) throw new Fout("Verzetten naar vanavond kan niet. Kies een latere avond.");
  const bz = bezwaar(w, ikNaam); if (bz) throw new Fout(bz);
  await sluitAf(v, "tegenvoorstel");
  const reden = String(b.reden || "").trim().slice(0, 300) || null;
  try {
    const { v: nieuw } = await maakVoorstel(w, ik, b.datum, reden, cfg, { vorige: v });
    return { ok: true, voorstel_id: nieuw.id, ronde: nieuw.ronde, vervalt_at: nieuw.vervalt_at, proef: nieuw.proef };
  } catch (e) {
    // Tegenvoorstel lukte niet: oude voorstel weer openzetten
    await sb.from("verzet_voorstel").update({ status: "voorgesteld", beantwoord_at: null }).eq("id", v.id);
    throw e;
  }
}

async function actieIntrekken(b: any) {
  const sp = await spelerVanCode(b.code, b.naam);
  if (!isUuid(b.voorstel_id)) throw new Fout("Geen verzoek gekozen.");
  const { data: v } = await sb.from("verzet_voorstel").select("*").eq("id", b.voorstel_id).maybeSingle();
  if (!v || v.initiator_id !== sp.id) throw new Fout("Dit verzoek is niet van jou.", 403);
  if (v.status !== "voorgesteld") throw new Fout("Dit verzoek loopt niet meer.");
  await sluitAf(v, "ingetrokken");
  const w = await wedstrijd(v.wedstrijd_id);
  const tegNaam = tegenstanderVan(w, sp.naam);
  if (!v.proef) {
    const zin = `${sp.naam} heeft het verzoek om jullie wedstrijd te verzetten ingetrokken. Alles blijft zoals het was.`;
    await push([tegNaam], "↩️ Verzoek ingetrokken", zin, "./?view=mijn", "verzet_antwoord");
    await mail({ naar: await emailVan(v.tegenstander_id), onderwerp: `Verzoek ingetrokken: ${w.thuis} vs ${w.uit}`, kopKlein: "Verzetten", kopGroot: "Verzoek ingetrokken", accent: KLEUR.grijs,
      rijen: tekstRij(`<p style="margin:0;">${esc(zin)}</p>`), tekst: zin });
    await sluitMail();
  }
  return { ok: true };
}

async function actieAfmelden(b: any) {
  const sp = await spelerVanCode(b.code, b.naam);
  const cfg = await config();
  if (!actiefVoor(sp.naam, cfg)) throw new Fout("Afmelden via de app staat nog niet aan.", 403);
  if (!isDatum(b.datum)) throw new Fout("Kies een avond.");
  const ids: string[] = Array.isArray(b.wedstrijd_ids) ? b.wedstrijd_ids.filter(isUuid) : [];
  if (!ids.length) throw new Fout("Kies minstens één wedstrijd.");
  const nu = nlNu();
  const { data: ws } = await sb.from("wedstrijden").select("*").in("id", ids);
  const lijst = (ws || []).filter((w: any) => String(w.datum) === b.datum && !w.datum_nnb);
  if (lijst.length !== ids.length) throw new Fout("Een of meer wedstrijden staan niet (meer) op deze avond. Ververs de app.");
  for (const w of lijst) { const bz = bezwaar(w, sp.naam, nu, true); if (bz) throw new Fout(bz); }
  const proef = lijst.some((w: any) => proefVoor(tegenstanderVan(w, sp.naam), cfg));
  const door = `${sp.naam} (afgemeld via de app)`;
  for (const w of lijst) {
    const tegNaam = tegenstanderVan(w, sp.naam);
    if (!proef) {
      await sb.from("wedstrijden").update({ datum_nnb: true, is_inhaal: true, originele_datum: w.originele_datum || w.datum }).eq("id", w.id);
      await sb.from("wijziging_log").insert({
        wedstrijd_id: w.id, thuis: w.thuis, uit: w.uit, divisie: w.divisie || null, actie: "verzet",
        oude_datum: w.datum, nieuwe_datum: null, oude_tijdstip: w.tijdstip, nieuwe_tijdstip: w.tijdstip,
        gewijzigd_door: door, notitie: "Afgemeld via de app (NNB)", mail_verstuurd: false,
      });
      // Lopende verzoeken voor deze wedstrijd vervallen
      await sb.from("verzet_voorstel").update({ status: "vervallen_door_wijziging", beantwoord_at: new Date().toISOString() }).eq("wedstrijd_id", w.id).eq("status", "voorgesteld");
    }
    const naar = proef ? sp.naam : tegNaam;
    const zin = `${sp.naam} heeft zich afgemeld voor ${datumKort(w.datum)}. Jullie wedstrijd staat nu op NNB. Spreek samen een nieuwe avond af.`;
    await push([naar], (proef ? "[TEST] " : "") + "🚫 Afmelding", zin, "./?view=mijn", "afmelding");
    const t = proef ? sp : await spelerOpNaam(tegNaam);
    await mail({
      naar: await emailVan(t?.id || null), proefVoor: proef ? tegNaam : null,
      onderwerp: `Afmelding: ${w.thuis} vs ${w.uit} (${datumKort(w.datum)})`, kopKlein: "Afmelding", kopGroot: "Je tegenstander heeft zich afgemeld", accent: KLEUR.inhaal,
      rijen: tekstRij(`<p style="margin:0 0 12px 0;">Beste ${esc(voornaam(tegNaam))},</p><p style="margin:0;"><strong>${esc(sp.naam)}</strong> kan niet op ${esc(datumLang(w.datum))}. Jullie wedstrijd staat nu op <strong>NNB</strong> (nog niet bekend).</p>`) +
        tekstRij(`<span style="font-size:14px;color:${KLEUR.grijs};">Spreek samen een nieuwe avond af. In de app kun je je tegenstander appen of zelf een avond voorstellen.</span>`, "10px 24px 0 24px") +
        knop("Open de app", appUrl(t?.naam || tegNaam)),
      tekst: `${sp.naam} kan niet op ${datumLang(w.datum)}. Jullie wedstrijd staat nu op NNB. Spreek samen een nieuwe avond af.\n\nOpen de app: ${appUrl(t?.naam || tegNaam)}`,
    });
  }
  await sb.from("speler_acties").insert({ soort: "afmelding", speler_id: sp.id, datum: b.datum, wedstrijd_ids: lijst.map((w: any) => w.id) });
  // WL direct een melding bij afmelden voor vandaag of morgen
  if (b.datum === nu.datum || b.datum === plusDagen(nu.datum, 1)) {
    const wanneer = b.datum === nu.datum ? "vanavond" : "morgen";
    await wlPush(cfg, `${proef ? "[TEST] " : ""}${sp.naam} meldt zich af voor ${wanneer}. ${lijst.length} wedstrijd${lijst.length > 1 ? "en" : ""} op NNB.`, "🚫 Afmelding");
  }
  await sluitMail();
  return { ok: true, aantal: lijst.length, proef };
}

async function actieLater(b: any) {
  const sp = await spelerVanCode(b.code, b.naam);
  const cfg = await config();
  if (!actiefVoor(sp.naam, cfg)) throw new Fout("Deze knop staat nog niet aan.", 403);
  const tijd = String(b.tijd || "");
  if (!/^\d{2}:\d{2}$/.test(tijd)) throw new Fout("Kies hoe laat je er bent.");
  const nu = nlNu();
  const datum = isDatum(b.datum) ? String(b.datum) : nu.datum;
  // Vanaf de vrijdag vóór de speelavond (6 dagen vooruit) t/m de speelavond zelf
  if (datum < nu.datum || datum > plusDagen(nu.datum, LATER_DAGEN_VOORUIT)) throw new Fout("Doorgeven kan vanaf de vrijdag vóór je speelavond.");
  const mijnAvond = (await avondRijen(datum)).filter((w: any) => (w.thuis === sp.naam || w.uit === sp.naam) && !gespeeld(w));
  if (!mijnAvond.length) throw new Fout("Je hebt op die avond geen wedstrijden (meer).");
  await sb.from("speler_acties").delete().eq("soort", "later").eq("speler_id", sp.id).eq("datum", datum);
  await sb.from("speler_acties").insert({ soort: "later", speler_id: sp.id, datum, wedstrijd_ids: mijnAvond.map((w: any) => w.id), tijd });
  const dag = datum === nu.datum ? "vanavond" : datumKort(datum);
  const tegen = mijnAvond.map((w: any) => voornaam(tegenstanderVan(w, sp.naam))).join(", ");
  if (datum === nu.datum || datum === plusDagen(nu.datum, 1))
    await wlPush(cfg, `${sp.naam} is er ${dag} rond ${tijd}. Tegen ${tegen}.`, "⏰ Later aanwezig");
  for (const w of mijnAvond) {
    const teg = tegenstanderVan(w, sp.naam);
    if (proefVoor(teg, cfg)) continue;
    const zin = `${sp.naam} is er ${dag} rond ${tijd}. De wedstrijdleiding houdt er rekening mee bij het indelen.`;
    await push([teg], "⏰ Tegenstander later", zin, "./?view=mijn", "later");
    const t = await spelerOpNaam(teg);
    await mail({ naar: await emailVan(t?.id || null), onderwerp: `Je tegenstander is later: ${w.thuis} vs ${w.uit} (${datumKort(datum)})`, kopKlein: "Speelavond", kopGroot: "Je tegenstander is wat later",
      rijen: tekstRij(`<p style="margin:0 0 12px 0;">Beste ${esc(voornaam(teg))},</p><p style="margin:0;">${esc(zin)}</p>`), tekst: `Beste ${voornaam(teg)},\n\n${zin}` });
  }
  await sluitMail();
  return { ok: true, datum, tijd };
}

async function actieLaterIntrekken(b: any) {
  const sp = await spelerVanCode(b.code, b.naam);
  const cfg = await config();
  if (!isDatum(b.datum)) throw new Fout("Geen avond gekozen.");
  const nu = nlNu();
  const { data } = await sb.from("speler_acties").delete().eq("soort", "later").eq("speler_id", sp.id).eq("datum", b.datum).select("id");
  if (data?.length && (b.datum === nu.datum || b.datum === plusDagen(nu.datum, 1)))
    await wlPush(cfg, `${sp.naam} is ${b.datum === nu.datum ? "vanavond" : "morgen"} toch gewoon op tijd.`, "⏰ Toch op tijd");
  await sluitMail();
  return { ok: true };
}

// ── Speeldag 10:05: wedstrijden van spelers die "later" zijn niet vóór hun aankomsttijd ──
// Alleen de nodige verschuivingen (verplaatsen of ruilen binnen de avond), de avond wordt niet later.
async function autoLater(opts: { datum?: string; proef?: boolean } = {}) {
  const nu = nlNu();
  const datum = opts.datum || nu.datum;
  const cfg = await config();
  const { data: later } = await sb.from("speler_acties").select("speler_id, tijd").eq("soort", "later").eq("datum", datum);
  if (!later?.length) return { datum, later: 0, verschoven: [] };
  const namen = new Map<string, string>();
  for (const l of later as any[]) { const n = await naamVan(l.speler_id); if (n) namen.set(n, String(l.tijd).slice(0, 5)); }
  const AP = (globalThis as any).AvondPlanner.maak(cfg.SLOTS);
  const { data: ws } = await sb.from("wedstrijden").select("*").eq("datum", datum).eq("datum_nnb", false);
  const ms = ((ws || []) as any[]).filter((w) => !isBye(w) && AP.slotIndex(w.tijdstip) >= 0).map((w) => {
    const laat = [w.thuis, w.uit].map((n: string) => namen.get(n)).filter(Boolean).sort().pop() || null;
    return { ...w, vast: gespeeld(w) || w.bord != null, laat, vroegst: laat ? AP.slotVanaf(laat) : null };
  });
  if (!ms.length) return { datum, later: namen.size, verschoven: [] };
  const orig = ms.map((w) => AP.slotIndex(w.tijdstip));
  const laatste = Math.max(...orig);
  const cap = AP.capaciteiten(orig, laatste);
  let slots = orig.slice();
  for (const i of AP.teVroeg(ms, slots)) {
    if (ms[i].vast) continue;
    let beste: number[] | null = null, besteC = AP.kosten(ms, slots, orig);
    const bezet = new Array(cfg.SLOTS.length).fill(0); slots.forEach((s: number) => bezet[s]++);
    for (let t = ms[i].vroegst; t <= laatste; t++) {
      const kand: number[][] = [];
      if (bezet[t] < cap[t]) { const n = slots.slice(); n[i] = t; kand.push(n); }
      slots.forEach((s: number, j: number) => {
        if (j === i || s !== t || ms[j].vast) return;
        if (ms[j].vroegst != null && slots[i] < ms[j].vroegst) return;   // de ander mag er niet te vroeg door komen
        const n = slots.slice(); n[i] = t; n[j] = slots[i]; kand.push(n);
      });
      for (const n of kand) { const c = AP.kosten(ms, n, orig); if (c < besteC) { besteC = c; beste = n; } }
    }
    if (beste) slots = beste;
  }
  const verschoven = ms.map((w, i) => ({ w, van: cfg.SLOTS[orig[i]].tijd, naar: cfg.SLOTS[slots[i]].tijd })).filter((x) => x.van !== x.naar);
  if (!opts.proef) {
    for (const x of verschoven) {
      await sb.from("wedstrijden").update({ tijdstip: x.naar }).eq("id", x.w.id);
      await sb.from("wijziging_log").insert({
        wedstrijd_id: x.w.id, thuis: x.w.thuis, uit: x.w.uit, divisie: x.w.divisie || null, actie: "verzet",
        oude_datum: datum, nieuwe_datum: datum, oude_tijdstip: x.van, nieuwe_tijdstip: x.naar,
        gewijzigd_door: "Wedstrijdleiding (avondplanner, later)", notitie: "Ander tijdslot (zelfde avond) – speler later", mail_verstuurd: false,
      });
    }
    const nogTeVroeg = AP.teVroeg(ms, slots).length;
    if (verschoven.length || nogTeVroeg) {
      const regels = verschoven.map((x) => `${x.w.thuis} – ${x.w.uit}: ${x.van} → ${x.naar}`);
      await wlPush(cfg, (verschoven.length ? `Avondplanner heeft voor vanavond ${verschoven.length} wedstrijd${verschoven.length > 1 ? "en" : ""} geschoven vanwege "later". ${regels.join("; ")}.` : "")
        + (nogTeVroeg ? ` Let op: ${nogTeVroeg} wedstrijd${nogTeVroeg > 1 ? "en staan" : " staat"} nog vóór de doorgegeven tijd.` : ""), "⏰ Avondplanner");
      await sluitMail();
    }
  }
  return { datum, later: namen.size, verschoven: verschoven.map((x) => ({ wedstrijd: `${x.w.thuis} – ${x.w.uit}`, van: x.van, naar: x.naar })), nog_te_vroeg: AP.teVroeg(ms, slots).length };
}

// ── Elk uur via cron: herinneren en laten vervallen ──
async function actieOpvolging() {
  const nu = nlNu();
  const { data: open } = await sb.from("verzet_voorstel").select("*").eq("status", "voorgesteld");
  let herinnerd = 0, verlopen = 0;
  for (const v of (open || []) as any[]) {
    const dagen = (Date.now() - Date.parse(v.created_at)) / 86400000;
    const w = await wedstrijd(v.wedstrijd_id).catch(() => null);
    if (!w) continue;
    const ini = (await naamVan(v.initiator_id)) || "";
    const tegNaam = tegenstanderVan(w, ini);
    const verlooptNu = (v.vervalt_at && Date.now() > Date.parse(v.vervalt_at)) || String(v.nieuwe_datum) < nu.datum || dagen >= VERVAL_NA_DAGEN;
    if (gewijzigdSinds(v, w)) {
      await sb.from("verzet_voorstel").update({ status: "vervallen_door_wijziging", beantwoord_at: new Date().toISOString() }).eq("id", v.id).eq("status", "voorgesteld");
      continue;
    }
    if (verlooptNu) {
      await sb.from("verzet_voorstel").update({ status: "verlopen", beantwoord_at: new Date().toISOString() }).eq("id", v.id).eq("status", "voorgesteld");
      const oI = await ontvanger(v, v.initiator_id, ini);
      await push([oI.naam], (v.proef ? "[TEST] " : "") + "⌛ Verzoek vervallen", `${voornaam(tegNaam)} heeft niet gereageerd op je verzoek (${datumKort(v.nieuwe_datum)}). Alles blijft zoals het was. App ${voornaam(tegNaam)} even.`, "./?view=mijn", "verzet_antwoord");
      await mail({
        naar: await emailVan(oI.id), onderwerp: `Verzoek vervallen: ${w.thuis} vs ${w.uit}`, kopKlein: "Verzetten", kopGroot: "Verzoek vervallen", accent: KLEUR.grijs,
        rijen: tekstRij(`<p style="margin:0;">Op je verzoek om <strong>${esc(w.thuis)} – ${esc(w.uit)}</strong> te verplaatsen naar ${esc(datumLang(v.nieuwe_datum))} is geen reactie gekomen. Het verzoek is vervallen; de wedstrijd blijft staan zoals hij stond.</p>`),
        tekst: `Op je verzoek om ${w.thuis} - ${w.uit} te verplaatsen naar ${datumLang(v.nieuwe_datum)} is geen reactie gekomen. Het verzoek is vervallen.`,
      });
      verlopen++;
    } else if (dagen >= HERINNER_NA_DAGEN && !v.herinnerd_at) {
      await sb.from("verzet_voorstel").update({ herinnerd_at: new Date().toISOString() }).eq("id", v.id);
      const oT = await ontvanger(v, v.tegenstander_id, tegNaam);
      const naarId = oT.id;
      await push([oT.naam], (v.proef ? "[TEST] " : "") + "⏳ Er wacht een verzoek op je", `${voornaam(ini)} vroeg of jullie wedstrijd naar ${datumKort(v.nieuwe_datum)} kan. Tik om te reageren.`, `./?aanvraag=${v.antwoord_token}`, "verzet_aanvraag");
      await mail({
        naar: await emailVan(naarId), proefVoor: oT.test ? tegNaam : null,
        onderwerp: `Herinnering: verzoek van ${ini}`, kopKlein: "Herinnering", kopGroot: "Er wacht nog een verzoek op je",
        rijen: tekstRij(`<p style="margin:0;"><strong>${esc(ini)}</strong> vroeg ${Math.floor(dagen)} dagen geleden of jullie wedstrijd naar <strong>${esc(datumLang(v.nieuwe_datum))}</strong> kan. Laat je even weten of dat past?</p>`) +
          knop("Bekijken en reageren", aanvraagUrl(v.antwoord_token)) +
          tekstRij(`<span style="font-size:14px;color:${KLEUR.grijs};">Zonder reactie vervalt het verzoek na ${VERVAL_NA_DAGEN} dagen.</span>`, "10px 24px 0 24px"),
        tekst: `${ini} vroeg of jullie wedstrijd naar ${datumLang(v.nieuwe_datum)} kan.\nBekijken en reageren: ${aanvraagUrl(v.antwoord_token)}`,
      });
      herinnerd++;
    }
  }
  await sluitMail();
  // "Ik ben later" zit sinds 24-11-2026 in de automatische avondplanner (10:11, zie actieAvondplanner).
  return { ok: true, open: (open || []).length, herinnerd, verlopen };
}

// ══════════════════════════════════════════════════════════════════════
//  AUTOMATISCHE AVONDPLANNER (24-11-2026)
//  20:00 de avond ervoor  -> voorstel voor morgen, WL kan alvast goedkeuren
//  10:11 op de speeldag   -> opnieuw rekenen (na de verzet-deadline, incl. "Ik ben later");
//                            is er iets te schuiven, dan wacht de ochtendmail/push op akkoord van de WL
//  12:00 op de speeldag   -> nog geen akkoord: de planner voert het voorstel zelf door
//  Speeldag-mail en -push gaan via verstuur_speeldag(): om 10:15 als er geen open voorstel is,
//  anders direct na het besluit (nooit vóór 10:15, nooit twee keer).
//  Onoplosbare knelpunten worden alleen gemeld, niet geforceerd.
// ══════════════════════════════════════════════════════════════════════
const MAIL_MIN = 10 * 60 + 15;

async function plannerInvoer(datum: string, cfg: Cfg) {
  const AP = (globalThis as any).AvondPlanner.maak(cfg.SLOTS);
  const { data: later } = await sb.from("speler_acties").select("speler_id, tijd").eq("soort", "later").eq("datum", datum);
  const namen = new Map<string, string>();
  for (const l of (later || []) as any[]) { const n = await naamVan(l.speler_id); if (n) namen.set(n, String(l.tijd).slice(0, 5)); }
  const { data: ws } = await sb.from("wedstrijden").select("*").eq("datum", datum).eq("datum_nnb", false)
    .order("tijdstip", { ascending: true }).order("id", { ascending: true });
  const ms = ((ws || []) as any[]).filter((w) => !isBye(w) && AP.slotIndex(w.tijdstip) >= 0).map((w) => {
    const laat = [w.thuis, w.uit].map((n: string) => namen.get(n)).filter(Boolean).sort().pop() || null;
    return { ...w, vast: gespeeld(w) || w.bord != null, laat, vroegst: laat ? AP.slotVanaf(laat) : null };
  });
  const sig = ms.map((w) => `${w.id}@${w.tijdstip}@${w.vroegst ?? ""}${w.vast ? "!" : ""}`).sort().join("|");
  return { AP, ms, sig };
}

function plannerReken(inv: Awaited<ReturnType<typeof plannerInvoer>>, cfg: Cfg) {
  const { AP, ms } = inv;
  if (!ms.length) return { verschuivingen: [], knelpunten: [], knelVoor: 0 };
  const orig = ms.map((w: any) => AP.slotIndex(w.tijdstip));
  const na = AP.optimaliseer(ms, { aanvullen: true });
  const T = (i: number) => cfg.SLOTS[i].tijd;
  const verschuivingen = ms.map((w: any, i: number) => ({ id: w.id, thuis: w.thuis, uit: w.uit, divisie: w.divisie || null, van: T(orig[i]), naar: T(na[i]) }))
    .filter((x: any) => x.van !== x.naar).sort((a: any, b: any) => a.van.localeCompare(b.van));
  const SOORT: Record<string, string> = { zelfde: "2× in hetzelfde slot", direct: "direct achter elkaar", eenErtussen: "spelen → schrijven → spelen" };
  const knelpunten = [
    ...AP.knelpunten(ms, na).map((k: any) => `${k.speler}: ${T(na[k.a])} en ${T(na[k.b])} (${SOORT[k.soort]})`),
    ...AP.teVroeg(ms, na).map((i: number) => `${ms[i].thuis} – ${ms[i].uit} om ${T(na[i])}, er pas rond ${ms[i].laat}`),
  ];
  const knelVoor = AP.knelpunten(ms, orig).length + AP.teVroeg(ms, orig).length;
  return { verschuivingen, knelpunten, knelVoor };
}

/** Verschuivingen doorvoeren (alleen als de wedstrijd nog op de oude tijd staat). */
async function plannerToepassen(datum: string, lijst: any[], door: string) {
  let gelukt = 0;
  for (const x of lijst) {
    const { data } = await sb.from("wedstrijden").update({ tijdstip: x.naar }).eq("id", x.id).eq("datum", datum).eq("tijdstip", x.van).select("id");
    if (!data?.length) continue;
    gelukt++;
    await sb.from("wijziging_log").insert({
      wedstrijd_id: x.id, thuis: x.thuis, uit: x.uit, divisie: x.divisie || null, actie: "verzet",
      oude_datum: datum, nieuwe_datum: datum, oude_tijdstip: x.van, nieuwe_tijdstip: x.naar,
      gewijzigd_door: door, notitie: "Ander tijdslot (zelfde avond) – avondplanner", mail_verstuurd: false,
    });
  }
  return gelukt;
}

/** Ochtendmail + speeldag-push vrijgeven (idempotent; alleen vandaag en vanaf 10:15). */
async function plannerVrijgeven(datum: string, via: string) {
  const nu = nlNu();
  if (datum !== nu.datum || nu.min < MAIL_MIN) return false;
  const { data, error } = await sb.rpc("verstuur_speeldag", { d: datum, via });
  if (error) console.error("verstuur_speeldag", error);
  return data === true;
}

const regelsVan = (lijst: any[]) => lijst.map((x) => `${x.thuis} – ${x.uit}: ${x.van} → ${x.naar}`);
const meervoud = (n: number, een: string, meer: string) => `${n} ${n === 1 ? een : meer}`;

async function actieAvondplanner(b: any) {
  const nu = nlNu();
  const fase = String(b.fase || "");
  if (!["vooraf", "speeldag", "deadline"].includes(fase)) throw new Fout("Onbekende fase");
  const datum = isDatum(b.datum) ? b.datum : fase === "vooraf" ? plusDagen(nu.datum, 1) : nu.datum;
  const proef = b.proef === true;
  const cfg = await config();

  if (fase === "deadline") {
    const { data: open } = await sb.from("avondplanner_voorstel").select("*").eq("datum", datum).eq("status", "open");
    let doorgevoerd = 0;
    if (open?.length && !proef) {
      const inv = await plannerInvoer(datum, cfg);
      const r = plannerReken(inv, cfg);
      doorgevoerd = await plannerToepassen(datum, r.verschuivingen, "Wedstrijdleiding (avondplanner, automatisch 12:00)");
      const na = await plannerInvoer(datum, cfg);
      const ids = open.map((o: any) => o.id);
      await sb.from("avondplanner_voorstel").update({ status: "vervangen", besloten_at: new Date().toISOString() }).in("id", ids.slice(0, -1));
      await sb.from("avondplanner_voorstel").update({
        status: "auto", verschuivingen: r.verschuivingen, knelpunten: r.knelpunten, sig_na: na.sig,
        besloten_at: new Date().toISOString(), besloten_door: "automatisch 12:00",
      }).eq("id", ids[ids.length - 1]);
      await wlPush(cfg, `Geen akkoord ontvangen, dus de avondplanner heeft ${meervoud(doorgevoerd, "wedstrijd", "wedstrijden")} voor ${datumKort(datum)} zelf geschoven. De spelers krijgen nu hun tijden.`
        + (r.knelpunten.length ? ` ${meervoud(r.knelpunten.length, "knelpunt blijft", "knelpunten blijven")} staan.` : ""),
        "🧩 Avondplanner doorgevoerd", { view: "plan", regels: [...regelsVan(r.verschuivingen), ...r.knelpunten.map((k) => "Blijft: " + k)] });
      await sluitMail();
    }
    const vrij = proef ? false : await plannerVrijgeven(datum, "12:00");
    return { datum, fase, open: open?.length || 0, doorgevoerd, vrijgegeven: vrij };
  }

  // vooraf / speeldag
  const inv = await plannerInvoer(datum, cfg);
  if (!inv.ms.length) return { datum, fase, wedstrijden: 0 };
  const { data: vorige } = await sb.from("avondplanner_voorstel").select("*").eq("datum", datum).order("created_at", { ascending: false }).limit(1);
  const laatst: any = vorige?.[0] || null;

  // Niets veranderd sinds het vorige besluit: dat besluit blijft staan.
  if (laatst && laatst.status !== "open" && laatst.sig_na === inv.sig) return { datum, fase, ongewijzigd: true, status: laatst.status };

  // Open voorstel en de planning is niet veranderd: alleen herinneren (speeldag).
  if (laatst && laatst.status === "open" && laatst.sig === inv.sig) {
    if (!proef && fase === "speeldag" && (laatst.verschuivingen || []).length) {
      await wlPush(cfg, `Het voorstel voor vanavond wacht nog op je akkoord (${meervoud(laatst.verschuivingen.length, "verschuiving", "verschuivingen")}). De spelers krijgen hun tijden pas na akkoord; zonder akkoord voert de planner het om 12:00 zelf door.`,
        "🧩 Avondplanner wacht op je", { view: "plan", regels: regelsVan(laatst.verschuivingen) });
      await sluitMail();
    }
    return { datum, fase, open: true, herinnerd: fase === "speeldag", verschuivingen: laatst.verschuivingen };
  }

  const r = plannerReken(inv, cfg);
  if (proef) return { datum, fase, proef: true, ...r };

  await sb.from("avondplanner_voorstel").update({ status: "vervangen", besloten_at: new Date().toISOString() }).eq("datum", datum).eq("status", "open");
  const leeg = !r.verschuivingen.length;
  const { data: rij } = await sb.from("avondplanner_voorstel").insert({
    datum, fase, status: leeg ? "niets_nodig" : "open", sig: inv.sig, sig_na: leeg ? inv.sig : null,
    verschuivingen: r.verschuivingen, knelpunten: r.knelpunten, knel_voor: r.knelVoor,
    besloten_at: leeg ? new Date().toISOString() : null, besloten_door: leeg ? "niets te schuiven" : null,
  }).select("id").single();

  const wanneer = fase === "vooraf" ? `morgen (${datumKort(datum)})` : "vanavond";
  if (!leeg) {
    const staart = fase === "vooraf"
      ? "Keur je nu goed, dan staat het er meteen in. Morgen om 10:11 rekent de planner nog één keer."
      : "De spelers krijgen hun tijden pas na je akkoord; zonder akkoord voert de planner het om 12:00 zelf door.";
    await wlPush(cfg, `Voorstel voor ${wanneer}: ${meervoud(r.verschuivingen.length, "verschuiving", "verschuivingen")}`
      + (r.knelpunten.length ? `, ${meervoud(r.knelpunten.length, "knelpunt is", "knelpunten zijn")} niet op te lossen` : "") + `. ${staart}`,
      "🧩 Avondplanner: graag akkoord", { view: "plan", regels: [...regelsVan(r.verschuivingen), ...r.knelpunten.map((k) => "Blijft: " + k)] });
  } else if (r.knelpunten.length && !(laatst && laatst.knelpunten && JSON.stringify(laatst.knelpunten) === JSON.stringify(r.knelpunten))) {
    await wlPush(cfg, `Voor ${wanneer} kan de avondplanner niets verbeteren binnen de avond: ${meervoud(r.knelpunten.length, "knelpunt blijft", "knelpunten blijven")} staan. Kijk of een wedstrijd naar een andere avond kan.`,
      "🧩 Avondplanner: knelpunt", { view: "plan", regels: r.knelpunten });
  }
  await sluitMail();
  return { datum, fase, id: rij?.id, status: leeg ? "niets_nodig" : "open", ...r };
}

async function actieWlPlanner(b: any) {
  const { data: ok } = await sb.rpc("controleer_beheer_wachtwoord", { invoer: String(b.wachtwoord || "") });
  if (ok !== true) { await new Promise((r) => setTimeout(r, 800)); throw new Fout("Onjuist wachtwoord", 401); }
  if (!isUuid(b.id)) throw new Fout("Onbekend voorstel");
  const besluit = String(b.besluit || "");
  if (!["goedkeuren", "zo_laten", "handmatig"].includes(besluit)) throw new Fout("Onbekend besluit");
  const { data: v } = await sb.from("avondplanner_voorstel").select("*").eq("id", b.id).maybeSingle();
  if (!v) throw new Fout("Onbekend voorstel", 404);
  if (v.status !== "open") throw new Fout("Dit voorstel is al afgehandeld.");
  const cfg = await config();
  const door = String(b.door || "").trim().slice(0, 60) || "Wedstrijdleiding";
  const inv = await plannerInvoer(v.datum, cfg);
  const nuIso = new Date().toISOString();

  if (besluit === "goedkeuren" && inv.sig !== v.sig) {
    // De avond is intussen gewijzigd: opnieuw rekenen en een nieuw voorstel laten zien.
    const r = plannerReken(inv, cfg);
    if (!r.verschuivingen.length) {
      await sb.from("avondplanner_voorstel").update({ status: "niets_nodig", sig_na: inv.sig, verschuivingen: [], knelpunten: r.knelpunten, besloten_at: nuIso, besloten_door: door }).eq("id", v.id);
      return { ok: true, gewijzigd: true, leeg: true, vrijgegeven: await plannerVrijgeven(v.datum, "WL") };
    }
    await sb.from("avondplanner_voorstel").update({ status: "vervangen", besloten_at: nuIso }).eq("id", v.id);
    const { data: nieuw } = await sb.from("avondplanner_voorstel").insert({
      datum: v.datum, fase: v.fase, status: "open", sig: inv.sig, verschuivingen: r.verschuivingen, knelpunten: r.knelpunten, knel_voor: r.knelVoor,
    }).select("*").single();
    return { ok: true, gewijzigd: true, voorstel: nieuw };
  }

  let doorgevoerd = 0;
  if (besluit === "goedkeuren") doorgevoerd = await plannerToepassen(v.datum, v.verschuivingen || [], `${door} (avondplanner, goedgekeurd)`);
  const na = besluit === "goedkeuren" ? await plannerInvoer(v.datum, cfg) : inv;
  await sb.from("avondplanner_voorstel").update({
    status: besluit === "goedkeuren" ? "goedgekeurd" : besluit, sig_na: na.sig, besloten_at: nuIso, besloten_door: door,
  }).eq("id", v.id);
  return { ok: true, doorgevoerd, vrijgegeven: await plannerVrijgeven(v.datum, "WL") };
}

// ── Overzicht voor de WL-app ──
async function actieWlOverzicht(b: any) {
  const { data: ok } = await sb.rpc("controleer_beheer_wachtwoord", { invoer: String(b.wachtwoord || "") });
  if (ok !== true) { await new Promise((r) => setTimeout(r, 800)); throw new Fout("Onjuist wachtwoord", 401); }
  const sinds = new Date(Date.now() - 7 * 86400000).toISOString();
  const [{ data: open }, { data: klaar }, { data: acties }, { data: sps }] = await Promise.all([
    sb.from("verzet_voorstel").select("*").eq("status", "voorgesteld").order("created_at", { ascending: true }),
    sb.from("verzet_voorstel").select("*").neq("status", "voorgesteld").neq("status", "tegenvoorstel").gte("beantwoord_at", sinds).order("beantwoord_at", { ascending: false }).limit(60),
    sb.from("speler_acties").select("*").gte("created_at", sinds).order("created_at", { ascending: false }).limit(60),
    sb.from("spelers").select("id, naam"),
  ]);
  const naam = new Map((sps || []).map((s: any) => [s.id, s.naam]));
  const ids = [...new Set([...(open || []), ...(klaar || [])].map((v: any) => v.wedstrijd_id))];
  const { data: ws } = ids.length ? await sb.from("wedstrijden").select("id, thuis, uit, divisie, speelronde, datum, datum_nnb, uitslag, status, legs_thuis").in("id", ids) : { data: [] };
  const wm = new Map((ws || []).map((w: any) => [w.id, w]));
  const rij = (v: any) => {
    const w: any = wm.get(v.wedstrijd_id) || {};
    return { id: v.id, status: v.status, soort: v.soort, ronde: v.ronde, proef: v.proef, thuis: w.thuis, uit: w.uit, divisie: w.divisie, speelronde: w.speelronde ?? null,
      van: naam.get(v.initiator_id) || "?", oude_datum: v.oude_datum, nieuwe_datum: v.nieuwe_datum, created_at: v.created_at,
      beantwoord_at: v.beantwoord_at, vervalt_at: v.vervalt_at, reden_keuze: v.reden_keuze,
      via_wl: String(v.antwoord_reden || "").startsWith("[via WL]") };
  };
  // Afmeldingen alleen tonen zolang er nog wedstrijden van op NNB staan (opnieuw ingepland = klaar)
  const afIds = [...new Set((acties || []).filter((a: any) => a.soort === "afmelding").flatMap((a: any) => a.wedstrijd_ids || []))];
  const { data: nogNnb } = afIds.length ? await sb.from("wedstrijden").select("id").in("id", afIds).eq("datum_nnb", true) : { data: [] };
  const nnb = new Set((nogNnb || []).map((x: any) => x.id));
  const lijstActies = (acties || []).map((a: any) => {
    const ids = (a.wedstrijd_ids || []) as string[];
    const aantal = a.soort === "afmelding" ? ids.filter((i) => nnb.has(i)).length : ids.length;
    return { id: a.id, soort: a.soort, speler: naam.get(a.speler_id) || "?", datum: a.datum, tijd: a.tijd, aantal, created_at: a.created_at };
  }).filter((a: any) => a.soort !== "afmelding" || a.aantal > 0);
  // Afgehandeld: wedstrijden die inmiddels gespeeld zijn hoeven er niet meer tussen
  const afgehandeld = (klaar || []).filter((v: any) => { const w: any = wm.get(v.wedstrijd_id); return !w || !gespeeld(w); });
  // Automatische avondplanner: laatste voorstel per komende avond
  const { data: pv } = await sb.from("avondplanner_voorstel").select("id, datum, fase, status, verschuivingen, knelpunten, created_at, besloten_at, besloten_door")
    .gte("datum", nlNu().datum).order("created_at", { ascending: false }).limit(20);
  const gezien = new Set<string>();
  const planner = (pv || []).filter((p: any) => !gezien.has(p.datum) && gezien.add(p.datum));
  return { open: (open || []).map(rij), afgehandeld: afgehandeld.map(rij), acties: lijstActies, planner };
}

async function isSysteem(req: Request) {
  if (req.headers.get("Authorization") === `Bearer ${SERVICE}`) return true;
  const cron = req.headers.get("x-cron-secret");
  if (!cron) return false;
  const { data } = await sb.rpc("controleer_cron_sleutel", { invoer: cron });
  return data === true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Alleen POST" }, 405);
  try {
    const b = await req.json().catch(() => ({}));
    switch (b.actie) {
      case "status": return json(await actieStatus(b));
      case "mijn": return json(await actieMijn(b));
      case "avonden": return json(await actieAvonden(b));
      case "voorstel": return json(await actieVoorstel(b));
      case "bekijk": return json(await actieBekijk(b));
      case "antwoord": return json(await actieAntwoord(b));
      case "tegenvoorstel": return json(await actieTegenvoorstel(b));
      case "intrekken": return json(await actieIntrekken(b));
      case "afmelden": return json(await actieAfmelden(b));
      case "later": return json(await actieLater(b));
      case "later_intrekken": return json(await actieLaterIntrekken(b));
      case "wl_overzicht": return json(await actieWlOverzicht(b));
      case "wl_besluit": return json(await actieWlBesluit(b));
      case "wl_planner": return json(await actieWlPlanner(b));
      case "wl_push_sleutel": case "wl_push_status": case "wl_push_uit": case "wl_push_aan": case "wl_push_test":
        return json(await actieWlPush(b));
      case "avondplanner":
        if (!(await isSysteem(req))) return json({ error: "niet toegestaan" }, 401);
        return json(await actieAvondplanner(b));
      case "auto_later":
        if (!(await isSysteem(req))) return json({ error: "niet toegestaan" }, 401);
        return json(await autoLater({ datum: isDatum(b.datum) ? b.datum : undefined, proef: b.proef !== false }));
      case "opvolging":
        if (!(await isSysteem(req))) return json({ error: "niet toegestaan" }, 401);
        return json(await actieOpvolging());
      default: return json({ error: "Onbekende actie" }, 400);
    }
  } catch (e) {
    await sluitMail();
    if (e instanceof Fout) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Er ging iets mis. Probeer het later opnieuw." }, 500);
  }
});
