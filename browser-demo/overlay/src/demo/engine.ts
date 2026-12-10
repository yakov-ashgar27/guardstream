/**
 * GuardStream, browser edition: the backend's detection engine ported to TypeScript.
 *
 * Mirrors backend/app: simulator/catalog.py (behavioural model), simulator/generator.py
 * (normal traffic + GEO_JUMP / CARD_TESTING / HIGH_VALUE attacks), engine/features.py,
 * engine/rules.py, engine/ml_model.py (Isolation Forest + out-of-envelope guard),
 * engine/scorer.py and realtime.Metrics. Redis windows become in-memory maps and the
 * WebSocket becomes a subscribe() callback, so the same React dashboard runs unchanged.
 */
import type { Decision, SimulatorState, Snapshot, Stats, TrafficPoint, Transaction, WSMessage } from "../types/transaction";

// ------------------------------------------------------------------ settings (config.py)
const S = {
  velocity_window_s: 60, feature_window_s: 600, geo_window_s: 1800,
  rule_velocity_max_tx: 3, rule_velocity_points: 45, rule_geo_jump_points: 60,
  rule_high_amount_threshold: 3000, rule_high_amount_points: 35,
  ml_training_samples: 2000, ml_n_estimators: 100, ml_weight: 0.6,
  review_threshold: 40, block_threshold: 75,
  sim_cardholders: 1000, sim_default_tps: 4, sim_max_tps: 15, sim_default_fraud_rate: 0.1,
  sim_normal_card_cooldown_s: 60,
};

// ------------------------------------------------------------------ seeded random
export class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  random(): number {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  uniform(a: number, b: number) { return a + (b - a) * this.random(); }
  randint(a: number, b: number) { return a + Math.floor(this.random() * (b - a + 1)); }
  choice<T>(xs: readonly T[]): T { return xs[Math.floor(this.random() * xs.length)]; }
  choices<T>(xs: readonly T[], w: readonly number[]): T {
    const total = w.reduce((a, b) => a + b, 0);
    let x = this.random() * total;
    for (let i = 0; i < xs.length; i++) { x -= w[i]; if (x < 0) return xs[i]; }
    return xs[xs.length - 1];
  }
  sample<T>(xs: readonly T[], k: number): T[] {
    const pool = [...xs];
    const out: T[] = [];
    for (let i = 0; i < k && pool.length; i++) out.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0]);
    return out;
  }
  normal() { let u = 0; while (u === 0) u = this.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.random()); }
  lognorm(mu: number, sigma: number) { return Math.exp(mu + sigma * this.normal()); }
  expo(lambd: number) { return -Math.log(1 - this.random()) / lambd; }
  uuid() { const h = () => Math.floor(this.random() * 16).toString(16); return Array.from({ length: 32 }, h).join("").replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5"); }
}

// ------------------------------------------------------------------ catalog.py
type City = [string, number, number];
const CITIES: Record<string, City[]> = {
  IL: [["Tel Aviv", 32.0853, 34.7818], ["Haifa", 32.794, 34.9896], ["Jerusalem", 31.7683, 35.2137], ["Be'er Sheva", 31.252, 34.7915], ["Netanya", 32.3215, 34.8532], ["Rishon LeZion", 31.973, 34.7925], ["Eilat", 29.5577, 34.9519]],
  GB: [["London", 51.5072, -0.1276], ["Manchester", 53.4808, -2.2426], ["Edinburgh", 55.9533, -3.1883]],
  US: [["New York", 40.7128, -74.006], ["Los Angeles", 34.0522, -118.2437], ["Chicago", 41.8781, -87.6298], ["Miami", 25.7617, -80.1918]],
  DE: [["Berlin", 52.52, 13.405], ["Munich", 48.1351, 11.582], ["Frankfurt", 50.1109, 8.6821]],
  FR: [["Paris", 48.8566, 2.3522], ["Lyon", 45.764, 4.8357], ["Nice", 43.7102, 7.262]],
};
const HOME_COUNTRIES = ["IL", "GB", "US", "DE", "FR"];
const HOME_WEIGHTS = [0.6, 0.1, 0.1, 0.1, 0.1];
const COUNTRY_LABEL: Record<string, string> = { IL: "IL", GB: "UK", US: "US", DE: "DE", FR: "FR" };

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number) {
  const rad = Math.PI / 180, p1 = lat1 * rad, p2 = lat2 * rad, dp = p2 - p1, dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

interface Category { name: string; multiplier: number; merchants: string[] }
const CATEGORIES: Record<string, Category> = Object.fromEntries(
  ([
    ["grocery", 0.6, ["GreenLeaf Market", "Corner Fresh", "Daily Basket", "Harvest Grocers"]],
    ["restaurant", 0.8, ["Olive & Thyme", "Blue Harbor Grill", "Noodle Theory", "Café Meridian"]],
    ["fuel", 0.7, ["Rapid Fuel", "Northstar Gas", "Petro Point"]],
    ["pharmacy", 0.5, ["WellCare Pharmacy", "CityMed Drugs"]],
    ["fashion", 1.3, ["Thread & Loom", "Urban Fit", "Linen Lane"]],
    ["electronics", 2.0, ["Voltix Electronics", "Circuit Hub", "PixelPoint"]],
    ["online_retail", 1.0, ["ShopNimbus", "CartFlow", "ParcelBay"]],
    ["entertainment", 0.7, ["Starlight Cinemas", "ArcadeVerse", "StreamBox"]],
    ["travel", 2.5, ["SkyRoute Airlines", "Nomad Stays", "TrailRail"]],
  ] as const).map(([name, multiplier, merchants]) => [name, { name, multiplier, merchants: [...merchants] }]),
);
const CATEGORY_NAMES = Object.keys(CATEGORIES).sort();
const CARD_TESTING_MERCHANTS = ["DigiKeys Store", "QuickTopUp", "GiftCodes Online", "AppCredit Hub"];
const FIRST = ["Noa", "Itai", "Maya", "Yonatan", "Tamar", "Amit", "Shira", "Daniel", "Emma", "Liam", "Olivia", "Lucas", "Sofia", "Max", "Chloé", "Hugo", "Lea", "Ben", "Ava", "Noah"];
const LAST = ["Cohen", "Levi", "Mizrahi", "Peretz", "Friedman", "Smith", "Brown", "Miller", "Garcia", "Schmidt", "Weber", "Martin", "Bernard", "Dubois", "Klein", "Avraham", "Biton", "Taylor"];
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const HOUR_WEIGHTS = [0.3, 0.2, 0.1, 0.1, 0.1, 0.2, 0.6, 1.2, 2.0, 3.0, 3.5, 4.0, 5.0, 5.0, 4.0, 3.5, 3.5, 4.5, 5.0, 5.0, 4.5, 3.5, 2.2, 1.2];

export interface Profile {
  card_id: string; name: string; tier: "standard" | "premium"; home_city: string; home_country: string;
  home_lat: number; home_lon: number; avg_amount: number; categories: string[];
}
interface Draft { amount: number; merchant: string; category: string; city: string; country: string; lat: number; lon: number; local_hour: number }

const round = (x: number, d = 0) => { const f = 10 ** d; return Math.round(x * f) / f; };

export function generateProfiles(n: number, rng: Rng): Profile[] {
  const used = new Set<string>();
  const out: Profile[] = [];
  for (let i = 0; i < n; i++) {
    let id = "";
    do id = `${rng.choice(["4580", "5326", "4111", "5412"])}-****-****-${String(rng.randint(0, 9999)).padStart(4, "0")}`; while (used.has(id));
    used.add(id);
    const country = rng.choices(HOME_COUNTRIES, HOME_WEIGHTS);
    const [city, lat, lon] = rng.choice(CITIES[country]);
    const tier = rng.random() < 0.15 ? "premium" : "standard";
    const median = tier === "premium" ? 250 : 60;
    out.push({
      card_id: id, name: `${rng.choice(FIRST)} ${rng.choice(LAST)}`, tier, home_city: city, home_country: country,
      home_lat: lat, home_lon: lon, avg_amount: round(Math.min(Math.max(rng.lognorm(Math.log(median), 0.5), 12), 1500), 2),
      categories: rng.sample(CATEGORY_NAMES, rng.randint(3, 5)),
    });
  }
  return out;
}

function sampleNormal(p: Profile, rng: Rng): Draft {
  const catName = rng.random() < 0.9 ? rng.choice(p.categories) : rng.choice(CATEGORY_NAMES);
  const cat = CATEGORIES[catName];
  const amount = Math.max(1.5, p.avg_amount * cat.multiplier * rng.lognorm(0, 0.45));
  let [city, lat, lon]: City = [p.home_city, p.home_lat, p.home_lon];
  if (rng.random() >= 0.88) [city, lat, lon] = rng.choice(CITIES[p.home_country]);
  return {
    amount: round(amount, 2), merchant: rng.choice(cat.merchants), category: catName, city, country: p.home_country,
    lat: round(lat + rng.uniform(-0.03, 0.03), 5), lon: round(lon + rng.uniform(-0.03, 0.03), 5),
    local_hour: rng.choices(HOURS, HOUR_WEIGHTS),
  };
}
const samplePriorCount = (rng: Rng) => rng.choices([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [40, 25, 13, 8, 5, 3, 2, 1.5, 1, 0.8, 0.7]);

// ------------------------------------------------------------------ features.py
interface Features { amount: number; hour_of_day: number; distance_from_home_km: number; tx_count_last_10m: number; amount_ratio_to_user_avg: number }
function buildFeatures(amount: number, hour: number, lat: number, lon: number, p: Profile, prior10m: number): Features {
  return {
    amount: round(amount, 2), hour_of_day: hour,
    distance_from_home_km: round(haversineKm(lat, lon, p.home_lat, p.home_lon), 1),
    tx_count_last_10m: prior10m, amount_ratio_to_user_avg: round(amount / Math.max(p.avg_amount, 1), 3),
  };
}
const toRow = (f: Features) => [f.amount, f.hour_of_day, f.distance_from_home_km, f.tx_count_last_10m, f.amount_ratio_to_user_avg];
const transform = (r: number[]) => [Math.log1p(r[0]), r[1], Math.log1p(r[2]), r[3], Math.log(Math.max(r[4], 1e-3))];

// ------------------------------------------------------------------ Isolation Forest (sklearn semantics)
type INode = { leaf: true; size: number } | { leaf: false; f: number; t: number; l: INode; r: INode };
const EULER = 0.5772156649;
const cFactor = (n: number) => (n > 2 ? 2 * (Math.log(n - 1) + EULER) - (2 * (n - 1)) / n : n === 2 ? 1 : 0);

class IsolationForest {
  private trees: INode[] = [];
  private psi = 256;
  constructor(private nTrees: number, private rng: Rng) {}
  fit(X: number[][]) {
    this.psi = Math.min(256, X.length);
    const maxDepth = Math.ceil(Math.log2(this.psi));
    for (let t = 0; t < this.nTrees; t++) this.trees.push(this.grow(this.rng.sample(X, this.psi), 0, maxDepth));
    return this;
  }
  private grow(X: number[][], depth: number, maxDepth: number): INode {
    if (depth >= maxDepth || X.length <= 1) return { leaf: true, size: X.length };
    const dims = X[0].length;
    const order = this.rng.sample(Array.from({ length: dims }, (_, i) => i), dims);
    for (const f of order) {
      let lo = Infinity, hi = -Infinity;
      for (const x of X) { if (x[f] < lo) lo = x[f]; if (x[f] > hi) hi = x[f]; }
      if (hi > lo) {
        const t = this.rng.uniform(lo, hi);
        const L = X.filter((x) => x[f] < t), R = X.filter((x) => x[f] >= t);
        return { leaf: false, f, t, l: this.grow(L, depth + 1, maxDepth), r: this.grow(R, depth + 1, maxDepth) };
      }
    }
    return { leaf: true, size: X.length };
  }
  private path(x: number[], n: INode, d: number): number {
    while (!n.leaf) { n = x[n.f] < n.t ? n.l : n.r; d++; }
    return d + cFactor(n.size);
  }
  /** sklearn's score_samples: -2^(-E[h(x)] / c(psi)) */
  scoreSamples(x: number[]) {
    let sum = 0;
    for (const t of this.trees) sum += this.path(x, t, 0);
    return -Math.pow(2, -(sum / this.trees.length) / cFactor(this.psi));
  }
}

function percentile(sorted: number[], q: number) {
  const i = (q / 100) * (sorted.length - 1), lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
function interp(x: number, xs: number[], ys: number[]) {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return ys[i - 1] + ((x - xs[i - 1]) / (xs[i] - xs[i - 1])) * (ys[i] - ys[i - 1]);
  return ys[ys.length - 1];
}

interface MLResult { raw_score: number; normalized: number; risk: number }
class AnomalyDetector {
  private model!: IsolationForest;
  private ax: number[] = [];
  private ay = [0, 15, 35, 100];
  private lo: number[] = []; private hi: number[] = []; private iqr: number[] = [];
  train(n = S.ml_training_samples, seed = 42) {
    const rng = new Rng(seed);
    const profiles = generateProfiles(300, rng);
    const X: number[][] = [];
    for (let i = 0; i < n; i++) {
      const p = rng.choice(profiles), d = sampleNormal(p, rng);
      X.push(transform(toRow(buildFeatures(d.amount, d.local_hour, d.lat, d.lon, p, samplePriorCount(rng)))));
    }
    this.model = new IsolationForest(S.ml_n_estimators, rng).fit(X);
    const s = X.map((x) => -this.model.scoreSamples(x)).sort((a, b) => a - b);
    const p995 = percentile(s, 99.5);
    this.ax = [percentile(s, 50), percentile(s, 95), p995, p995 + 0.08];
    for (let f = 0; f < 5; f++) {
      const col = X.map((x) => x[f]).sort((a, b) => a - b);
      this.lo[f] = percentile(col, 0.5); this.hi[f] = percentile(col, 99.5);
      this.iqr[f] = Math.max(percentile(col, 75) - percentile(col, 25), 0.25);
    }
    this.lo[1] = 0; this.hi[1] = 23; // every hour is a valid hour; let the forest judge it
  }
  score(f: Features): MLResult {
    const x = transform(toRow(f));
    const raw = -this.model.scoreSamples(x);
    const iso = interp(raw, this.ax, this.ay);
    let excess = 0;
    for (let i = 0; i < 5; i++) excess = Math.max(excess, Math.max(x[i] - this.hi[i], this.lo[i] - x[i], 0) / this.iqr[i]);
    const env = 100 * (1 - Math.exp(-excess / 0.6));
    const risk = Math.max(iso, env);
    return { raw_score: round(raw, 4), normalized: round(risk / 100, 3), risk: round(risk, 1) };
  }
}

// ------------------------------------------------------------------ rules.py + scorer.py
interface Window { prior_count_velocity: number; prior_count_10m: number; last_country: string | null; last_city: string | null; last_lat: number | null; last_lon: number | null; last_ts_ms: number | null }
interface TxIn { id: string; card_id: string; amount: number; merchant: string; merchant_category: string; city: string; country: string; lat: number; lon: number; local_hour: number; ts: number; sim_pattern: string | null }
interface Hit { code: string; points: number; reason: string }

const money = (n: number, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
function fmtDuration(sec: number) {
  sec = Math.max(0, Math.floor(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  return s === 0 || m >= 5 ? `${m}m` : `${m}m ${s}s`;
}
function evaluateRules(tx: TxIn, p: Profile, w: Window): Hit[] {
  const hits: Hit[] = [];
  const count = w.prior_count_velocity + 1;
  if (count > S.rule_velocity_max_tx)
    hits.push({ code: "RULE_VELOCITY", points: S.rule_velocity_points, reason: `Velocity Attack (${count} tx in ${S.velocity_window_s}s, limit ${S.rule_velocity_max_tx})` });
  if (w.last_country && w.last_ts_ms != null && w.last_country !== tx.country) {
    const elapsed = (tx.ts - w.last_ts_ms) / 1000;
    if (elapsed <= S.geo_window_s) {
      const km = w.last_lat != null && w.last_lon != null ? `, ${money(haversineKm(w.last_lat, w.last_lon, tx.lat, tx.lon), 0)} km` : "";
      hits.push({ code: "RULE_GEO_JUMP", points: S.rule_geo_jump_points, reason: `Impossible Travel (${COUNTRY_LABEL[w.last_country] ?? w.last_country} -> ${COUNTRY_LABEL[tx.country] ?? tx.country} in ${fmtDuration(elapsed)}${km})` });
    }
  }
  if (p.tier === "standard" && tx.amount > S.rule_high_amount_threshold)
    hits.push({ code: "RULE_HIGH_AMOUNT", points: S.rule_high_amount_points, reason: `High Amount ($${money(tx.amount)} > $${money(S.rule_high_amount_threshold, 0)} on standard card)` });
  return hits;
}
const decide = (score: number): Decision => (score >= S.block_threshold ? "BLOCK" : score >= S.review_threshold ? "REVIEW" : "APPROVE");
function explainMl(f: Features, ml: MLResult) {
  const d: string[] = [];
  const r = f.amount_ratio_to_user_avg;
  if (r >= 4) d.push(`amount ${r.toFixed(1)}x user avg`);
  else if (r <= 0.08) d.push(`micro amount ${r.toFixed(2)}x avg`);
  if (f.distance_from_home_km >= 500) d.push(`${money(f.distance_from_home_km, 0)} km from home`);
  if (f.hour_of_day <= 5) d.push(`${String(f.hour_of_day).padStart(2, "0")}:00 local`);
  if (f.tx_count_last_10m >= 6) d.push(`${f.tx_count_last_10m} tx in 10m`);
  return `ML Anomaly Score: ${ml.normalized.toFixed(2)}${d.length ? ` (${d.join(", ")})` : ""}`;
}

// ------------------------------------------------------------------ the in-browser "server"
type Listener = (m: WSMessage) => void;
type Pattern = "GEO_JUMP" | "CARD_TESTING" | "HIGH_VALUE";
const PATTERNS: Pattern[] = ["GEO_JUMP", "CARD_TESTING", "HIGH_VALUE"];

export interface DemoSnapshot extends Snapshot { traffic: TrafficPoint[] }

class DemoServer {
  private rng = new Rng(7);
  private profiles = generateProfiles(S.sim_cardholders, this.rng);
  private byCard = new Map(this.profiles.map((p) => [p.card_id, p]));
  private detector = new AnomalyDetector();
  private listeners = new Set<Listener>();
  // event queue driven by a clock that is either "virtual" (warm-up) or wall time
  private queue: { at: number; fn: () => void }[] = [];
  private now = Date.now();
  private live = false;
  // simulator state
  private running = true;
  private tps = S.sim_default_tps;
  private fraudRate = S.sim_default_fraud_rate;
  private generated = 0;
  private fraudInjected = 0;
  private busyUntil = new Map<string, number>();
  // redis replacements
  private vel = new Map<string, number[]>();
  private last = new Map<string, { country: string; city: string; lat: number; lon: number; ts: number }>();
  // persistence + metrics
  private recent: Transaction[] = [];
  private pending = new Map<string, Transaction>();
  private events: number[] = [];
  private latency: number[] = [];
  private m = { total: 0, blocked: 0, review: 0, pendingReviews: 0, blockedAmount: 0, fraudTotal: 0, fraudFlagged: 0, normalTotal: 0, normalFlagged: 0 };
  private traffic: TrafficPoint[] = [];

  constructor() {
    this.detector.train();
    // Warm-up: replay the last three minutes of traffic in virtual time, so the
    // console opens with history, a review queue and real KPIs.
    const end = Date.now();
    this.now = end - 180_000;
    this.scheduleArrival();
    for (let i = 0; i < 4; i++) this.at(this.now + 20_000 + i * 38_000, () => this.spawn(PATTERNS[i % 3]));
    const bucketStart = end - 60_000;
    this.drain(end, (tx) => {
      if (tx.ts < bucketStart) return;
      const idx = Math.min(59, Math.floor((tx.ts - bucketStart) / 1000));
      while (this.traffic.length <= idx) this.traffic.push({ time: new Date(bucketStart + this.traffic.length * 1000).toLocaleTimeString("en-GB", { minute: "2-digit", second: "2-digit" }), approve: 0, review: 0, block: 0 });
      this.traffic[idx][tx.decision.toLowerCase() as "approve"] += 1;
    });
    this.live = true;
    setInterval(() => { this.drain(Date.now()); }, 50);
    setInterval(() => this.emit({ type: "stats", data: this.stats() }), 1000);
  }

  // ---------------------------------------------------------------- scheduling
  private at(t: number, fn: () => void) { this.queue.push({ at: t, fn }); this.queue.sort((a, b) => a.at - b.at); }
  private after(sec: number, fn: () => void) { this.at(this.now + sec * 1000, fn); }
  private onTx?: (tx: Transaction & { ts: number }) => void;
  private drain(until: number, onTx?: (tx: Transaction & { ts: number }) => void) {
    this.onTx = onTx;
    while (this.queue.length && this.queue[0].at <= until) {
      const e = this.queue.shift()!;
      this.now = e.at;
      e.fn();
    }
    this.now = until;
    this.onTx = undefined;
  }

  // ---------------------------------------------------------------- generator.py
  private arrivalPending = false;
  private scheduleArrival() {
    if (this.arrivalPending) return;
    this.arrivalPending = true;
    const delay = Math.min(this.rng.expo(this.tps), 5 / this.tps);
    this.after(delay, () => {
      this.arrivalPending = false;
      if (this.running) {
        if (this.rng.random() < this.fraudRate) this.spawn(this.rng.choice(PATTERNS));
        else {
          const p = this.pickCard(S.sim_normal_card_cooldown_s);
          if (p) this.publish(p, sampleNormal(p, this.rng));
        }
      }
      if (this.running) this.scheduleArrival();
    });
  }
  private pickCard(holdS: number) {
    for (let i = 0; i < 25; i++) {
      const p = this.rng.choice(this.profiles);
      if ((this.busyUntil.get(p.card_id) ?? 0) <= this.now) { this.busyUntil.set(p.card_id, this.now + holdS * 1000); return p; }
    }
    return null;
  }
  private spawn(pattern: Pattern, delay = 0) {
    this.after(delay, () => {
      const p = this.pickCard(pattern === "GEO_JUMP" ? 1900 : 700);
      if (!p) return;
      this.fraudInjected += 1;
      if (pattern === "GEO_JUMP") this.geoJump(p);
      else if (pattern === "CARD_TESTING") this.cardTesting(p);
      else this.highValue(p);
    });
  }
  private geoJump(p: Profile) {
    this.publish(p, sampleNormal(p, this.rng));
    const country = this.rng.choice(Object.keys(CITIES).filter((c) => c !== p.home_country));
    const [city, lat, lon] = this.rng.choice(CITIES[country]);
    const cat = CATEGORIES[this.rng.choice(["electronics", "fashion", "online_retail", "travel"])];
    const times = this.rng.choice([1, 1, 2]);
    let t = this.rng.uniform(2, 8);
    for (let i = 0; i < times; i++) {
      this.after(t, () => this.publish(p, {
        amount: round(p.avg_amount * this.rng.uniform(1.5, 5), 2), merchant: this.rng.choice(cat.merchants), category: cat.name,
        city, country, lat: round(lat + this.rng.uniform(-0.03, 0.03), 5), lon: round(lon + this.rng.uniform(-0.03, 0.03), 5),
        local_hour: this.rng.randint(9, 22),
      }, "GEO_JUMP"));
      t += this.rng.uniform(3, 10);
    }
  }
  private cardTesting(p: Profile) {
    const merchant = this.rng.choice(CARD_TESTING_MERCHANTS);
    const base = sampleNormal(p, this.rng);
    let t = 0;
    const n = this.rng.randint(4, 6);
    for (let i = 0; i < n; i++) {
      this.after(t, () => this.publish(p, { ...base, amount: round(this.rng.uniform(1, 3), 2), merchant, category: "online_retail" }, "CARD_TESTING"));
      t += this.rng.uniform(2, 9);
    }
  }
  private highValue(p: Profile) {
    const cat = CATEGORIES[this.rng.choice(["electronics", "travel", "fashion"])];
    const base = sampleNormal(p, this.rng);
    this.publish(p, { ...base, amount: round(p.avg_amount * this.rng.uniform(10, 15), 2), merchant: this.rng.choice(cat.merchants), category: cat.name, local_hour: this.rng.randint(1, 4) }, "HIGH_VALUE");
  }

  // ---------------------------------------------------------------- processor.py
  private publish(p: Profile, d: Draft, pattern: Pattern | null = null) {
    this.generated += 1;
    const tx: TxIn = { id: this.rng.uuid(), card_id: p.card_id, ...d, merchant_category: d.category, ts: this.now, sim_pattern: pattern };
    const t0 = performance.now();
    const w = this.recordAndGetWindow(tx);
    const f = buildFeatures(tx.amount, tx.local_hour, tx.lat, tx.lon, p, w.prior_count_10m);
    const hits = evaluateRules(tx, p, w);
    const ml = this.detector.score(f);
    const rulePts = hits.reduce((a, h) => a + h.points, 0);
    const score = Math.trunc(Math.min(100, Math.round(rulePts + ml.risk * S.ml_weight)));
    const reasons = hits.map((h) => h.reason);
    if (ml.normalized >= 0.25 || hits.length) reasons.push(explainMl(f, ml));
    const decision = decide(score);
    const processing_ms = round(performance.now() - t0, 2);

    const row: Transaction & { ts: number } = {
      id: tx.id, card_id: tx.card_id, cardholder_name: p.name, card_tier: p.tier, amount: tx.amount, currency: "USD",
      merchant: tx.merchant, merchant_category: tx.merchant_category, city: tx.city, country: tx.country, lat: tx.lat, lon: tx.lon,
      local_hour: tx.local_hour, timestamp: new Date(tx.ts).toISOString(), ts: tx.ts,
      rule_score: rulePts, ml_score: ml.risk, risk_score: score, decision, triggered_rules: hits.map((h) => h.code), triggered_reasons: reasons,
      features: { ...f, ml_raw_score: ml.raw_score },
      user_baseline: {
        avg_amount: p.avg_amount, home_city: p.home_city, home_country: p.home_country, tier: p.tier, typical_categories: p.categories,
        prior_tx_last_60s: w.prior_count_velocity, previous_location: w.last_city ? `${w.last_city}, ${w.last_country}` : null,
      },
      processing_ms, review_status: decision === "REVIEW" ? "PENDING" : null, final_decision: decision,
      reviewed_by: null, reviewed_at: null, sim_pattern: pattern,
    };
    this.record(row);
    this.recent.unshift(row);
    if (this.recent.length > 150) this.recent.pop();
    if (row.review_status === "PENDING") this.pending.set(row.id, row);
    this.onTx?.(row);
    if (this.live) this.emit({ type: "transaction", data: row });
  }
  private recordAndGetWindow(tx: TxIn): Window {
    const times = (this.vel.get(tx.card_id) ?? []).filter((t) => t > tx.ts - S.feature_window_s * 1000);
    const w: Window = {
      prior_count_velocity: times.filter((t) => t >= tx.ts - S.velocity_window_s * 1000).length,
      prior_count_10m: times.length,
      last_country: null, last_city: null, last_lat: null, last_lon: null, last_ts_ms: null,
    };
    const prev = this.last.get(tx.card_id);
    if (prev && tx.ts - prev.ts <= (S.geo_window_s + 60) * 1000)
      Object.assign(w, { last_country: prev.country, last_city: prev.city, last_lat: prev.lat, last_lon: prev.lon, last_ts_ms: prev.ts });
    times.push(tx.ts);
    this.vel.set(tx.card_id, times);
    this.last.set(tx.card_id, { country: tx.country, city: tx.city, lat: tx.lat, lon: tx.lon, ts: tx.ts });
    return w;
  }

  // ---------------------------------------------------------------- realtime.Metrics
  private record(tx: Transaction & { ts: number }) {
    this.events.push(tx.ts);
    if (this.events.length > 10_000) this.events.shift();
    this.latency.push(tx.processing_ms);
    if (this.latency.length > 500) this.latency.shift();
    const m = this.m;
    m.total += 1;
    const flagged = tx.decision !== "APPROVE";
    if (tx.decision === "BLOCK") { m.blocked += 1; m.blockedAmount += tx.amount; }
    else if (tx.decision === "REVIEW") { m.review += 1; m.pendingReviews += 1; }
    if (tx.sim_pattern) { m.fraudTotal += 1; m.fraudFlagged += +flagged; } else { m.normalTotal += 1; m.normalFlagged += +flagged; }
  }
  private stats(): Stats {
    const now = this.live ? Date.now() : this.now;
    const recent = this.events.filter((t) => now - t <= 5000).length;
    const lat = [...this.latency].sort((a, b) => a - b);
    const m = this.m;
    return {
      tps: round(recent / 5, 2), total_processed: m.total, total_blocked: m.blocked, total_review: m.review, pending_reviews: m.pendingReviews,
      blocked_amount: round(m.blockedAmount, 2), flagged_rate: m.total ? round((m.blocked + m.review) / m.total, 4) : 0,
      avg_latency_ms: lat.length ? round(lat.reduce((a, b) => a + b, 0) / lat.length, 2) : 0,
      p95_latency_ms: lat.length ? round(lat[Math.floor(0.95 * (lat.length - 1))], 2) : 0,
      detection_rate: m.fraudTotal ? round(m.fraudFlagged / m.fraudTotal, 4) : null,
      false_positive_rate: m.normalTotal ? round(m.normalFlagged / m.normalTotal, 4) : null,
    };
  }
  private sim(): SimulatorState {
    return { running: this.running, tps: this.tps, fraud_rate: this.fraudRate, max_tps: S.sim_max_tps, generated: this.generated, fraud_injected: this.fraudInjected };
  }

  // ---------------------------------------------------------------- public API (was REST + WebSocket)
  private emit(m: WSMessage) { this.listeners.forEach((l) => l(m)); }
  subscribe(l: Listener) {
    this.listeners.add(l);
    const snap: DemoSnapshot = {
      recent: this.recent.slice(0, 100), review_queue: [...this.pending.values()].sort((a, b) => b.risk_score - a.risk_score),
      stats: this.stats(), simulator: this.sim(), traffic: this.traffic,
    };
    l({ type: "snapshot", data: snap });
    return () => this.listeners.delete(l);
  }
  updateSimulator(u: Partial<Pick<SimulatorState, "running" | "tps" | "fraud_rate">>) {
    if (u.tps != null) this.tps = Math.min(u.tps, S.sim_max_tps);
    if (u.fraud_rate != null) this.fraudRate = u.fraud_rate;
    if (u.running === true && !this.running) { this.running = true; this.now = Date.now(); this.scheduleArrival(); }
    else if (u.running === false) this.running = false;
    const s = this.sim();
    this.emit({ type: "simulator", data: s });
    return s;
  }
  burst(size: number) {
    const patterns = Array.from({ length: size }, (_, i) => PATTERNS[i % 3]);
    for (let i = patterns.length - 1; i > 0; i--) { const j = Math.floor(this.rng.random() * (i + 1)); [patterns[i], patterns[j]] = [patterns[j], patterns[i]]; }
    this.now = Date.now();
    patterns.forEach((p, i) => this.spawn(p, i * 0.35));
    this.emit({ type: "simulator", data: this.sim() });
    return { injected: patterns.length, patterns };
  }
  review(id: string, action: "APPROVE" | "BLOCK") {
    const tx = this.pending.get(id);
    if (!tx) throw new Error("Transaction is not pending review");
    this.pending.delete(id);
    tx.final_decision = action;
    tx.review_status = action === "BLOCK" ? "CONFIRMED_FRAUD" : "CONFIRMED_LEGIT";
    tx.reviewed_by = "soc-analyst";
    tx.reviewed_at = new Date().toISOString();
    this.m.pendingReviews = Math.max(0, this.m.pendingReviews - 1);
    if (action === "BLOCK") { this.m.blocked += 1; this.m.blockedAmount += tx.amount; }
    const updated = { ...tx };
    this.emit({ type: "review_update", data: updated });
    this.emit({ type: "stats", data: this.stats() });
    return updated;
  }
}

let server: DemoServer | null = null;
export const demoServer = () => (server ??= new DemoServer());
