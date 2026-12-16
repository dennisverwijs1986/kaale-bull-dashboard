import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer/mod.ts";
import { esc, KLEUR, datumKort, datumLang, tekstRij, detailKaart, knop, mailHtml, GROET_TEKST } from "./mail-layout.ts";

// ══════════════════════════════════════════════════════════════════════
//  WL-rooster (15-12-2026): wie heeft er wedstrijdleiding?
//  Tabellen wl_team, wl_rooster en wl_herinnering_log zijn dicht voor anon; alles loopt hierlangs.
//
//  GET  ?wl=<id>          agenda-feed van één wedstrijdleider (&open=1: doorsturen naar webcal://)
//  POST { actie: ... }
//    publiek              -> team (voornamen) + komende speelavonden, zonder mailadressen
//    beheer               { wachtwoord }
//    team_opslaan         { wachtwoord, team: [{id?, naam, email, koppel, actief}] }
//    rooster_opslaan      { wachtwoord, avonden: [{datum, personen: [id]}], mail }
//    herinneringen        (x-cron-secret) de vrijdag ervoor en 1 dag vooraf, vanaf 18:00 NL; { proef: true } verstuurt niets
//    proefmail            { wachtwoord, id }  voorbeeld van de herinnering naar het adres van deze persoon
// ══════════════════════════════════════════════════════════════════════

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const GMAIL_USER = Deno.env.get("GMAIL_USER")!;
const GMAIL_APP_PASSWORD = Deno.env.get("GMAIL_APP_PASSWORD")!;
const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const PAGINA = "https://dennisverwijs1986.github.io/kaale-bull-dashboard/wie-heeft-wl.html";
const FEED = `${SB_URL}/functions/v1/wl-rooster`;
const BYE = /vrije ronde/i;
const HERINNER_UUR = 18;        // NL-tijd

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
class Fout extends Error { constructor(msg: string, public status = 400) { super(msg); } }
const ok = <T>(r: { data: T; error: any }): T => { if (r.error) throw new Error(r.error.message); return r.data; };

type Wl = { id: string; naam: string; email: string | null; koppel: number | null; actief: boolean };
type Avond = { datum: string; personen: string[]; versie: number; begin: string; eind: string; wedstrijden: number };

const vandaagNL = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Amsterdam" });
const uurNL = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Amsterdam", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
const plusDagen = (d: string, n: number) => { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10); };
const isVrijdag = (d: string) => new Date(d + "T00:00:00Z").getUTCDay() === 5;
/** Vandaag aan de beurt: op vrijdag de avonden van de komende 7 dagen (tijd om te ruilen), en altijd de avond van morgen. */
type Soort = "vrijdag" | "1d";
const teHerinneren = (vandaag: string, datum: string): Soort | null =>
  datum === plusDagen(vandaag, 1) ? "1d" : isVrijdag(vandaag) && datum > vandaag && datum <= plusDagen(vandaag, 7) ? "vrijdag" : null;
const enLijst = (a: string[]) => a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " en " + a[a.length - 1];

const haalTeam = async () => ok(await sb.from("wl_team").select("id, naam, email, koppel, actief").order("naam")) as Wl[];

/** Alle speelavonden vanaf een datum (avonden met echte wedstrijden), met wie er WL heeft. */
async function haalAvonden(vanaf: string): Promise<Avond[]> {
  const per = new Map<string, Avond>();
  for (let i = 0; ; i += 1000) {
    const rijen = ok(await sb.from("wedstrijden").select("id, datum, tijdstip, thuis, uit, datum_nnb").gte("datum", vanaf).order("id").range(i, i + 999)) as any[];
    for (const w of rijen) {
      if (w.datum_nnb || BYE.test(w.thuis || "") || BYE.test(w.uit || "")) continue;
      const t = /^\d\d:\d\d/.test(w.tijdstip || "") ? w.tijdstip.slice(0, 5) : null;
      const a = per.get(w.datum) || { datum: w.datum, personen: [], versie: 0, begin: "19:30", eind: "22:30", wedstrijden: 0 };
      if (!a.wedstrijden && t) { a.begin = t; a.eind = t; }
      else if (t) { if (t < a.begin) a.begin = t; if (t > a.eind) a.eind = t; }
      a.wedstrijden++;
      per.set(w.datum, a);
    }
    if (rijen.length < 1000) break;
  }
  for (const r of ok(await sb.from("wl_rooster").select("datum, personen, versie").gte("datum", vanaf)) as any[]) {
    const a = per.get(r.datum);
    if (a) { a.personen = r.personen; a.versie = r.versie; }
  }
  return [...per.values()].sort((a, b) => a.datum.localeCompare(b.datum));
}

// ── Mail ──
let smtp: SMTPClient | null = null;
async function stuur(naar: string, onderwerp: string, kopGroot: string, rijen: string, tekst: string) {
  if (!smtp) smtp = new SMTPClient({ connection: { hostname: "smtp.gmail.com", port: 465, tls: true, auth: { username: GMAIL_USER, password: GMAIL_APP_PASSWORD } } });
  // Onderwerp kort en zonder speciale tekens (denomailer knipt lange onderwerpen verkeerd af)
  await smtp.send({
    from: `Wedstrijdleiding De Kaale Bull <${GMAIL_USER}>`, to: naar, subject: onderwerp, content: tekst + GROET_TEKST,
    html: mailHtml({ kopKlein: "WL-rooster", kopGroot, rijen }).replace(/[ \t]+\n/g, "\n"),
  });
}
async function sluit() { try { await smtp?.close(); } catch { /* */ } smtp = null; }

const agendaKnoppen = (id: string) => {
  const feed = `${FEED}?wl=${id}`;
  const google = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(feed.replace("https://", "webcal://"))}`;
  return tekstRij(`<span style="font-size:14px;color:${KLEUR.grijs};">Zet je diensten in je eigen agenda, dan loopt die vanzelf mee als er geruild wordt: <a href="${esc(feed)}&amp;open=1" style="color:${KLEUR.blauw};">iPhone</a> of <a href="${esc(google)}" style="color:${KLEUR.blauw};">Google Agenda</a>.</span>`, "12px 24px 0 24px");
};
const samenMet = (a: Avond, ik: string, naam: Map<string, string>) => enLijst(a.personen.filter((p) => p !== ik).map((p) => naam.get(p)).filter(Boolean) as string[]);

function herinnering(wl: Wl, a: Avond, soort: Soort, naam: Map<string, string>) {
  const met = samenMet(a, wl.id, naam);
  const wanneer = soort === "1d" ? "Morgen" : `Komende ${datumLang(a.datum).split(" ")[0]}`;
  const ruil = soort === "1d" ? "Kun je onverhoopt niet? Laat het meteen weten in de groepsapp."
    : "Kun je niet? Je hebt nog bijna een week om te ruilen. Regel het in de groepsapp en geef het door aan Dennis, dan past hij het rooster aan.";
  const kop = `${wanneer} heb jij wedstrijdleiding`;
  return {
    onderwerp: `${wanneer} heb jij wedstrijdleiding`, kop,
    rijen: tekstRij(`Hoi ${esc(wl.naam)},<br><br>${wanneer} ben jij aan de beurt voor de wedstrijdleiding.`) +
      detailKaart([["Wanneer", `<strong>${esc(datumLang(a.datum))}</strong>`], ["Eerste wedstrijd", esc(a.begin)], ["Samen met", met ? esc(met) : "nog niemand"]]) +
      tekstRij(ruil, "12px 24px 0 24px") +
      knop("Bekijk het rooster", PAGINA) + agendaKnoppen(wl.id),
    tekst: `Hoi ${wl.naam},\n\n${wanneer} heb jij wedstrijdleiding: ${datumLang(a.datum)}, eerste wedstrijd ${a.begin}${met ? `, samen met ${met}` : ""}.\n\n${ruil}\n\nRooster: ${PAGINA}`,
  };
}

// ── Agenda ──
const icsEsc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
async function agenda(url: URL): Promise<Response> {
  const id = url.searchParams.get("wl") || "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response("Onbekende agenda", { status: 400 });
  if (url.searchParams.get("open") === "1") {
    return new Response(null, { status: 302, headers: { Location: `${FEED.replace("https://", "webcal://")}?wl=${id}`, "Cache-Control": "no-store" } });
  }
  const team = await haalTeam();
  const ik = team.find((t) => t.id === id);
  if (!ik) return new Response("Onbekende agenda", { status: 404 });
  const naam = new Map(team.map((t) => [t.id, t.naam]));
  const nu = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  const t = (d: string, u: string, plus = 0) => {
    const [y, m, dd] = d.split("-").map(Number), [h, mi] = u.split(":").map(Number);
    return new Date(Date.UTC(y, m - 1, dd, h, mi + plus)).toISOString().replace(/[-:]/g, "").slice(0, 15);
  };
  const events = (await haalAvonden(plusDagen(vandaagNL(), -60))).filter((a) => a.personen.includes(id)).flatMap((a) => {
    const met = samenMet(a, id, naam);
    return ["BEGIN:VEVENT", `UID:wl-${a.datum}-${id.slice(0, 8)}@dekaalebull.nl`, `DTSTAMP:${nu}`, `SEQUENCE:${a.versie}`,
      `DTSTART;TZID=Europe/Amsterdam:${t(a.datum, a.begin)}`, `DTEND;TZID=Europe/Amsterdam:${t(a.datum, a.eind, 20)}`,
      `SUMMARY:${icsEsc("📋 Wedstrijdleiding Kaale Bull")}`, `DESCRIPTION:${icsEsc(met ? `Samen met ${met}` : "Nog geen collega ingevuld")}`,
      "LOCATION:De Kaale Bull", "STATUS:CONFIRMED", "END:VEVENT"];
  });
  const tz = ["BEGIN:VTIMEZONE", "TZID:Europe/Amsterdam", "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD", "END:VTIMEZONE"];
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//De Kaale Bull//WL-rooster//NL", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Kaale Bull wedstrijdleiding", "X-WR-TIMEZONE:Europe/Amsterdam", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H", ...tz, ...events, "END:VCALENDAR", ""].join("\r\n");
  return new Response(ics, { headers: { ...cors, "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="kaale-bull-wl.ics"', "Cache-Control": "no-cache, max-age=0" } });
}

// ── Acties ──
async function teamOpslaan(b: any) {
  if (!Array.isArray(b.team) || !b.team.length) throw new Fout("Geen team ontvangen.");
  const gezien = new Set<string>();
  const rijen = b.team.map((t: any) => {
    const naam = String(t.naam || "").trim().slice(0, 40), email = String(t.email || "").trim().toLowerCase() || null;
    if (!naam) throw new Fout("Vul bij iedereen een naam in.");
    if (gezien.has(naam.toLowerCase())) throw new Fout(`${naam} staat er twee keer in. Zet er een letter van de achternaam bij.`);
    gezien.add(naam.toLowerCase());
    if (email && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) throw new Fout(`Het mailadres van ${naam} klopt niet.`);
    const k = Number(t.koppel);
    return { id: t.id || crypto.randomUUID(), naam, email, koppel: k >= 1 && k <= 20 ? k : null, actief: t.actief !== false };
  });
  ok(await sb.from("wl_team").upsert(rijen));
  return { ok: true };
}

async function roosterOpslaan(b: any) {
  if (!Array.isArray(b.avonden)) throw new Fout("Geen rooster ontvangen.");
  const team = await haalTeam(), naam = new Map(team.map((t) => [t.id, t.naam]));
  const oud = new Map((await haalAvonden(vandaagNL())).map((a) => [a.datum, a]));
  const per = new Map<string, { erbij: string[]; eraf: string[]; collega: string[] }>();
  const bij = (id: string) => { if (!per.has(id)) per.set(id, { erbij: [], eraf: [], collega: [] }); return per.get(id)!; };
  const rijen: any[] = [];
  for (const a of b.avonden) {
    const o = oud.get(a.datum);
    if (!o) throw new Fout(`${datumKort(String(a.datum))} is geen komende speelavond meer. Ververs de pagina.`);
    const nieuw = [...new Set((a.personen || []) as string[])];
    if (nieuw.some((p) => !naam.has(p))) throw new Fout("Onbekende naam in het rooster. Ververs de pagina.");
    if ([...nieuw].sort().join() === [...o.personen].sort().join()) continue;
    rijen.push({ datum: a.datum, personen: nieuw, versie: o.versie + 1, bijgewerkt: new Date().toISOString() });
    nieuw.forEach((p) => (o.personen.includes(p) ? bij(p).collega : bij(p).erbij).push(a.datum));
    o.personen.filter((p) => !nieuw.includes(p)).forEach((p) => bij(p).eraf.push(a.datum));
  }
  if (rijen.length) ok(await sb.from("wl_rooster").upsert(rijen));

  const gemaild: string[] = [], mislukt: string[] = [], zonder: string[] = [];
  if (b.mail && rijen.length) {
    const nu = new Map((await haalAvonden(vandaagNL())).map((a) => [a.datum, a]));
    for (const [id, w] of per) {
      const wl = team.find((t) => t.id === id)!;
      if (!wl.actief) continue;
      if (!wl.email) { zonder.push(wl.naam); continue; }
      const regel = (d: string) => { const m = samenMet(nu.get(d)!, id, naam); return datumLang(d) + (m ? `, met ${m}` : ""); };
      const blokken: [string, string[], string][] = [["Jij hebt wedstrijdleiding op", w.erbij.sort().map(regel), KLEUR.groen], ["Vervalt voor jou", w.eraf.sort().map(datumLang), KLEUR.inhaal], ["Je hebt een andere collega", w.collega.sort().map(regel), KLEUR.blauw]];
      const vol = blokken.filter((x) => x[1].length);
      const html = vol.map(([t, r, k]) => `<tr><td style="padding:12px 24px 0 24px;"><div style="border-left:4px solid ${k};background:${KLEUR.zacht};border-radius:6px;padding:12px 16px;font-size:16px;line-height:1.6;"><strong>${esc(t)}</strong><br>${r.map(esc).join("<br>")}</div></td></tr>`).join("");
      try {
        await stuur(wl.email, "WL-rooster aangepast", "Het WL-rooster is aangepast",
          tekstRij(`Hoi ${esc(wl.naam)},<br><br>Er is iets veranderd in jouw diensten als wedstrijdleider.`) + html + knop("Bekijk het rooster", PAGINA) + agendaKnoppen(id),
          `Hoi ${wl.naam},\n\nEr is iets veranderd in jouw diensten als wedstrijdleider.\n\n${vol.map(([t, r]) => `${t}:\n- ${r.join("\n- ")}`).join("\n\n")}\n\nRooster: ${PAGINA}`);
        gemaild.push(wl.naam);
      } catch (e) { console.error("mail mislukt", wl.naam, e); mislukt.push(wl.naam); }
    }
  }
  return { ok: true, gewijzigd: rijen.length, gemaild, mislukt, zonder };
}

async function herinneringen(b: any) {
  if (!b.proef && uurNL() < HERINNER_UUR) return { ok: true, overgeslagen: "nog geen 18:00" };
  const vandaag = b.proef && b.datum ? String(b.datum) : vandaagNL();
  const team = await haalTeam(), naam = new Map(team.map((t) => [t.id, t.naam]));
  const avonden = await haalAvonden(vandaag);
  const uit: any[] = [];
  for (const a of avonden) {
    const soort = teHerinneren(vandaag, a.datum);
    if (!soort) continue;
    const al = new Set((ok(await sb.from("wl_herinnering_log").select("wl_id").eq("datum", a.datum).eq("soort", soort)) as any[]).map((r) => r.wl_id));
    for (const id of a.personen) {
      const wl = team.find((t) => t.id === id);
      if (!wl || !wl.actief || al.has(id)) continue;
      const r: any = { naam: wl.naam, datum: a.datum, soort };
      uit.push(r);
      if (!wl.email) { r.status = "geen mailadres"; continue; }
      if (b.proef) { r.status = "proef"; continue; }
      const m = herinnering(wl, a, soort, naam);
      try {
        await stuur(wl.email, m.onderwerp, m.kop, m.rijen, m.tekst);
        ok(await sb.from("wl_herinnering_log").insert({ datum: a.datum, wl_id: id, soort }));
        r.status = "verstuurd";
      } catch (e) { r.status = "mislukt: " + (e as Error).message; }
    }
  }
  return { ok: true, vandaag, herinneringen: uit };
}

async function proefmail(b: any) {
  const team = await haalTeam(), wl = team.find((t) => t.id === b.id);
  if (!wl?.email) throw new Fout("Vul eerst een mailadres in en sla het team op.");
  const avonden = await haalAvonden(vandaagNL());
  const a = avonden.find((x) => x.personen.includes(wl.id)) || { ...avonden[0], personen: [wl.id] };
  if (!a.datum) throw new Fout("Er is geen komende speelavond.");
  const m = herinnering(wl, a, "vrijdag", new Map(team.map((t) => [t.id, t.naam])));
  await stuur(wl.email, `TEST: ${m.onderwerp}`, m.kop, tekstRij(`<strong>Dit is een testmail.</strong> Zo ziet de herinnering eruit.`, "16px 24px 0 24px") + m.rijen, "TEST\n\n" + m.tekst);
  return { ok: true };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    if (req.method === "GET") return await agenda(new URL(req.url));
    const b = await req.json().catch(() => ({}));
    if (b.actie === "publiek") {
      const team = (await haalTeam()).filter((t) => t.actief).map((t) => ({ id: t.id, naam: t.naam }));
      return json({ vandaag: vandaagNL(), team, avonden: (await haalAvonden(vandaagNL())).map(({ datum, personen, begin }) => ({ datum, personen, begin })) });
    }
    // Alles hieronder: cron-sleutel of beheerwachtwoord
    const cron = req.headers.get("x-cron-secret");
    const mag = cron ? (await sb.rpc("controleer_cron_sleutel", { invoer: cron })).data
      : b.wachtwoord ? (await sb.rpc("controleer_beheer_wachtwoord", { invoer: String(b.wachtwoord) })).data : false;
    if (mag !== true) return json({ error: "Onjuist wachtwoord." }, 401);
    switch (b.actie) {
      case "beheer": return json({ vandaag: vandaagNL(), team: await haalTeam(), avonden: await haalAvonden(vandaagNL()) });
      case "team_opslaan": return json(await teamOpslaan(b));
      case "rooster_opslaan": return json(await roosterOpslaan(b));
      case "herinneringen": return json(await herinneringen(b));
      case "proefmail": return json(await proefmail(b));
    }
    throw new Fout("Onbekende actie.");
  } catch (e) {
    console.error(e);
    return e instanceof Fout ? json({ error: e.message }, e.status) : json({ error: "Er ging iets mis. Probeer het zo nog eens." }, 500);
  } finally { await sluit(); }
});
