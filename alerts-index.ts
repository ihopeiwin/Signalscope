// Signalscope alerts: Supabase Edge Function (name it "alerts").
// Three jobs: remember a phone (subscribe), forget it (unsubscribe), alert the group (notify).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });

// Only real phone push services are allowed, so nobody can make this server call random sites
const PUSH_HOSTS = [
  /(^|\.)fcm\.googleapis\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/,
];
function okEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && PUSH_HOSTS.some((h) => h.test(url.hostname));
  } catch {
    return false;
  }
}

const isGroup = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isName = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= 20;
const isKey = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length < 200;

const MAX_PHONES_PER_GROUP = 50;
const COOLDOWN_SECONDS = 60;   // one alert per person per minute
const ALERT_LIFETIME = 600;    // seconds: an alert older than a beacon's 10 minutes is dropped

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const subject = Deno.env.get("VAPID_SUBJECT");
    const pub = Deno.env.get("VAPID_PUBLIC_KEY");
    const priv = Deno.env.get("VAPID_PRIVATE_KEY");
    if (!url || !secret || !subject || !pub || !priv) {
      return reply({ error: "Server is missing a secret (VAPID_SUBJECT, VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY)" }, 500);
    }
    const db = createClient(url, secret);
    webpush.setVapidDetails(subject, pub, priv);

    const body = await req.json();
    if (!isGroup(body.group)) return reply({ error: "Bad group" }, 400);

    // ---- subscribe: remember this phone ----
    if (body.action === "subscribe") {
      const sub = body.subscription;
      if (!isName(body.name) || !sub || !okEndpoint(sub.endpoint) ||
          !sub.keys || !isKey(sub.keys.p256dh) || !isKey(sub.keys.auth)) {
        return reply({ error: "Bad subscription" }, 400);
      }
      const { count } = await db.from("subscriptions")
        .select("endpoint", { count: "exact", head: true }).eq("group_hash", body.group);
      const { data: existing } = await db.from("subscriptions")
        .select("endpoint").eq("endpoint", sub.endpoint).maybeSingle();
      if (!existing && (count ?? 0) >= MAX_PHONES_PER_GROUP) return reply({ error: "Group is full" }, 429);

      const { error } = await db.from("subscriptions").upsert({
        endpoint: sub.endpoint, group_hash: body.group, name: body.name,
        p256dh: sub.keys.p256dh, auth: sub.keys.auth,
      });
      if (error) throw error;
      return reply({ ok: true });
    }

    // ---- unsubscribe: forget this phone ----
    if (body.action === "unsubscribe") {
      if (typeof body.endpoint !== "string") return reply({ error: "Bad endpoint" }, 400);
      const { error } = await db.from("subscriptions").delete()
        .eq("endpoint", body.endpoint).eq("group_hash", body.group);
      if (error) throw error;
      return reply({ ok: true });
    }

    // ---- notify: a beacon was lit, tell everyone else ----
    if (body.action === "notify") {
      if (!isName(body.name)) return reply({ error: "Bad name" }, 400);

      const { data: last } = await db.from("last_alert").select("at")
        .eq("group_hash", body.group).eq("name", body.name).maybeSingle();
      if (last && Date.now() - new Date(last.at).getTime() < COOLDOWN_SECONDS * 1000) {
        return reply({ ok: true, sent: 0, note: "too soon after your last alert" });
      }
      await db.from("last_alert").upsert({
        group_hash: body.group, name: body.name, at: new Date().toISOString(),
      });

      let query = db.from("subscriptions").select("endpoint, p256dh, auth").eq("group_hash", body.group);
      if (typeof body.exclude === "string") query = query.neq("endpoint", body.exclude);
      const { data: phones, error } = await query;
      if (error) throw error;

      // The time comes from the server, so a late alert still says when the beacon was really lit
      const payload = JSON.stringify({ name: body.name, at: Date.now(), tag: "beacon-" + body.name });
      let sent = 0;
      const dead: string[] = [];
      await Promise.all((phones ?? []).map(async (p) => {
        try {
          await webpush.sendNotification(
            { endpoint: p.endpoint, keys: { p256dh: p.p256dh, auth: p.auth } },
            payload,
            { TTL: ALERT_LIFETIME, urgency: "high" },
          );
          sent++;
        } catch (err) {
          const code = (err as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) dead.push(p.endpoint);   // phone no longer wants alerts
          // Shows up under Edge Functions > alerts > Logs, so failures are not silent
          console.error("push failed", code ?? "", (err as Error).message ?? err);
        }
      }));
      if (dead.length) await db.from("subscriptions").delete().in("endpoint", dead);
      return reply({ ok: true, sent, removed: dead.length });
    }

    return reply({ error: "Unknown action" }, 400);
  } catch (err) {
    console.error(err);
    return reply({ error: "Something went wrong on the server" }, 500);
  }
});
