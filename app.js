"use strict";
// Valence en direct : les bus Citéa sur une carte 3D.
// Positions GPS (GTFS-RT) quand le bus en envoie, sinon position estimée d'après les horaires et les retards.

const VP_URL = "https://proxy.transport.data.gouv.fr/resource/citea-valence-gtfs-rt-vehicle-position";
const TU_URL = "https://proxy.transport.data.gouv.fr/resource/citea-valence-gtfs-rt-trip-update";
const GBFS = "https://valence.publicbikesystem.net/customer/gbfs/v2/en/";
const THEME = localStorage.getItem("vd-theme"); // null = suivre le système
const DARK = THEME ? THEME === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
const STYLE = "https://tiles.openfreemap.org/styles/" + (DARK ? "dark" : "liberty");
// Le thème choisi l'emporte sur celui du système : on réécrit les règles @media de la feuille.
(function applyTheme() {
  document.documentElement.style.colorScheme = DARK ? "dark" : "light";
  if (!THEME) return;
  for (const sh of document.styleSheets) {
    let rules; try { rules = sh.cssRules; } catch { continue; }
    for (const r of rules) if (r.media && /prefers-color-scheme:\s*dark/.test(r.media.mediaText)) r.media.mediaText = DARK ? "all" : "not all";
  }
})();
const VP_EVERY = 15000, TU_EVERY = 30000, BIKE_EVERY = 60000;
const GPS_STALE = 300; // s : au-delà, la position GPS n'est plus crue
const BUS_L = 25, BUS_W = 6.2, BUS_H = 7.2; // bus de 12 m grossi ~2× pour rester lisible

// ---------- Protobuf GTFS-RT, décodé à la main ----------
class Pb {
  constructor(b, p = 0, end = b.length) { this.b = b; this.p = p; this.end = end; }
  more() { return this.p < this.end; }
  bytes() { const s = this.p; while (this.b[this.p++] & 0x80); return [s, this.p]; }
  varint() { const [s, e] = this.bytes(); let v = 0, k = 1; for (let i = s; i < e; i++) { v += (this.b[i] & 0x7f) * k; k *= 128; } return v; }
  int32() { const [s, e] = this.bytes(); let v = 0; for (let i = s; i < e && i < s + 5; i++) v |= (this.b[i] & 0x7f) << (7 * (i - s)); return v | 0; }
  f32() { const v = new DataView(this.b.buffer, this.b.byteOffset + this.p, 4).getFloat32(0, true); this.p += 4; return v; }
  sub() { const n = this.varint(); const r = new Pb(this.b, this.p, this.p + n); this.p += n; return r; }
  str() { const n = this.varint(); const s = new TextDecoder().decode(this.b.subarray(this.p, this.p + n)); this.p += n; return s; }
  skip(wt) { if (wt === 0) this.bytes(); else if (wt === 1) this.p += 8; else if (wt === 2) { const n = this.varint(); this.p += n; } else if (wt === 5) this.p += 4; else this.p = this.end; }
  *fields() { while (this.more()) { const t = this.varint(); yield [Math.floor(t / 8), t & 7]; } }
}
function* entities(buf) {
  const msg = new Pb(buf);
  for (const [f, wt] of msg.fields()) { if (f === 2 && wt === 2) yield msg.sub(); else msg.skip(wt); }
}
function parseTripUpdates(buf) {
  const out = new Map();
  for (const ent of entities(buf)) {
    for (const [f, wt] of ent.fields()) {
      if (!(f === 3 && wt === 2)) { ent.skip(wt); continue; }
      const tu = ent.sub();
      let trip = null, canceled = false, tripDelay = null; const stus = [];
      for (const [g, w] of tu.fields()) {
        if (g === 1 && w === 2) {
          const td = tu.sub();
          for (const [h, x] of td.fields()) {
            if (h === 1 && x === 2) trip = td.str();
            else if (h === 4 && x === 0) canceled = td.varint() === 3;
            else td.skip(x);
          }
        } else if (g === 2 && w === 2) {
          const p = tu.sub();
          const s = { seq: -1, stop: "", time: -1, delay: null, skipped: false };
          for (const [h, x] of p.fields()) {
            if (h === 1 && x === 0) s.seq = p.varint();
            else if (h === 4 && x === 2) s.stop = p.str();
            else if (h === 5 && x === 0) s.skipped = p.varint() === 1;
            else if ((h === 2 || h === 3) && x === 2) {
              const ev = p.sub();
              for (const [k, y] of ev.fields()) {
                if (k === 1 && y === 0) { if (h === 3 || s.delay === null) s.delay = ev.int32(); else ev.int32(); }
                else if (k === 2 && y === 0) { const t = ev.varint(); if (h === 3 || s.time < 0) s.time = t; }
                else ev.skip(y);
              }
            } else p.skip(x);
          }
          stus.push(s);
        } else if (g === 5 && w === 0) tripDelay = tu.int32();
        else tu.skip(w);
      }
      if (trip) out.set(trip, { canceled, tripDelay, stus });
    }
  }
  return out;
}
function parseVehicles(buf) {
  const out = [];
  for (const ent of entities(buf)) {
    for (const [f, wt] of ent.fields()) {
      if (!(f === 4 && wt === 2)) { ent.skip(wt); continue; }
      const p = ent.sub();
      const v = { trip: "", route: "", id: "", label: "", lat: 0, lon: 0, bearing: -1, ts: 0 };
      for (const [g, w] of p.fields()) {
        if (g === 1 && w === 2) {
          const td = p.sub();
          for (const [h, x] of td.fields()) { if (h === 1 && x === 2) v.trip = td.str(); else if (h === 5 && x === 2) v.route = td.str(); else td.skip(x); }
        } else if (g === 2 && w === 2) {
          const ps = p.sub();
          for (const [h, x] of ps.fields()) {
            if (x === 5 && h === 1) v.lat = ps.f32(); else if (x === 5 && h === 2) v.lon = ps.f32();
            else if (x === 5 && h === 3) v.bearing = ps.f32(); else ps.skip(x);
          }
        } else if (g === 5 && w === 0) v.ts = p.varint();
        else if (g === 8 && w === 2) {
          const vd = p.sub();
          for (const [h, x] of vd.fields()) { if (h === 1 && x === 2) v.id = vd.str(); else if (h === 2 && x === 2) v.label = vd.str(); else vd.skip(x); }
        } else p.skip(w);
      }
      if (v.lat && v.lon) out.push(v);
    }
  }
  return out;
}
async function getBytes(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return new Uint8Array(await r.arrayBuffer());
}

// ---------- Heure de Paris ----------
// ?heure=8:15 : rejoue la journée à cette heure (essai de nuit ; le GPS est alors ignoré).
let SHIFT = 0;
const clockNow = () => Date.now() + SHIFT;
const fmtParts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
function paris(ms = clockNow()) {
  const o = {};
  for (const p of fmtParts.formatToParts(new Date(ms))) o[p.type] = +p.value;
  const asUtc = Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute, o.second);
  const off = Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000) * 60000;
  const midnight = Date.UTC(o.year, o.month - 1, o.day) - off; // ms
  return { y: o.year, m: o.month, d: o.day, ymd: o.year * 10000 + o.month * 100 + o.day, midnight, secs: (ms - midnight) / 1000 };
}
const hhmm = (s) => { s = Math.round(s / 60); const h = Math.floor(s / 60) % 24, m = s % 60; return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0"); };

// ---------- Géométrie ----------
const M = 111320;
const cosLat = Math.cos(44.93 * Math.PI / 180);
function pointAt(shape, dist) {
  if (dist <= shape[0][2]) return seg(shape, 0, 0);
  const n = shape.length;
  if (dist >= shape[n - 1][2]) return seg(shape, n - 2, 1);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (shape[mid][2] <= dist) lo = mid; else hi = mid; }
  const a = shape[lo], b = shape[hi];
  return seg(shape, lo, b[2] > a[2] ? (dist - a[2]) / (b[2] - a[2]) : 0);
}
function seg(shape, i, t) {
  const a = shape[i], b = shape[Math.min(i + 1, shape.length - 1)];
  const lat = a[0] + (b[0] - a[0]) * t, lon = a[1] + (b[1] - a[1]) * t;
  let k = i;
  while (k < shape.length - 1 && shape[k][0] === shape[k + 1][0] && shape[k][1] === shape[k + 1][1]) k++;
  const c = shape[k], e = shape[Math.min(k + 1, shape.length - 1)];
  const bearing = Math.atan2((e[1] - c[1]) * cosLat, e[0] - c[0]) * 180 / Math.PI;
  return [lon, lat, bearing];
}
/** Distance le long du tracé du point le plus proche du GPS, en préférant les points proches de `expect`. */
function project(shape, lat, lon, expect) {
  let best = Infinity, bestD = 0;
  const py = lat * M, px = lon * M * cosLat;
  for (let i = 0; i < shape.length - 1; i++) {
    const a = shape[i], b = shape[i + 1];
    const ay = a[0] * M, ax = a[1] * M * cosLat, by = b[0] * M, bx = b[1] * M * cosLat;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    const g = Math.hypot(ax + dx * t - px, ay + dy * t - py);
    const d = a[2] + (b[2] - a[2]) * t;
    const score = g + (expect == null ? 0 : Math.abs(d - expect) * 0.02);
    if (score < best) { best = score; bestD = d; }
  }
  return { d: bestD, off: best };
}
// Bus en 3D : un empilement de pièces extrudées (caisse arrondie, vitres, portes, pare-brise, girouette, phares).
// Même principe que les rames de ScanCities. Échelle grossie ~2× pour rester lisible sur la carte.
const GREY = [154, 158, 166];
function hexRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function mix(h, rgb, a) { const c = hexRgb(h); return "#" + c.map((v, i) => Math.round(v * (1 - a) + rgb[i] * a).toString(16).padStart(2, "0")).join(""); }
function busMesh(out, k, lon, lat, brg, col, est) {
  const L = BUS_L, W = BUS_W, H = BUS_H, h = L / 2, w = W / 2;
  const br = brg * Math.PI / 180, fx = Math.sin(br), fy = Math.cos(br), rx = Math.cos(br), ry = -Math.sin(br);
  const kx = 1 / (M * cosLat), ky = 1 / M;
  const P = (x, y) => [lon + (fx * x + rx * y) * kx, lat + (fy * x + ry * y) * ky];
  const box = (x0, x1, y0, y1) => [P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1), P(x0, y0)];
  const round = (x0, x1, y0, y1, rf, rr) => {
    const r = [];
    for (const [cx, cy, rad, a0] of [[x1 - rf, y0 + rf, rf, -90], [x1 - rf, y1 - rf, rf, 0], [x0 + rr, y1 - rr, rr, 90], [x0 + rr, y0 + rr, rr, 180]])
      for (let i = 0; i <= 4; i++) { const a = (a0 + 22.5 * i) * Math.PI / 180; r.push(P(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad)); }
    r.push(r[0]); return r;
  };
  const add = (ring, c, z0, z1) => out.push({ type: "Feature", properties: { k, c, b: z0, h: z1 }, geometry: { type: "Polygon", coordinates: [ring] } });
  const tone = (c) => (est ? mix(c, GREY, 0.5) : c);
  const body = tone(col), dark = tone("#1d2026"), glass = est ? "#5b6170" : "#1c2230", door = tone(mix(col, [29, 32, 38], 0.4));
  // ombre au sol (couche plate à part)
  out.push({ type: "Feature", properties: { k, o: 1 }, geometry: { type: "Polygon", coordinates: [round(-h - 0.8, h + 0.8, -w - 0.8, w + 0.8, 2, 1.6)] } });
  // roues
  for (const x of [h - 6, -h + 6.6]) add(box(x - 1.7, x + 1.7, -w - 0.12, w + 0.12), dark, 0, 1.9);
  add(round(-h + 0.3, h - 0.3, -w + 0.2, w - 0.2, 1, 0.8), dark, 0.5, 1.3);              // bas de caisse
  add(round(-h, h, -w, w, 1.2, 0.9), body, 1.2, H * 0.95);                               // caisse
  add(round(-h + 0.5, h - 0.5, -w + 0.45, w - 0.45, 0.8, 0.6), tone(mix(col, [255, 255, 255], 0.45)), H * 0.95, H); // toit
  add(box(-h + 5, -h + 11, -w * 0.55, w * 0.55), tone("#c3c8d0"), H, H + 0.75);          // clim
  add(box(h - 7, h - 4.5, -w * 0.4, w * 0.4), tone("#c3c8d0"), H, H + 0.4);
  // portes côté droit (y > 0) : avant, milieu, arrière
  const doors = [[h - 4.3, h - 2.1], [-1.3, 1.3], [-h + 1.6, -h + 3.9]];
  for (const [x0, x1] of doors) {
    add(box(x0, x1, w - 0.05, w + 0.12), door, 0.7, H * 0.88);
    const m = (x0 + x1) / 2;
    add(box(x0 + 0.2, m - 0.06, w + 0.1, w + 0.18), glass, H * 0.2, H * 0.84);
    add(box(m + 0.06, x1 - 0.2, w + 0.1, w + 0.18), glass, H * 0.2, H * 0.84);
  }
  // vitres latérales, montants couleur caisse entre chaque
  for (const side of [-1, 1]) {
    const y0 = side > 0 ? w - 0.04 : -w - 0.12, y1 = side > 0 ? w + 0.12 : -w + 0.04;
    let x = -h + 0.9;
    while (x < h - 2.3) {
      let x1 = Math.min(x + 2.9, h - 2.2);
      const hit = side > 0 && doors.find(([a, b]) => x1 > a - 0.3 && x < b + 0.3);
      if (hit) { if (hit[0] - 0.35 - x > 0.8) add(box(x, hit[0] - 0.35, y0, y1), glass, H * 0.5, H * 0.88); x = hit[1] + 0.35; continue; }
      if (x1 - x > 0.8) add(box(x, x1, y0, y1), glass, H * 0.5, H * 0.88);
      x = x1 + 0.4;
    }
  }
  // avant : pare-brise, girouette, phares, pare-chocs
  add(box(h - 0.25, h + 0.1, -w + 0.55, w - 0.55), glass, H * 0.3, H * 0.86);
  add(box(h - 0.25, h + 0.12, -w + 0.9, w - 0.9), "#101114", H * 0.865, H * 0.94);
  if (!est) add(box(h, h + 0.16, -w + 1.5, w - 1.5), "#ffb020", H * 0.885, H * 0.92);
  for (const s of [-1, 1]) add(box(h - 0.2, h + 0.18, s > 0 ? w - 1.5 : -w + 0.5, s > 0 ? w - 0.5 : -w + 1.5), est ? "#d9d9d9" : "#fff4d6", H * 0.17, H * 0.25);
  add(box(h - 0.3, h + 0.2, -w + 0.4, w - 0.4), dark, 0.6, 1.4);
  // arrière : lunette, feux, pare-chocs
  add(box(-h - 0.12, -h + 0.25, -w + 0.9, w - 0.9), glass, H * 0.55, H * 0.86);
  for (const s of [-1, 1]) add(box(-h - 0.16, -h + 0.2, s > 0 ? w - 0.9 : -w + 0.3, s > 0 ? w - 0.3 : -w + 0.9), est ? "#9a6b6b" : "#e0322b", H * 0.22, H * 0.45);
  add(box(-h - 0.2, -h + 0.3, -w + 0.4, w - 0.4), dark, 0.6, 1.4);
}

// ---------- Données ----------
let B = null;                 // base.json
const dayCache = new Map();   // service → courses
let day = null;               // { ymd, midnight, trips: [], byId: Map, byStop: Map }
let tus = new Map(), tuAt = 0;
let vps = [], vpAt = 0, vpOk = false;
let hidden = new Set(JSON.parse(localStorage.getItem("vd-hidden") || "null") || []);
let bikes = null, bikesOn = false, bikesAt = 0;
let selected = null, follow = false;
const shown = new Map();      // clé véhicule → distance affichée (lissage)
let map, me = null;

function services(ymd) {
  const y = Math.floor(ymd / 10000), m = Math.floor(ymd / 100) % 100, d = ymd % 100;
  const monday0 = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  const s = new Set();
  for (const [sid, days, a, b] of B.weekly) if (ymd >= a && ymd <= b && days[monday0] === "1") s.add(sid);
  for (const sid of B.added[ymd] || []) s.add(sid);
  for (const sid of B.removed[ymd] || []) s.delete(sid);
  return s;
}
async function loadDay(p) {
  const trips = [];
  for (const sid of services(p.ymd)) {
    if (!dayCache.has(sid)) dayCache.set(sid, await (await fetch("data/jours/" + encodeURIComponent(sid) + ".json")).json());
    for (const [short, r, pat, tim, t0, h] of dayCache.get(sid)) {
      const tm = B.timings[tim];
      trips.push({ id: short[0] === "=" ? short.slice(1) : sid + short, r, pat, tm, t0, h, end: t0 + tm[tm.length - 2] });
    }
  }
  const byId = new Map(trips.map((t) => [t.id, t]));
  const byStop = new Map();
  for (const t of trips) {
    const st = B.patterns[t.pat][1];
    for (let k = 0; k < st.length - 1; k++) {
      let l = byStop.get(st[k]); if (!l) byStop.set(st[k], (l = []));
      l.push([t, k]);
    }
  }
  day = { ymd: p.ymd, midnight: p.midnight, trips, byId, byStop };
}

/** Retard (s) de la course à partir de l'arrêt n° k, d'après les TripUpdates. null = inconnu. */
function delayOf(t, k) {
  const u = tus.get(t.id);
  if (!u || !u.stus.length) return u && u.tripDelay != null ? u.tripDelay : null;
  const pat = B.patterns[t.pat], ids = pat[1];
  let pick = null, last = null;
  for (const s of u.stus) {
    let idx = s.seq > 0 ? s.seq - 1 : -1;
    if (s.stop) { const j = ids.findIndex((x, i) => B.stops[x][3] === s.stop && i >= (idx < 0 ? 0 : Math.max(0, idx - 3))); if (j >= 0) idx = j; }
    if (idx < 0) continue;
    const d = s.delay != null ? s.delay : s.time > 0 ? s.time - (day.midnight / 1000 + t.t0 + t.tm[idx * 2 + 1]) : null;
    if (d == null) continue;
    if (idx >= k && (!pick || idx < pick.idx)) pick = { idx, d };
    if (!last || idx > last.idx) last = { idx, d };
  }
  return pick ? pick.d : last ? last.d : u.tripDelay;
}
function canceled(t) { const u = tus.get(t.id); return !!(u && u.canceled); }

/** Distance le long du tracé à l'heure théorique tt (s depuis minuit) ; null si la course ne roule pas. */
function distAt(t, tt) {
  const D = B.patterns[t.pat][2], A = t.tm, n = D.length;
  const x = tt - t.t0;
  if (x < A[1] - 60 || x > A[(n - 1) * 2] + 30) return null;
  if (x <= A[1]) return { d: D[0], k: 0 };
  for (let i = 0; i < n - 1; i++) {
    const dep = A[i * 2 + 1], arr = A[(i + 1) * 2];
    if (x <= dep) return { d: D[i], k: i };
    if (x < arr) return { d: D[i] + (D[i + 1] - D[i]) * (x - dep) / (arr - dep), k: i };
  }
  return { d: D[n - 1], k: n - 1 };
}
/** Heure théorique (s depuis minuit) où la course passe à la distance d. */
function timeAt(t, d) {
  const D = B.patterns[t.pat][2], A = t.tm, n = D.length;
  if (d <= D[0]) return t.t0 + A[1];
  for (let i = 0; i < n - 1; i++) {
    if (d <= D[i + 1]) {
      const dep = A[i * 2 + 1], arr = A[(i + 1) * 2];
      return t.t0 + (D[i + 1] > D[i] ? dep + (arr - dep) * (d - D[i]) / (D[i + 1] - D[i]) : dep);
    }
  }
  return t.t0 + A[(n - 1) * 2];
}

// ---------- Calcul des véhicules ----------
const gpsTrip = new Map(); // trip id → { delay, ts, vp }
function ingestVehicles(now) {
  gpsTrip.clear();
  for (const v of vps) {
    if (now / 1000 - v.ts > GPS_STALE) continue;
    const t = day && day.byId.get(v.trip);
    if (!t) continue;
    const shape = B.shapes[B.patterns[t.pat][0]];
    const tsSec = v.ts - day.midnight / 1000;
    const dl = delayOf(t, 0);
    const exp = distAt(t, tsSec - (dl || 0));
    const pr = project(shape, v.lat, v.lon, exp ? exp.d : null);
    if (pr.off > 250) continue; // pas sur son tracé : on laisse le GPS brut
    let delay = tsSec - timeAt(t, pr.d);
    // À l'arrêt pendant un battement : garder le retard annoncé s'il est cohérent
    if (dl != null && Math.abs(dl - delay) < 90) delay = dl;
    gpsTrip.set(t.id, { delay, ts: v.ts, vp: v, d: pr.d });
  }
}
function vehicles(now) {
  const out = [];
  if (!day) return out;
  const secs = (now - day.midnight) / 1000;
  const used = new Set();
  for (const t of day.trips) {
    if (secs < t.t0 - 120 || secs > t.end + 1800) continue;
    if (hidden.has(t.r) || canceled(t)) continue;
    const g = gpsTrip.get(t.id);
    let delay = g ? g.delay : delayOf(t, 0);
    if (!g && delay != null) {
      const pos = distAt(t, secs - delay);
      if (pos) delay = delayOf(t, pos.k + 1) ?? delay;
    }
    const pos = distAt(t, secs - (delay || 0));
    if (!pos) continue;
    if (g) used.add(g.vp.id);
    out.push({ key: t.id, t, d: pos.d, k: pos.k, delay, gps: !!g, vp: g && g.vp });
  }
  // GPS sans course connue : position brute
  for (const v of vps) {
    if (used.has(v.id) || now / 1000 - v.ts > GPS_STALE) continue;
    if (day.byId.has(v.trip) && gpsTrip.has(v.trip)) continue;
    const ri = B.routeById[v.route];
    if (ri != null && hidden.has(ri)) continue;
    if (day.byId.has(v.trip)) continue; // course connue mais hors tracé : déjà estimée plus haut
    out.push({ key: "v" + v.id, raw: true, r: ri, lon: v.lon, lat: v.lat, bearing: v.bearing, gps: true, vp: v });
  }
  return out;
}

// ---------- Carte ----------
const empty = () => ({ type: "FeatureCollection", features: [] });
function routeColor(r) { return r == null ? "#8e8e93" : "#" + B.routes[r][1]; }
function routeText(r) { return r == null ? "#ffffff" : "#" + B.routes[r][2]; }
function routeName(r) { return r == null ? "?" : B.routes[r][0] || "·"; }

function initMap() {
  map = new maplibregl.Map({
    container: "map", style: STYLE, center: [4.8925, 44.9330], zoom: 13.4, pitch: 0, bearing: 0,
    maxPitch: 75, attributionControl: { compact: true }, hash: false,
    // Qualité : bords lissés (bâtiments et bus 3D) et rendu au moins en 1,5× même sur un écran standard.
    antialias: true, pixelRatio: Math.min(3, Math.max(devicePixelRatio || 1, 1.5)),
  });
  map.on("load", () => {
    baseLayers = map.getStyle().layers.map((l) => ({ id: l.id, type: l.type }));
    map.setLight({ anchor: "viewport", color: "#ffffff", intensity: 0.38, position: [1.25, 205, 35] });
    // Vue satellite : orthophotos IGN (Géoplateforme, licence ouverte, ~20 cm en France) + relief (terrain AWS).
    map.addSource("ortho", { type: "raster", tileSize: 256, maxzoom: 19,
      tiles: ["https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/jpeg&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}"],
      attribution: '<a href="https://geoservices.ign.fr/" target="_blank">© IGN</a>' });
    map.addSource("relief", { type: "raster-dem", encoding: "terrarium", tileSize: 256, maxzoom: 14,
      tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
      attribution: '<a href="https://registry.opendata.aws/terrain-tiles/" target="_blank">Relief Mapzen</a>' });
    const afterBg = baseLayers.find((l) => l.type !== "background");
    map.addLayer({ id: "ortho", type: "raster", source: "ortho", layout: { visibility: "none" },
      paint: { "raster-fade-duration": 200, "raster-contrast": 0.08, "raster-saturation": 0.05 } }, afterBg && afterBg.id);
    map.setSky(DARK ? { "sky-color": "#0b1020", "horizon-color": "#26304a", "fog-color": "#151a26", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.4 }
      : { "sky-color": "#8cc3f2", "horizon-color": "#dfeefb", "fog-color": "#eef3f8", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.7, "fog-ground-blend": 0.5 });
    const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol");
    const before = firstSymbol && firstSymbol.id;
    if (map.getLayer("building-3d")) map.setLayoutProperty("building-3d", "visibility", "none");
    if (map.getLayer("building")) map.setPaintProperty("building", "fill-opacity", ["interpolate", ["linear"], ["zoom"], 13, 1, 14.5, 0]);
    map.addLayer({
      id: "bati-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 13,
      paint: {
        "fill-extrusion-color": DARK ? "#2a2a2d" : "#e4e4e9",
        "fill-extrusion-height": ["coalesce", ["get", "render_height"], 8],
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 13, 0, 14, DARK ? 0.9 : 0.85],
        "fill-extrusion-vertical-gradient": true,
      },
    }, before);
    map.addLayer({
      id: "bati-sat", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building", minzoom: 13, layout: { visibility: "none" },
      paint: {
        "fill-extrusion-color": ["interpolate", ["linear"], ["coalesce", ["get", "render_height"], 8], 4, "#d6cdbd", 30, "#ece6db"],
        "fill-extrusion-height": ["coalesce", ["get", "render_height"], 8],
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 13, 0, 14, 0.82],
        "fill-extrusion-vertical-gradient": true,
      },
    }, before);

    map.addSource("lignes", { type: "geojson", data: linesGeo() });
    map.addLayer({ id: "lignes", type: "line", source: "lignes", layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": ["get", "c"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2, 13, 4, 16, 7, 18, 10], "line-opacity": 0.75 } });
    map.addLayer({ id: "ligne-sel", type: "line", source: "lignes", filter: ["==", ["get", "s"], -1], layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": ["get", "c"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 4, 13, 7, 16, 11, 18, 14], "line-opacity": 1 } });

    map.addSource("arrets", { type: "geojson", data: stopsGeo() });
    map.addLayer({ id: "arrets", type: "circle", source: "arrets", minzoom: 12.5,
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 12.5, 2, 14, 3.5, 17, 7], "circle-color": DARK ? "#1c1c1e" : "#ffffff",
        "circle-stroke-color": DARK ? "#8e8e93" : "#3a3a3c", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 12.5, 1, 16, 2], "circle-pitch-alignment": "map" } });
    map.addLayer({ id: "arrets-nom", type: "symbol", source: "arrets", minzoom: 16,
      layout: { "text-field": ["get", "n"], "text-font": ["Noto Sans Regular"], "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top", "text-optional": true },
      paint: { "text-color": DARK ? "#d1d1d6" : "#3a3a3c", "text-halo-color": DARK ? "#000" : "#fff", "text-halo-width": 1.4 } });

    map.addSource("velos", { type: "geojson", data: empty() });
    map.addLayer({ id: "velos", type: "circle", source: "velos",
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 5, 16, 12], "circle-color": "#34c759", "circle-stroke-color": "#fff", "circle-stroke-width": 2,
        "circle-opacity": ["case", [">", ["get", "b"], 0], 1, 0.45] } });
    map.addLayer({ id: "velos-n", type: "symbol", source: "velos", minzoom: 13.5,
      layout: { "text-field": ["to-string", ["get", "b"]], "text-font": ["Noto Sans Bold"], "text-size": 11, "text-allow-overlap": true },
      paint: { "text-color": "#ffffff" } });

    map.addSource("bus", { type: "geojson", data: empty() });
    map.addSource("bus3d", { type: "geojson", data: empty() });
    map.addSource("busnom", { type: "geojson", data: empty() });
    map.addLayer({ id: "bus-halo", type: "circle", source: "bus", filter: ["==", ["get", "sel"], 1],
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 13, 17, 26], "circle-color": ["get", "c"], "circle-opacity": 0.22, "circle-pitch-alignment": "map" } });
    map.addLayer({ id: "bus-ombre", type: "fill", source: "bus3d", minzoom: 15, filter: ["==", ["get", "o"], 1],
      paint: { "fill-color": "#000000", "fill-opacity": DARK ? 0.35 : 0.16, "fill-antialias": false } });
    map.addLayer({ id: "bus-3d", type: "fill-extrusion", source: "bus3d", minzoom: 15, filter: ["!=", ["get", "o"], 1],
      paint: { "fill-extrusion-color": ["get", "c"], "fill-extrusion-height": ["get", "h"], "fill-extrusion-base": ["get", "b"],
        "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 15, 0, 15.4, 1], "fill-extrusion-vertical-gradient": false } });
    map.on("styleimagemissing", (e) => { if (e.id.startsWith("cap-")) map.addImage(e.id, capsule("#" + e.id.slice(4)), { pixelRatio: 3 }); });
    map.addLayer({ id: "bus-cap", type: "symbol", source: "bus", maxzoom: 15.4,
      layout: { "icon-image": ["concat", "cap-", ["get", "cc"]], "icon-rotate": ["-", ["get", "brg"], 90], "icon-rotation-alignment": "map", "icon-pitch-alignment": "map",
        "icon-allow-overlap": true, "icon-ignore-placement": true, "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.55, 13, 0.95, 15, 1.25],
        "symbol-sort-key": ["get", "g"] },
      paint: { "icon-opacity": ["interpolate", ["linear"], ["zoom"], 14.9, ["case", ["==", ["get", "g"], 1], 1, 0.7], 15.4, 0] } });
    map.addLayer({ id: "bus-nom", type: "symbol", source: "busnom", minzoom: 14.8,
      layout: { "text-field": ["get", "n"], "text-font": ["Noto Sans Bold"], "text-size": ["interpolate", ["linear"], ["zoom"], 12.5, 9, 17, 13],
        "text-allow-overlap": true, "text-ignore-placement": true, "text-offset": [0, -2.4] },
      paint: { "text-color": DARK ? "#ffffff" : "#1c1c1e", "text-halo-color": DARK ? "#000000" : "#ffffff", "text-halo-width": 1.4 } });

    for (const id of ["bus-cap", "bus-3d", "bus-nom"]) {
      map.on("click", id, (e) => { e.preventDefault(); if (!cab) openBus(e.features[0].properties.k); });
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
    map.on("click", "velos", (e) => { if (cab || e.defaultPrevented) return; e.preventDefault(); openBike(e.features[0].properties.i); });
    map.on("click", "arrets", (e) => { if (cab || e.defaultPrevented) return; e.preventDefault(); openStop(e.features[0].properties.i); });
    for (const id of ["velos", "arrets"]) {
      map.on("mouseenter", id, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", id, () => (map.getCanvas().style.cursor = ""));
    }
    map.on("click", (e) => { if (!cab && !e.defaultPrevented && !e.originalEvent.defaultPrevented) closeSheet(); });
    map.on("dragstart", () => { if (follow) { follow = false; refreshSheet(); } });
    const qs = new URLSearchParams(location.search).get("sat"); // ?sat=1 pour ouvrir directement en satellite
    setSat(qs != null ? qs === "1" : localStorage.getItem("vd-sat") === "1");
    if (qs === "1" && !is3d) document.getElementById("btn3d").click();
    requestAnimationFrame(frame);
  });
}

// ---------- Vue satellite ----------
// Photo aérienne IGN sous la carte, fonds du style masqués, noms en blanc, bâtiments 3D crème, relief.
let baseLayers = [], sat = false;
const satSaved = {};
function applyTerrain() {
  if (!map.getSource("relief")) return;
  map.setTerrain(sat && !cab ? { source: "relief", exaggeration: 1.25 } : null);
}
function setSat(on) {
  sat = on;
  localStorage.setItem("vd-sat", on ? "1" : "0");
  const b = document.getElementById("btnSat");
  if (b) b.setAttribute("aria-pressed", String(on));
  document.body.classList.toggle("is-sat", on);
  map.setLayoutProperty("ortho", "visibility", on ? "visible" : "none");
  for (const l of baseLayers) {
    if (!map.getLayer(l.id)) continue;
    if (l.type === "fill" || l.type === "line" || l.type === "fill-extrusion" || l.type === "hillshade") {
      if (on) { if (!(l.id in satSaved)) satSaved[l.id] = map.getLayoutProperty(l.id, "visibility") || "visible"; map.setLayoutProperty(l.id, "visibility", "none"); }
      else if (l.id in satSaved) map.setLayoutProperty(l.id, "visibility", satSaved[l.id]);
    } else if (l.type === "symbol") {
      const k = l.id + "|txt";
      if (!(k in satSaved)) satSaved[k] = [map.getPaintProperty(l.id, "text-color"), map.getPaintProperty(l.id, "text-halo-color"), map.getPaintProperty(l.id, "text-halo-width")];
      const [c, hc, hw] = satSaved[k];
      map.setPaintProperty(l.id, "text-color", on ? "#ffffff" : c);
      map.setPaintProperty(l.id, "text-halo-color", on ? "rgba(0,0,0,0.75)" : hc);
      map.setPaintProperty(l.id, "text-halo-width", on ? 1.3 : hw);
    }
  }
  // Bâtiments : calque gris sur la carte, calque couleur pierre sur la photo (changer la couleur d'un seul
  // calque laisse les tuiles déjà chargées dans l'ancienne teinte).
  map.setLayoutProperty("bati-3d", "visibility", on ? "none" : "visible");
  map.setLayoutProperty("bati-sat", "visibility", on ? "visible" : "none");
  map.setPaintProperty("lignes", "line-opacity", on ? 0.9 : 0.75);
  map.setPaintProperty("arrets", "circle-color", on ? "#ffffff" : (DARK ? "#1c1c1e" : "#ffffff"));
  map.setPaintProperty("arrets-nom", "text-color", on ? "#ffffff" : (DARK ? "#d1d1d6" : "#3a3a3c"));
  map.setPaintProperty("arrets-nom", "text-halo-color", on ? "rgba(0,0,0,0.75)" : (DARK ? "#000" : "#fff"));
  map.setPaintProperty("bus-nom", "text-color", on ? "#ffffff" : (DARK ? "#ffffff" : "#1c1c1e"));
  map.setPaintProperty("bus-nom", "text-halo-color", on ? "rgba(0,0,0,0.8)" : (DARK ? "#000000" : "#ffffff"));
  map.setSky(on ? { "sky-color": "#7fb2e5", "horizon-color": "#d8e6f2", "fog-color": "#dfe7ee", "sky-horizon-blend": 0.5, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.6 }
    : DARK ? { "sky-color": "#0b1020", "horizon-color": "#26304a", "fog-color": "#151a26", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.6, "fog-ground-blend": 0.4 }
    : { "sky-color": "#8cc3f2", "horizon-color": "#dfeefb", "fog-color": "#eef3f8", "sky-horizon-blend": 0.6, "horizon-fog-blend": 0.7, "fog-ground-blend": 0.5 });
  applyTerrain();
}

// Capsule à la couleur de la ligne, bord blanc, petit nez vers l'avant (vers la droite : l'icône est tournée de cap − 90°).
function capsule(col) {
  const Q = 3 / 2, W = 52, H = 26, c = document.createElement("canvas"); c.width = W * Q; c.height = H * Q; // dessinée en 3× (avant 2×)
  const g = c.getContext("2d"), r = 9, x = 3, y = 3, w = W - 6, h = H - 6;
  g.scale(Q, Q);
  g.shadowColor = "rgba(0,0,0,.35)"; g.shadowBlur = 3; g.shadowOffsetY = 1;
  g.beginPath(); g.roundRect(x, y, w, h, r); g.fillStyle = col; g.fill();
  g.shadowColor = "transparent"; g.lineWidth = 2.5; g.strokeStyle = "#ffffff"; g.stroke();
  g.fillStyle = "rgba(255,255,255,.9)"; g.beginPath(); g.moveTo(x + w - 11, y + 6); g.lineTo(x + w - 4, H / 2); g.lineTo(x + w - 11, y + h - 6); g.closePath(); g.fill();
  return g.getImageData(0, 0, W * Q, H * Q);
}

function linesGeo() {
  const fs = [];
  B.shapes.forEach((sh, i) => {
    const r = B.shapeRoute[i];
    if (r == null) return;
    fs.push({ type: "Feature", properties: { c: routeColor(r), r, s: i, k: B.routes[r][3] },
      geometry: { type: "LineString", coordinates: sh.map((p) => [p[1], p[0]]) } });
  });
  // Scolaires dessous, lignes principales dessus
  fs.sort((a, b) => (a.properties.k === "s") - (b.properties.k === "s") || 0).reverse();
  return { type: "FeatureCollection", features: fs };
}
function stopsGeo() {
  const used = new Set();
  for (const p of B.patterns) for (const s of p[1]) used.add(s);
  return { type: "FeatureCollection", features: [...used].map((i) => ({ type: "Feature", properties: { i, n: B.stops[i][0] },
    geometry: { type: "Point", coordinates: [B.stops[i][2], B.stops[i][1]] } })) };
}
function applyFilter() {
  const vis = B.routes.map((_, i) => i).filter((i) => !hidden.has(i));
  map.setFilter("lignes", ["in", ["get", "r"], ["literal", vis]]);
  localStorage.setItem("vd-hidden", JSON.stringify([...hidden]));
  // Compté en lignes (noms), pas en identifiants GTFS : une ligne en a souvent plusieurs.
  const names = new Map();
  B.routes.forEach((r, i) => { if (r[3] !== "s" && B.shapeRoute.includes(i)) names.set(r[0], (names.get(r[0]) || false) || !hidden.has(i)); });
  const all = names.size, shown = [...names.values()].filter(Boolean).length;
  $("linesState").textContent = shown === all ? "toutes" : !shown ? "aucune" : shown + "/" + all;
  const sch = B.routes.map((r, i) => (r[3] === "s" ? i : -1)).filter((i) => i >= 0);
  $("tgSchool").checked = sch.some((i) => !hidden.has(i));
}

let lastFrame = 0, lastList = [];
// Un nouvel envoi seulement quand MapLibre a fini le précédent : sinon, sur un appareil lent, rien ne s'affiche jamais.
const pending = {};
function push(id, data, ts) {
  if (pending[id] && ts - pending[id] < 5000 && !map.isSourceLoaded(id)) return;
  pending[id] = ts;
  map.getSource(id).setData(data);
}
function frame(ts) {
  requestAnimationFrame(frame);
  if (cab) cabFrame(ts);
  if (document.hidden || ts - lastFrame < 66) return;
  const dt = Math.min(1, (ts - lastFrame) / 1000);
  lastFrame = ts;
  const now = clockNow();
  const list = vehicles(now);
  lastList = list;
  const pts = [], polys = [];
  const seen = new Set();
  const z = map.getZoom(), bb = z >= 15 && busOn ? map.getBounds() : null;
  const pad = bb ? Math.max(0.004, (bb.getNorth() - bb.getSouth()) * 0.15) : 0;
  for (const v of list) {
    let lon, lat, bearing, r;
    if (v.raw) { lon = v.lon; lat = v.lat; bearing = v.bearing >= 0 ? v.bearing : 0; r = v.r; }
    else {
      const shape = B.shapes[B.patterns[v.t.pat][0]];
      let d = v.d;
      const prev = shown.get(v.key);
      if (prev != null && Math.abs(prev - d) < 1500) d = prev + (d - prev) * Math.min(1, dt * 2.5);
      shown.set(v.key, d);
      [lon, lat, bearing] = pointAt(shape, d);
      r = v.t.r;
    }
    seen.add(v.key);
    v.lon = lon; v.lat = lat;
    const props = { k: v.key, c: routeColor(r), tc: routeText(r), n: routeName(r), g: v.gps ? 1 : 0, sel: selected === v.key ? 1 : 0,
      brg: Math.round(bearing), cc: routeColor(r).slice(1) };
    pts.push({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: [lon, lat] } });
    if (bb && !(cab && cab.key === v.key) && lon > bb.getWest() - pad && lon < bb.getEast() + pad && lat > bb.getSouth() - pad && lat < bb.getNorth() + pad)
      busMesh(polys, v.key, lon, lat, bearing, routeColor(r), !v.gps);
    if (follow && !cab && selected === v.key) map.jumpTo({ center: [lon, lat] });
  }
  for (const k of shown.keys()) if (!seen.has(k)) shown.delete(k);
  const fc = (features) => ({ type: "FeatureCollection", features });
  push("bus", fc(pts), ts); push("bus3d", fc(polys), ts); push("busnom", fc(pts), ts);
  if (ts - lastHud > 1000) { lastHud = ts; hud(list); if (sheetKind === "bus" || sheetKind === "stop") refreshSheet(); }
}

// ---------- À bord : la vue du conducteur ----------
// Caméra posée à l'avant du bus, à hauteur des yeux, inclinée à 83°, cap lissé dans les virages.
// On peut regarder autour en glissant ; le regard revient vers l'avant quand on lâche.
let cab = null;
function cabTarget(now) {
  const v = lastList.find((x) => x.key === cab.key);
  if (!v) return null;
  if (v.raw) return { lon: v.lon, lat: v.lat, brg: v.bearing >= 0 ? v.bearing : cab.brg ?? 0, v };
  const secs = (now - day.midnight) / 1000;
  const pos = distAt(v.t, secs - (v.delay || 0));
  if (!pos) return null;
  return { d: pos.d, shape: B.shapes[B.patterns[v.t.pat][0]], v };
}
function cabFrame(ts) {
  const dt = Math.min(0.25, (ts - (cab.last || ts)) / 1000); cab.last = ts;
  const tg = cabTarget(clockNow());
  if (!tg) { cab.missing = (cab.missing || 0) + dt; if (cab.missing > 3) exitCab("Ce bus a terminé son trajet."); return; }
  cab.missing = 0;
  let lon, lat, look;
  if (tg.shape) {
    if (cab.d == null || Math.abs(tg.d - cab.d) > 400) cab.d = tg.d;
    cab.d += (tg.d - cab.d) * Math.min(1, dt * 2);
    [lon, lat] = pointAt(tg.shape, cab.d + BUS_L / 2 - 3);
    const a = pointAt(tg.shape, cab.d + 4), b = pointAt(tg.shape, cab.d + 34);
    look = Math.atan2((b[0] - a[0]) * cosLat, b[1] - a[1]) * 180 / Math.PI;
    cab.speed = cab.prevD == null ? 0 : (cab.d - cab.prevD) / Math.max(dt, 1e-3); cab.prevD = cab.d;
  } else { lon = tg.lon; lat = tg.lat; look = tg.brg; cab.speed = 0; }
  if (cab.brg == null) cab.brg = look;
  else cab.brg += (((look - cab.brg) % 360 + 540) % 360 - 180) * (1 - Math.pow(0.88, dt * 60));
  if (!cab.held && cab.speed > 1.5) cab.yawTo = 0;
  cab.yaw += (cab.yawTo - cab.yaw) * (1 - Math.pow(0.9, dt * 60));
  const brg = cab.brg + cab.yaw, S = 170, C = 83 * Math.PI / 180, br = brg * Math.PI / 180;
  const center = [lon + Math.sin(br) * S / (M * Math.cos(lat * Math.PI / 180)), lat + Math.cos(br) * S / 110540];
  const eye = BUS_H * 0.6, dist = S / Math.sin(C);
  const E = 0.5 * map.getCanvas().clientHeight / Math.tan(map.getVerticalFieldOfView() * Math.PI / 360);
  const zoom = Math.log2(40075016.686 * Math.cos(center[1] * Math.PI / 180) * E / (512 * dist));
  map.jumpTo({ center, bearing: brg, pitch: 83, zoom: Math.min(22, zoom), elevation: eye - S / Math.tan(C) });
  if (ts - (cab.hud || 0) > 1000) { cab.hud = ts; cabHud(tg.v); }
}
function cabHud(v) {
  const r = v.raw ? v.r : v.t.r;
  $("cabBadge").outerHTML = badge(r, false).replace("<span", '<span id="cabBadge"');
  if (v.raw) { $("cabDest").textContent = "Bus " + (v.vp.label || v.vp.id); $("cabNext").textContent = "Course hors horaires publiés"; $("cabEta").textContent = ""; return; }
  const t = v.t, ids = B.patterns[t.pat][1];
  $("cabDest").textContent = nice(B.heads[t.h] || B.stops[ids[ids.length - 1]][0]);
  let i = Math.min(v.k + 1, ids.length - 1);
  while (i < ids.length - 1 && B.stops[ids[i]][0] === B.stops[ids[v.k]][0]) i++;
  const secs = (clockNow() - day.midnight) / 1000;
  const eta = t.t0 + t.tm[i * 2] + (v.delay || 0) - secs;
  $("cabNext").textContent = nice(B.stops[ids[i]][0]);
  $("cabEta").textContent = eta < 30 ? "à l'approche" : Math.round(eta / 60) + " min";
}
function enterCab(key) {
  const v = lastList.find((x) => x.key === key);
  if (!v) return;
  selected = key; follow = false;
  cab = { key, yaw: 0, yawTo: 0, held: false };
  cab.saved = { center: map.getCenter(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
  for (const h of ["dragPan", "dragRotate", "scrollZoom", "touchZoomRotate", "doubleClickZoom", "keyboard", "touchPitch"]) map[h].disable();
  map.setTerrain(null); // la caméra « À bord » suppose un sol plat
  map.setMaxPitch(85); map.setMaxZoom(22); map.setCenterClampedToGround(false);
  document.body.classList.add("in-cab");
  map.setPaintProperty("lignes", "line-opacity", 0.35); map.setPaintProperty("ligne-sel", "line-opacity", 0.45);
  $("sheet").classList.remove("is-open");
  cabHud(v);
}
function exitCab(msg) {
  if (!cab) return;
  const back = cab.saved, key = cab.key, here = lastList.find((x) => x.key === key);
  cab = null;
  document.body.classList.remove("in-cab");
  map.setPaintProperty("lignes", "line-opacity", 0.75); map.setPaintProperty("ligne-sel", "line-opacity", 1);
  for (const h of ["dragPan", "dragRotate", "scrollZoom", "touchZoomRotate", "doubleClickZoom", "keyboard", "touchPitch"]) map[h].enable();
  map.setCenterClampedToGround(true);
  applyTerrain();
  map.jumpTo({ center: here ? [here.lon, here.lat] : back.center, zoom: here ? 16.6 : back.zoom, pitch: is3d ? 58 : 0, bearing: is3d ? map.getBearing() : 0, elevation: 0 });
  map.setMaxPitch(75); map.setMaxZoom(20);
  if (msg) { selected = null; $("count").textContent = msg; } else openBus(key);
}
function bindCab() {
  $("cabExit").onclick = () => exitCab();
  const el = map.getCanvasContainer();
  let x0 = null, y0 = 0;
  el.addEventListener("pointerdown", (e) => { if (!cab) return; x0 = e.clientX; y0 = cab.yawTo; cab.held = true; });
  addEventListener("pointermove", (e) => { if (!cab || x0 == null) return; cab.yawTo = Math.max(-170, Math.min(170, y0 - (e.clientX - x0) * 0.25)); });
  addEventListener("pointerup", () => { if (!cab) return; x0 = null; cab.held = false; });
}
let lastHud = 0;

// ---------- En-tête ----------
const $ = (id) => document.getElementById(id);
function hud(list) {
  const p = paris(clockNow());
  $("clock").textContent = hhmm(p.secs);
  const g = list.filter((v) => v.gps).length, e = list.length - g;
  $("dot").classList.toggle("off", !(vpOk && clockNow() - vpAt < 90000));
  $("count").textContent = !list.length ? "Aucun bus en circulation" : `${g} bus en direct · ${e} estimé${e > 1 ? "s" : ""}`;
  traffic(list, p.secs);
}
// Info trafic : lignes avec des bus en retard de 5 min ou plus, ou des courses supprimées.
let trafficKey = "";
function traffic(list, secs) {
  const by = new Map();
  const add = (r, kind) => { if (r == null) return; const name = routeName(r); const x = by.get(name) || { r, late: 0, cut: 0, max: 0 }; x[kind]++; by.set(name, x); return x; };
  for (const v of list) if (v.delay != null && v.delay >= 300) { const x = add(v.raw ? v.r : v.t.r, "late"); x.max = Math.max(x.max, v.delay); }
  if (day) for (const [id, u] of tus) if (u.canceled) { const t = day.byId.get(id); if (t && t.end > secs - 600) add(t.r, "cut"); }
  const items = [...by.entries()].sort((a, b) => b[1].cut - a[1].cut || b[1].late - a[1].late);
  const key = items.map(([n, x]) => n + x.late + "." + x.cut + "." + Math.round(x.max / 60)).join("|");
  if (key === trafficKey) return; trafficKey = key;
  $("trafficN").textContent = "· " + items.length;
  $("trafficBadges").innerHTML = items.slice(0, 3).map(([n, x]) => `<span class="tb" style="background:${routeColor(x.r)};color:${routeText(x.r)}">${esc(n)}</span>`).join("");
  $("trafficList").innerHTML = items.length ? items.map(([n, x]) => {
    const parts = [];
    if (x.cut) parts.push(`${x.cut} course${x.cut > 1 ? "s" : ""} supprimée${x.cut > 1 ? "s" : ""}`);
    if (x.late) parts.push(`${x.late} bus en retard (jusqu'à ${Math.round(x.max / 60)} min)`);
    return `<p onclick="showLine(${x.r})">${badge(x.r)}<span>${parts.join(" · ")}</span></p>`;
  }).join("") : `<p class="ok">Aucune perturbation signalée.</p>`;
}

// ---------- Feuilles ----------
let sheetKind = null, sheetArg = null;
function openSheet(kind, arg) { sheetKind = kind; sheetArg = arg; refreshSheet(); $("sheet").classList.add("is-open"); foldForSheet(true); }
// Sur téléphone, la feuille et le panneau se gênent : on replie le panneau le temps de la feuille.
let foldedBySheet = false;
function foldForSheet(on) {
  if (!matchMedia("(max-width: 640px)").matches) return;
  const pn = $("panel");
  if (on && !pn.classList.contains("folded")) { pn.classList.add("folded"); foldedBySheet = true; }
  if (!on && foldedBySheet) { pn.classList.remove("folded"); foldedBySheet = false; }
}
function closeSheet() {
  if (!sheetKind) return;
  sheetKind = null; selected = null; follow = false;
  $("sheet").classList.remove("is-open");
  foldForSheet(false);
  if (map.getLayer("ligne-sel")) { map.setFilter("ligne-sel", ["==", ["get", "s"], -1]); map.setPaintProperty("lignes", "line-opacity", 0.75); }
}
function refreshSheet() {
  const body = $("sheetBody");
  if (sheetKind === "bus") body.innerHTML = busHtml(sheetArg);
  else if (sheetKind === "stop") body.innerHTML = stopHtml(sheetArg);
  else if (sheetKind === "lines") return; // contenu fixe
  else if (sheetKind === "bike") body.innerHTML = bikeHtml(sheetArg);
  else if (sheetKind === "install") body.innerHTML = installHtml();
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const badge = (r, big) => `<span class="badge${big ? " big" : ""}" style="background:${routeColor(r)};color:${routeText(r)}">${esc(routeName(r))}</span>`;
const nice = (s) => s.toLowerCase().replace(/(^|[\s\-'’(./])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase());
function delayPill(delay, gps) {
  if (delay == null) return gps ? `<span class="pill green">● GPS en direct</span>` : `<span class="pill">Position estimée d'après l'horaire</span>`;
  const m = Math.round(delay / 60);
  const live = gps ? `<span class="pill green">● GPS en direct</span>` : `<span class="pill">Estimée · retards en direct</span>`;
  if (m >= 2) return live + `<span class="pill ${m >= 5 ? "red" : "orange"}">+${m} min de retard</span>`;
  if (m <= -2) return live + `<span class="pill orange">${-m} min d'avance</span>`;
  return live + `<span class="pill green">À l'heure</span>`;
}

function openBus(key) {
  selected = key;
  openSheet("bus", key);
  const v = lastList.find((x) => x.key === key);
  if (v && !v.raw) {
    const sh = B.patterns[v.t.pat][0];
    map.setFilter("ligne-sel", ["==", ["get", "s"], sh]);
    map.setPaintProperty("lignes", "line-opacity", 0.25);
  }
}
function busHtml(key) {
  const v = lastList.find((x) => x.key === key);
  if (!v) return `<p class="empty">Ce bus a terminé son trajet.</p>`;
  const followBtn = `<div class="actions"><button class="btn primary" onclick="enterCab('${key}')"><svg viewBox="0 0 24 24"><path d="M4 15a8 8 0 0 1 16 0"/><path d="M12 15l3.5-4"/><circle cx="12" cy="15" r="1.2"/><path d="M3 19h18"/></svg>À bord</button>
    <button class="btn${follow ? " on" : ""}" onclick="toggleFollow()"><svg viewBox="0 0 24 24"><path d="M12 2l7 19-7-4-7 4z"/></svg>${follow ? "Suivi" : "Suivre"}</button></div>`;
  if (v.raw) {
    return `<div class="dest">${badge(v.r, true)}<h2 class="title-3">Bus ${esc(v.vp.label || v.vp.id)}</h2></div>
      <div class="status"><span class="pill green">● GPS en direct</span></div>${followBtn}
      <p class="note">Ce bus envoie sa position mais sa course n'est pas dans les horaires publiés.</p>`;
  }
  const t = v.t, pat = B.patterns[t.pat], ids = pat[1];
  const secs = (clockNow() - day.midnight) / 1000;
  let rows = "";
  for (let i = 0; i < ids.length; i++) {
    const sched = t.t0 + t.tm[i * 2 + 1];
    const dl = v.gps ? v.delay : delayOf(t, i);
    const real = sched + (dl || 0);
    const past = i <= v.k && real < secs + 20;
    if (past && i < v.k - 1) continue;
    if (i > 0 && B.stops[ids[i]][0] === B.stops[ids[i - 1]][0]) continue; // deux quais du même arrêt
    const late = dl != null && Math.abs(dl) >= 60;
    rows += `<li class="${past ? "past" : ""}"><span class="name" onclick="openStop(${ids[i]})">${esc(nice(B.stops[ids[i]][0]))}</span>
      <span class="t">${late && !past ? `<s>${hhmm(sched)}</s>` : ""}${hhmm(real)}</span></li>`;
  }
  const veh = v.vp ? ` · véhicule ${esc(v.vp.label || v.vp.id)}` : "";
  return `<div class="dest">${badge(t.r, true)}<div><div class="footnote secondary">Direction${veh}</div><h2 class="title-3">${esc(nice(B.heads[t.h] || B.stops[ids[ids.length - 1]][0]))}</h2></div></div>
    <div class="status">${delayPill(v.delay, v.gps)}</div>${followBtn}
    <ul class="stops" style="--line:${routeColor(t.r)}">${rows}</ul>`;
}
function toggleFollow() {
  follow = !follow;
  const v = lastList.find((x) => x.key === selected);
  if (follow && v) map.easeTo({ center: [v.lon, v.lat], zoom: Math.max(map.getZoom(), 16.3), pitch: is3d ? 62 : 0, duration: 900 });
  refreshSheet();
}

function openStop(i) {
  selected = null; follow = false;
  map.setFilter("ligne-sel", ["==", ["get", "s"], -1]); map.setPaintProperty("lignes", "line-opacity", 0.75);
  openSheet("stop", i);
}
function stopHtml(i) {
  const name = B.stops[i][0];
  const group = B.stopsByName.get(name) || [i];
  const secs = (clockNow() - day.midnight) / 1000;
  const deps = [];
  for (const s of group) for (const [t, k] of day.byStop.get(s) || []) {
    if (hidden.has(t.r) || canceled(t)) continue;
    const sched = t.t0 + t.tm[k * 2 + 1];
    if (sched < secs - 1800 || sched > secs + 3 * 3600) continue;
    const g = gpsTrip.get(t.id);
    const dl = g ? g.delay : delayOf(t, k);
    const real = sched + (dl || 0);
    if (real < secs - 30) continue;
    deps.push({ t, real, live: dl != null });
  }
  deps.sort((a, b) => a.real - b.real);
  const rows = deps.slice(0, 14).map((d) => {
    const m = Math.max(0, Math.round((d.real - secs) / 60));
    const when = m < 1 ? "proche" : m < 60 ? `${m} min` : hhmm(d.real);
    const onRoad = lastList.some((x) => x.key === d.t.id);
    return `<li onclick="${onRoad ? `focusBus('${d.t.id}')` : ""}">${badge(d.t.r)}<span class="h">${esc(nice(B.heads[d.t.h] || ""))}</span>
      <span class="m${d.live ? " live" : ""}">${when}<small>${d.live ? "en direct" : "horaire"}</small></span></li>`;
  }).join("");
  return `<div class="dest"><h2 class="title-3">${esc(nice(name))}</h2></div>
    ${rows ? `<ul class="deps">${rows}</ul>` : `<p class="empty">Plus de passage dans les 3 prochaines heures.</p>`}`;
}
function focusBus(key) {
  const v = lastList.find((x) => x.key === key);
  if (v) map.easeTo({ center: [v.lon, v.lat], zoom: Math.max(map.getZoom(), 15.5), duration: 700 });
  openBus(key);
}

function linesHtml() {
  const groups = { v: "Valence", r: "Romans", s: "Circuits scolaires" };
  const by = {};
  B.routes.forEach((r, i) => {
    if (!B.shapeRoute.includes(i)) return;
    const key = r[3] + "|" + r[0];
    (by[key] = by[key] || { name: r[0] || "·", kind: r[3], ids: [], c: r[1], tc: r[2] }).ids.push(i);
  });
  const order = (n) => { const m = /^([A-Z]*)(\d*)/.exec(n); const pre = { C: 0, "": 1, D: 2, IC: 3, N: 4 }[m[1]] ?? 5; return [pre, m[1], +m[2] || 0]; };
  let html = `<div class="dest"><h2 class="title-3">Lignes affichées</h2></div>
    <div class="row-btns"><button class="btn" onclick="setAll(false)">Tout afficher</button><button class="btn" onclick="setAll(true)">Tout masquer</button></div>`;
  for (const k of ["v", "r", "s"]) {
    const items = Object.values(by).filter((x) => x.kind === k).sort((a, b) => {
      const x = order(a.name), y = order(b.name);
      return x[0] - y[0] || x[1].localeCompare(y[1]) || x[2] - y[2] || a.name.localeCompare(b.name);
    });
    if (!items.length) continue;
    html += `<div class="group-title">${groups[k]}</div><div class="chips">` +
      items.map((x) => `<button class="chip${x.ids.every((i) => hidden.has(i)) ? " off" : ""}" style="background:#${x.c};color:#${x.tc}" data-ids="${x.ids.join(",")}" onclick="toggleLine(this)">${esc(x.name)}</button>`).join("") + `</div>`;
  }
  return html + `<p class="note">Bus plein et bordé de blanc : position GPS en direct. Bus pâle : position estimée d'après l'horaire et les retards annoncés.</p>`;
}
function toggleLine(el) {
  const ids = el.dataset.ids.split(",").map(Number);
  const off = !el.classList.contains("off");
  for (const i of ids) off ? hidden.add(i) : hidden.delete(i);
  el.classList.toggle("off", off);
  applyFilter();
}
function setAll(hide) {
  hidden = new Set(hide ? B.routes.map((_, i) => i) : []);
  applyFilter();
  $("sheetBody").innerHTML = linesHtml();
}

// ---------- Libélo ----------
async function fetchBikes() {
  try {
    if (!bikes) {
      const info = await (await fetch(GBFS + "station_information")).json();
      bikes = new Map(info.data.stations.map((s) => [s.station_id, { name: s.name, lat: s.lat, lon: s.lon, cap: s.capacity, b: 0, f: 0, ok: true }]));
    }
    const st = await (await fetch(GBFS + "station_status", { cache: "no-store" })).json();
    for (const s of st.data.stations) {
      const o = bikes.get(s.station_id); if (!o) continue;
      o.b = s.num_bikes_available ?? 0; o.f = s.num_docks_available ?? 0; o.ok = !!s.is_renting;
    }
    bikesAt = clockNow();
    drawBikes();
  } catch (e) { console.warn("Libélo", e); }
}
function drawBikes() {
  if (!map.getSource("velos")) return;
  if (!bikesOn || !bikes) { map.getSource("velos").setData(empty()); return; }
  map.getSource("velos").setData({ type: "FeatureCollection", features: [...bikes].map(([id, s]) => ({ type: "Feature",
    properties: { i: id, b: s.b }, geometry: { type: "Point", coordinates: [s.lon, s.lat] } })) });
  if (sheetKind === "bike") refreshSheet();
}
function openBike(id) { selected = null; openSheet("bike", id); }
function bikeHtml(id) {
  const s = bikes && bikes.get(String(id));
  if (!s) return "";
  return `<div class="dest"><span class="badge big" style="background:#34c759;color:#fff"><svg viewBox="0 0 24 24" style="width:24px;height:24px;stroke-width:2"><circle cx="6" cy="16" r="3.5"/><circle cx="18" cy="16" r="3.5"/><path d="M6 16l4-8h5l3 8M9 8h3M14 8l-4 8"/></svg></span><h2 class="title-3">${esc(nice(s.name.replace(/^\d+\s*-\s*/, "")))}</h2></div>
    <div class="status"><span class="pill green">${s.b} vélo${s.b > 1 ? "s" : ""} disponible${s.b > 1 ? "s" : ""}</span><span class="pill">${s.f} place${s.f > 1 ? "s" : ""} libre${s.f > 1 ? "s" : ""}</span>${s.ok ? "" : `<span class="pill red">Station fermée</span>`}</div>
    <p class="note">Libélo Valence Romans · mis à jour à ${hhmm(paris(bikesAt).secs)}</p>`;
}

// ---------- Flux temps réel ----------
async function fetchVP() {
  try { vps = parseVehicles(await getBytes(VP_URL)); vpAt = clockNow(); vpOk = true; ingestVehicles(clockNow()); }
  catch (e) { vpOk = false; console.warn("GPS", e); }
}
async function fetchTU() {
  try { tus = parseTripUpdates(await getBytes(TU_URL)); tuAt = clockNow(); ingestVehicles(clockNow()); }
  catch (e) { console.warn("Retards", e); }
}

// ---------- Commandes ----------
let is3d = false, busOn = true;
function showLine(r) {
  if (hidden.has(r)) { hidden.delete(r); applyFilter(); }
  selected = null; follow = false;
  const shapes = B.shapes.map((_, i) => i).filter((i) => B.shapeRoute[i] === r);
  map.setFilter("ligne-sel", ["in", ["get", "s"], ["literal", shapes]]);
  map.setPaintProperty("lignes", "line-opacity", 0.25);
  let w = 180, e = -180, so = 90, n = -90;
  for (const i of shapes) for (const [la, lo] of B.shapes[i]) { w = Math.min(w, lo); e = Math.max(e, lo); so = Math.min(so, la); n = Math.max(n, la); }
  if (shapes.length) map.fitBounds([[w, so], [e, n]], { padding: { top: 60, bottom: 60, left: innerWidth > 640 ? 380 : 30, right: 60 }, duration: 900 });
}
const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
function search(q) {
  const ul = $("results");
  q = fold(q.trim());
  if (!q) { ul.hidden = true; ul.innerHTML = ""; return; }
  const out = [], seenL = new Set();
  B.routes.forEach((r, i) => {
    if (!B.shapeRoute.includes(i) || seenL.has(r[0])) return;
    if (fold(r[0]) === q || fold(r[0]).startsWith(q)) { seenL.add(r[0]); out.push(`<li onclick="pickLine(${i})">${badge(i)}<span>Ligne ${esc(r[0])}</span></li>`); }
  });
  for (const [name, ids] of B.stopsByName) {
    if (out.length >= 8) break;
    if (!fold(name).includes(q)) continue;
    if (!ids.some((i) => day.byStop.has(i))) continue;
    out.push(`<li onclick="pickStop(${ids[0]})"><svg viewBox="0 0 24 24"><circle cx="12" cy="10" r="3"/><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/></svg><span>${esc(nice(name))}</span></li>`);
  }
  ul.innerHTML = out.slice(0, 8).join("") || `<li class="none">Aucun résultat</li>`;
  ul.hidden = false;
}
function clearSearch() { $("q").value = ""; search(""); $("q").blur(); }
function pickStop(i) { clearSearch(); const s = B.stops[i]; map.flyTo({ center: [s[2], s[1]], zoom: Math.max(map.getZoom(), 16), duration: 1000 }); openStop(i); }
function pickLine(i) { clearSearch(); closeSheet(); showLine(i); }
function bindUi() {
  $("close").onclick = closeSheet;
  $("btnFold").onclick = () => {
    const f = $("panel").classList.toggle("folded"); foldedBySheet = false;
    $("btnFold").setAttribute("aria-expanded", String(!f));
  };
  $("rowTraffic").onclick = () => {
    const open = $("trafficList").hidden;
    $("trafficList").hidden = !open; $("rowTraffic").setAttribute("aria-expanded", String(open));
  };
  $("btnLines").onclick = () => {
    if (sheetKind === "lines") return closeSheet();
    selected = null; follow = false;
    sheetKind = "lines"; $("sheetBody").innerHTML = linesHtml(); $("sheet").classList.add("is-open"); foldForSheet(true);
  };
  $("tgBike").onchange = () => {
    bikesOn = $("tgBike").checked;
    if (bikesOn && clockNow() - bikesAt > BIKE_EVERY) fetchBikes(); else drawBikes();
  };
  $("tgBus").onchange = () => {
    busOn = $("tgBus").checked;
    for (const id of ["bus-cap", "bus-3d", "bus-ombre", "bus-nom", "bus-halo"]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", busOn ? "visible" : "none");
  };
  $("tgSchool").onchange = () => {
    const on = $("tgSchool").checked;
    B.routes.forEach((r, i) => { if (r[3] === "s") on ? hidden.delete(i) : hidden.add(i); });
    applyFilter();
    if (sheetKind === "lines") $("sheetBody").innerHTML = linesHtml();
  };
  $("btn3d").onclick = () => {
    is3d = !is3d;
    $("btn3d").setAttribute("aria-pressed", String(is3d));
    map.easeTo({ pitch: is3d ? 58 : 0, bearing: is3d ? -18 : 0, zoom: is3d ? Math.max(map.getZoom(), 15.6) : map.getZoom(), duration: 900 });
  };
  $("btnSat").onclick = () => {
    if (!map.getLayer("ortho")) return; // carte pas encore chargée
    const on = !sat;
    setSat(on);
    // Première bascule en satellite : on penche la carte pour voir les bâtiments et le relief.
    if (on && !is3d) $("btn3d").click();
  };
  $("zIn").onclick = () => map.zoomIn();
  $("zOut").onclick = () => map.zoomOut();
  $("btnTheme").onclick = () => { localStorage.setItem("vd-theme", DARK ? "light" : "dark"); location.reload(); };
  $("btnTheme").setAttribute("aria-label", DARK ? "Mode clair" : "Mode sombre");
  if (DARK) $("btnTheme").innerHTML = `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
  let tq = null;
  $("q").addEventListener("input", () => { clearTimeout(tq); tq = setTimeout(() => search($("q").value), 120); });
  $("q").addEventListener("keydown", (e) => { if (e.key === "Enter") { const li = $("results").querySelector("li[onclick]"); if (li) li.click(); } if (e.key === "Escape") clearSearch(); });
  $("btnMe").onclick = () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition((p) => {
      const ll = [p.coords.longitude, p.coords.latitude];
      if (!me) { const el = document.createElement("div"); el.className = "me"; me = new maplibregl.Marker({ element: el }).setLngLat(ll).addTo(map); }
      else me.setLngLat(ll);
      map.easeTo({ center: ll, zoom: Math.max(map.getZoom(), 16), duration: 900 });
    }, () => {}, { enableHighAccuracy: true, timeout: 10000 });
  };
  // Glisser la feuille vers le bas pour la fermer (téléphone)
  let y0 = null;
  $("grip").addEventListener("pointerdown", (e) => { y0 = e.clientY; });
  addEventListener("pointerup", (e) => { if (y0 != null && e.clientY - y0 > 40) closeSheet(); y0 = null; });
  addEventListener("keydown", (e) => { if (e.key === "Escape") { if (cab) exitCab(); else closeSheet(); } });
  if (!THEME) matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => location.reload());
}
Object.assign(window, { enterCab, toggleFollow, openStop, focusBus, toggleLine, setAll, showLine, pickStop, pickLine });

// ---------- Appli installable ----------
// Chrome/Edge (PC, Android) : vraie invite d'installation. iPhone : Safari n'en a pas, on explique le geste.
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true || /ValenceApp\//.test(navigator.userAgent);
const isIos = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let installEvt = null;
function bindInstall() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e));
  if (standalone) return;
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; $("rowInstall").hidden = false; });
  addEventListener("appinstalled", () => { $("rowInstall").hidden = true; installEvt = null; });
  if (isIos) $("rowInstall").hidden = false;
  $("rowInstall").onclick = async () => {
    if (installEvt) { installEvt.prompt(); const r = await installEvt.userChoice; if (r.outcome === "accepted") $("rowInstall").hidden = true; installEvt = null; return; }
    openSheet("install");
  };
}
function installHtml() {
  const share = `<svg class="inl" viewBox="0 0 24 24"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M6 11v9h12v-9"/></svg>`;
  return `<div class="dest"><img src="icons/apple-180.png" alt="" class="app-ic"><div><div class="footnote secondary">Appli web</div><h2 class="title-3">Installer Valence en direct</h2></div></div>
    <ol class="steps">
      <li>Ouvre ce site dans <b>Safari</b>.</li>
      <li>Touche ${share} <b>Partager</b> en bas de l'écran.</li>
      <li>Choisis <b>Sur l'écran d'accueil</b>, puis <b>Ajouter</b>.</li>
    </ol>
    <p class="note">L'icône s'ouvre ensuite en plein écran, sans barre d'adresse, comme une appli.</p>`;
}

// ---------- Démarrage ----------
async function start() {
  B = await (await fetch("data/base.json")).json();
  // Les lignes grises à trois chiffres sont des circuits scolaires, même rangées sous « Valence » dans le GTFS
  for (const r of B.routes) if (r[1] === "525252" && /^\d{3}$/.test(r[0])) r[3] = "s";
  B.routeById = Object.fromEntries(B.routes.map((r, i) => [r[4], i]));
  B.stopsByName = new Map();
  B.stops.forEach((s, i) => { const l = B.stopsByName.get(s[0]); l ? l.push(i) : B.stopsByName.set(s[0], [i]); });
  if (!localStorage.getItem("vd-hidden")) hidden = new Set(B.routes.map((r, i) => (r[3] === "s" ? i : -1)).filter((i) => i >= 0));
  const h = /^(\d{1,2})[:h](\d{2})$/.exec(new URLSearchParams(location.search).get("heure") || "");
  if (h) { const q = paris(); SHIFT = ((+h[1] * 60 + +h[2]) * 60 - q.secs) * 1000; }
  const p = paris(clockNow());
  await loadDay(p);
  bindUi();
  bindInstall();
  initMap();
  map.once("load", () => { applyFilter(); bindCab(); });
  fetchTU(); fetchVP();
  setInterval(() => { if (!document.hidden) fetchVP(); }, VP_EVERY);
  setInterval(() => { if (!document.hidden) fetchTU(); }, TU_EVERY);
  setInterval(() => { if (bikesOn && !document.hidden) fetchBikes(); }, BIKE_EVERY);
  setInterval(async () => { const q = paris(clockNow()); if (q.ymd !== day.ymd) await loadDay(q); }, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { fetchVP(); fetchTU(); } });
}
start().catch((e) => { console.error(e); $("count").textContent = "Impossible de charger les horaires."; });
