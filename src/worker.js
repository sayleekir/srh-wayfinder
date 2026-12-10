// SRH Wayfinder backend: stores kiosk and phone events, serves KPI data.
// Storage is a SQLite-backed Durable Object, so no database has to be created by hand.
import { DurableObject } from "cloudflare:workers";

const EVENTS = new Set([
  "kiosk_idle_wake", "language_selected", "destination_selected", "route_shown",
  "qr_generated", "feedback_submitted", "thanks_shown",
  "qr_opened", "route_started", "step_viewed", "step_completed", "step_back",
  "arrival_confirmed", "route_rated",
]);
const MAX_PER_SESSION = 600;
const RETENTION_DAYS = 365;

const txt = (v, n = 64) => (v == null || v === "" ? null : String(v).slice(0, n));
const int = (v) => (v == null || v === "" || !Number.isFinite(+v) ? null : Math.trunc(+v));

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL, session_id TEXT NOT NULL, device TEXT, event TEXT NOT NULL,
        step_id INTEGER, destination TEXT, language TEXT, route_id TEXT,
        total_steps INTEGER, expected_ms INTEGER, rating INTEGER, kiosk_id INTEGER, version TEXT);
      CREATE INDEX IF NOT EXISTS ev_session ON events(session_id);
      CREATE INDEX IF NOT EXISTS ev_ts ON events(ts);`);
  }

  add(e) {
    const n = this.sql.exec("SELECT COUNT(*) c FROM events WHERE session_id=?", e.session_id).one().c;
    if (n >= MAX_PER_SESSION) return false;
    this.sql.exec(
      `INSERT INTO events(ts,session_id,device,event,step_id,destination,language,route_id,total_steps,expected_ms,rating,kiosk_id,version)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      new Date().toISOString(), e.session_id, e.device, e.event, e.step_id, e.destination, e.language,
      e.route_id, e.total_steps, e.expected_ms, e.rating, e.kiosk_id, e.version);
    if (Math.random() < 0.01) {
      const cutoff = new Date(Date.now() - RETENTION_DAYS * 864e5).toISOString();
      this.sql.exec("DELETE FROM events WHERE ts < ?", cutoff);
    }
    return true;
  }

  count() { return this.sql.exec("SELECT COUNT(*) c FROM events").one().c; }

  // One row per kiosk session, joined with the phone session that followed its QR code.
  sessions() {
    const rows = [...this.sql.exec("SELECT * FROM events ORDER BY ts, id")];
    const by = { kiosk: new Map(), phone: new Map() };
    for (const r of rows) {
      const m = r.device === "phone" ? by.phone : by.kiosk;
      if (!m.has(r.session_id)) m.set(r.session_id, []);
      m.get(r.session_id).push(r);
    }
    const t = (r) => Date.parse(r.ts);
    const phones = [...by.phone.entries()].map(([sid, ev]) => {
      const open = ev.find((x) => x.event === "qr_opened") || ev[0];
      return { sid, ev, first: t(open), dest: ev.find((x) => x.destination)?.destination || "", claimed: false };
    }).sort((a, b) => a.first - b.first);

    const out = [];
    let n = 0;
    const kiosks = [...by.kiosk.entries()].map(([sid, ev]) => ({ sid, ev }))
      .sort((a, b) => t(a.ev[0]) - t(b.ev[0]));
    for (const { sid, ev } of kiosks) {
      const wake = ev.find((x) => x.event === "kiosk_idle_wake") || ev[0];
      const picks = ev.filter((x) => x.event === "destination_selected");
      const last = picks[picks.length - 1];
      const dest = last?.destination || "";
      const lang = (last || ev[ev.length - 1]).language || "";
      const shown = ev.find((x) => x.event === "route_shown" || x.event === "qr_generated");
      const qr = ev.find((x) => x.event === "qr_generated");
      const fb = ev.filter((x) => x.event === "feedback_submitted").pop();
      const row = {
        session_id: sid, date: wake.ts.slice(0, 10), kiosk_id: wake.kiosk_id ?? 1, destination: dest, language: lang,
        interaction_ms: shown ? t(shown) - t(wake) : "", search_attempts: picks.length,
        qr_shown: qr ? 1 : 0, qr_opened: 0, handover_ms: "", total_steps: "", completed_steps: 0, backtracking: 0,
        abandonment_step: "", arrived: 0, navigation_ms: "", expected_ms: "",
        ease: "", clarity: "", confidence: "", stress: "", satisfaction: fb?.rating ?? "",
      };
      if (qr) {
        const q = t(qr);
        const p = phones.find((x) => !x.claimed && x.dest === dest && x.first >= q - 5000 && x.first <= q + 20 * 60000);
        if (p) {
          p.claimed = true;
          const pe = p.ev;
          row.qr_opened = 1;
          row.handover_ms = p.first - q;
          row.total_steps = Math.max(0, ...pe.map((x) => x.total_steps || 0)) || "";
          row.expected_ms = pe.find((x) => x.expected_ms)?.expected_ms ?? "";
          row.completed_steps = new Set(pe.filter((x) => x.event === "step_completed").map((x) => x.step_id)).size;
          row.backtracking = pe.filter((x) => x.event === "step_back").length;
          const arr = pe.find((x) => x.event === "arrival_confirmed");
          const start = pe.find((x) => x.event === "route_started") || pe.find((x) => x.event === "step_viewed");
          if (arr) {
            row.arrived = 1;
            if (start) row.navigation_ms = t(arr) - t(start);
          } else {
            const v = pe.filter((x) => x.event === "step_viewed").pop();
            row.abandonment_step = v ? v.step_id : 0;
          }
          row.ease = pe.filter((x) => x.event === "route_rated").pop()?.rating ?? "";
        }
      }
      out.push(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v ?? "")])));
      n++;
    }
    return out;
  }

  purgeAll() { this.sql.exec("DELETE FROM events"); }
}

function same(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    const store = env.STORE.get(env.STORE.idFromName("main"));

    if (u.pathname === "/api/event") {
      if (req.method !== "POST") return json({ error: "POST only" }, 405);
      let b;
      try {
        const raw = await req.text();
        if (raw.length > 2000) return json({ error: "too large" }, 413);
        b = JSON.parse(raw);
      } catch { return json({ error: "bad json" }, 400); }
      if (!b || !EVENTS.has(b.event) || !/^[A-Za-z0-9_-]{8,64}$/.test(b.session_id || "")) return json({ error: "invalid event" }, 400);
      await store.add({
        session_id: b.session_id, device: b.device === "phone" ? "phone" : "kiosk", event: b.event,
        step_id: int(b.step_id), destination: txt(b.destination), language: txt(b.language, 8), route_id: txt(b.route_id),
        total_steps: int(b.total_steps), expected_ms: int(b.expected_ms), rating: int(b.rating),
        kiosk_id: int(b.kiosk_id), version: txt(b.version, 24),
      });
      return new Response(null, { status: 204 });
    }

    // Everything below is for the owner: protected by the DASH_KEY secret.
    if (!env.DASH_KEY) return json({ error: "DASH_KEY secret is not set on this Worker" }, 503);
    const key = req.headers.get("x-key") || u.searchParams.get("key");
    if (!same(key, env.DASH_KEY)) return json({ error: "unauthorized" }, 401);

    if (u.pathname === "/api/sessions") return json({ generated: new Date().toISOString(), events: await store.count(), sessions: await store.sessions() });
    if (u.pathname === "/api/export.csv") {
      const s = await store.sessions();
      const cols = s.length ? Object.keys(s[0]) : [];
      const csv = [cols.join(","), ...s.map((r) => cols.map((c) => `"${String(r[c]).replace(/"/g, '""')}"`).join(","))].join("\n");
      return new Response(csv, { headers: { "content-type": "text/csv", "content-disposition": "attachment; filename=srh-wayfinder-sessions.csv" } });
    }
    return json({ error: "not found" }, 404);
  },
};
