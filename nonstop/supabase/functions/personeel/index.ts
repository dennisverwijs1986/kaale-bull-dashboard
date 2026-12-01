// Personeelsbeheer voor het Printerlogboek: alleen beheerders.
// Acties: create (nieuw account met gebruikersnaam), reset (tijdelijk wachtwoord),
// block / unblock. Accounts krijgen een intern inlogadres <naam>@personeel.nonstopprinting.nl;
// daar wordt nooit mail naartoe gestuurd.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const DOMAIN = "personeel.nonstopprinting.nl";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Alleen POST" }, 405);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // wie roept aan, en is dat een actieve beheerder?
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Niet ingelogd" }, 401);
  const { data: who, error: whoErr } = await admin.auth.getUser(token);
  if (whoErr || !who?.user?.email) return json({ error: "Niet ingelogd" }, 401);
  const { data: me } = await admin.from("members").select("email,role,active")
    .eq("email", who.user.email.toLowerCase()).maybeSingle();
  if (!me || me.role !== "beheer" || !me.active) return json({ error: "Alleen beheerders mogen dit" }, 403);

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Ongeldige aanvraag" }, 400); }
  const action = String(b.action || "");
  const pw = typeof b.password === "string" ? b.password : "";
  const pwOk = pw.length >= 8 && pw.length <= 72;

  if (action === "create") {
    const username = String(b.username || "").trim().toLowerCase();
    const name = String(b.name || "").trim().slice(0, 60);
    const role = b.role === "beheer" ? "beheer" : "operator";
    if (!/^[a-z0-9][a-z0-9._-]{1,29}$/.test(username)) return json({ error: "Gebruikersnaam: 2-30 tekens, alleen letters, cijfers, punt, streepje" }, 400);
    if (!name) return json({ error: "Naam ontbreekt" }, 400);
    if (!pwOk) return json({ error: "Wachtwoord moet minstens 8 tekens zijn" }, 400);
    const { data: taken } = await admin.from("members").select("email").eq("username", username).maybeSingle();
    if (taken) return json({ error: `Gebruikersnaam "${username}" is al in gebruik` }, 409);
    const email = `${username}@${DOMAIN}`;
    const { data: created, error } = await admin.auth.admin.createUser({
      email, password: pw, email_confirm: true,
      user_metadata: { name, must_change_password: true },
    });
    if (error || !created.user) return json({ error: "Account aanmaken lukte niet: " + (error?.message || "onbekend") }, 400);
    const { error: mErr } = await admin.from("members").insert({ email, name, role, username, user_id: created.user.id, active: true });
    if (mErr) {
      await admin.auth.admin.deleteUser(created.user.id);
      return json({ error: "Opslaan in ledenlijst lukte niet: " + mErr.message }, 400);
    }
    return json({ ok: true, username });
  }

  // overige acties werken op een bestaand lid
  const target = String(b.email || "").toLowerCase();
  const { data: m } = await admin.from("members").select("email,user_id,active").eq("email", target).maybeSingle();
  if (!m) return json({ error: "Medewerker niet gevonden" }, 404);
  if (!m.user_id) return json({ error: "Deze medewerker heeft nog geen account" }, 400);

  if (action === "reset") {
    if (!pwOk) return json({ error: "Wachtwoord moet minstens 8 tekens zijn" }, 400);
    const { data: u } = await admin.auth.admin.getUserById(m.user_id);
    const { error } = await admin.auth.admin.updateUserById(m.user_id, {
      password: pw, user_metadata: { ...(u?.user?.user_metadata || {}), must_change_password: true },
    });
    if (error) return json({ error: "Resetten lukte niet: " + error.message }, 400);
    return json({ ok: true });
  }
  if (action === "block" || action === "unblock") {
    if (target === who.user.email.toLowerCase()) return json({ error: "Je kunt jezelf niet blokkeren" }, 400);
    const block = action === "block";
    const { error } = await admin.auth.admin.updateUserById(m.user_id, { ban_duration: block ? "876000h" : "none" });
    if (error) return json({ error: "Lukte niet: " + error.message }, 400);
    await admin.from("members").update({ active: !block }).eq("email", target);
    return json({ ok: true });
  }
  return json({ error: "Onbekende actie" }, 400);
});
