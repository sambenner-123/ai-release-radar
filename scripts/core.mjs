// Core logic: turn Polymarket events into per-model release-date curves.
// Pure functions only (no network, no files), shared by the hourly job and the page.

export const LABS = [
  { id: 'openai',    name: 'OpenAI',    tags: ['openai', 'gpt', 'chatgpt', 'gpt-releases'], re: /\b(gpt|openai|chatgpt|sora)\b/i },
  { id: 'anthropic', name: 'Anthropic', tags: ['anthropic', 'claude'],                     re: /\b(claude|anthropic|opus|sonnet|haiku|fable|mythos)\b/i },
  { id: 'google',    name: 'Google',    tags: ['google', 'gemini', 'deepmind'],            re: /\b(gemini|google|deepmind)\b/i },
  { id: 'xai',       name: 'xAI',       tags: ['xai', 'grok', 'spacexai'],                 re: /\b(grok|xai)\b/i },
  { id: 'meta',      name: 'Meta',      tags: ['meta', 'llama', 'muse-spark', 'muse'],     re: /\b(muse|llama|meta)\b/i },
  { id: 'deepseek',  name: 'DeepSeek',  tags: ['deepseek'],                                re: /\bdeepseek\b/i },
];

// Which prices we trust.
export const QUALITY = {
  maxSpread: 0.15,        // bid-ask wider than 15 points = price isn't meaningful...
  bigVolume: 5000,        // ...unless the market has traded at least this much
  bucketSumMin: 0.85,     // a set of daily "released on" buckets must sum to ~100%
  bucketSumMax: 1.2,      //   (brand-new sets often sit at 300-400% before anyone trades)
  thinWeight: 1,          // weight of a thinly traded price (a liquid one counts its $ volume)
};

const RELEASE_RE = /\b(released|made available)\s+(by|on)\b/i;
const DAY = 86400000;
const HOUR = 3600000;

export function labFor(event) {
  const tags = (event.tags || []).map(t => (typeof t === 'string' ? t : t.slug));
  for (const lab of LABS) if (lab.tags.some(t => tags.includes(t))) return lab.id;
  for (const lab of LABS) if (lab.re.test(event.title)) return lab.id;
  return null;
}

export function isReleaseEvent(event) {
  return RELEASE_RE.test(event.title || '');
}

export function modelName(title) {
  return title.replace(/\s*(released|made available)\s+(by|on)\b.*$/i, '').trim();
}

// Tidier label for the dashboard: "Next Google Gemini Pro Model" -> "Next Gemini Pro"
export function displayName(title) {
  return modelName(title).replace(/\bGoogle\s+/, '').replace(/\s+Model\b/, '').replace(/\s{2,}/g, ' ').trim();
}

// "Next Muse Spark Model (1.4+)" and "Next Muse Spark (1.4+)" -> same key
export function modelKey(title) {
  return modelName(title)
    .toLowerCase()
    .replace(/\b(next|the|model|google|meta|alibaba)\b/g, ' ')
    .replace(/[^a-z0-9.+]/g, '');
}

// Markets for the same day close at different clock times (23:59 UTC vs 23:59 New York).
// Snap every deadline to the end of its New York calendar day so they line up.
export function deadline(endDate) {
  const d = new Date(Date.parse(endDate) - 5 * HOUR);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59) + 5 * HOUR;
}

function yesPrice(m) {
  let p = m.outcomePrices;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch { p = null; } }
  const v = Array.isArray(p) ? parseFloat(p[0]) : NaN;
  return Number.isFinite(v) ? v : null;
}

function spreadOf(m) {
  const b = Number(m.bestBid), a = Number(m.bestAsk);
  return Number.isFinite(b) && Number.isFinite(a) && m.bestBid != null && m.bestAsk != null ? a - b : null;
}

export function isLiquid(m, Q = QUALITY) {
  const s = spreadOf(m);
  return (m.volumeNum || 0) >= Q.bigVolume || (s != null && s <= Q.maxSpread);
}

const isNoReleaseBucket = m =>
  /^no release/i.test(m.groupItemTitle || '') || /will there be no\b/i.test(m.question || '');

export function marketKind(event, m) {
  if (!event.negRisk) return 'by';
  return isNoReleaseBucket(m) ? 'none' : 'on';
}

const openMarkets = (event, now) => (event.markets || []).filter(m =>
  !m.closed && yesPrice(m) !== null && deadline(m.endDate) > now);

// Points (t = deadline, p = P(released by t), w = weight) from one event.
// Returns { points, dropped } where dropped says why markets were ignored.
export function eventPoints(event, now, Q = QUALITY) {
  const open = openMarkets(event, now);
  if (!open.length) return { points: [], dropped: 0, thin: 0, reason: null };

  if (event.negRisk) {
    // Mutually exclusive daily buckets + a "no release by X" catch-all.
    const buckets = open.filter(m => !isNoReleaseBucket(m))
      .sort((a, b) => deadline(a.endDate) - deadline(b.endDate));
    const none = open.find(isNoReleaseBucket);
    const total = buckets.reduce((s, m) => s + yesPrice(m), 0) + (none ? yesPrice(none) : 0);
    if (!none || total < Q.bucketSumMin || total > Q.bucketSumMax)
      return { points: [], dropped: open.length, thin: 0, reason: `daily prices sum to ${Math.round(total * 100)}%` };
    const w = open.reduce((s, m) => s + (m.volumeNum || 0), 0) + 1;
    let cum = 0;
    // One point per day. The "no release by X" price is already implied by the last
    // bucket's cumulative total, so it isn't added again (that would double its weight).
    const points = buckets.map(m => {
      cum += yesPrice(m) / total;
      return { t: deadline(m.endDate), p: Math.min(cum, 1), w };
    });
    if (!points.length) points.push({ t: deadline(none.endDate), p: Math.max(0, 1 - yesPrice(none)), w });
    return { points, dropped: 0, thin: 0, reason: null };
  }
  // Cumulative "released by <date>?" ladder. Well-traded prices are weighted by volume;
  // thinly traded ones get a token weight, so they only fill gaps where nothing better exists.
  return {
    points: open.map(m => ({ t: deadline(m.endDate), p: yesPrice(m),
      w: isLiquid(m, Q) ? (m.volumeNum || 0) + 1 : Q.thinWeight })),
    dropped: 0,
    thin: open.filter(m => !isLiquid(m, Q)).length,
    reason: null,
  };
}

// Weighted isotonic regression (pool-adjacent-violators): P(by t) can't fall as t grows.
// Points on the same deadline are averaged (by weight) first.
export function isotonic(points) {
  const byT = new Map();
  for (const pt of points) {
    const cur = byT.get(pt.t);
    if (!cur) byT.set(pt.t, { t: pt.t, p: pt.p, w: pt.w });
    else { const w = cur.w + pt.w; cur.p = (cur.p * cur.w + pt.p * pt.w) / w; cur.w = w; }
  }
  const pts = [...byT.values()].sort((a, b) => a.t - b.t);
  const blocks = [];
  for (const pt of pts) {
    blocks.push({ ts: [pt.t], p: pt.p, w: pt.w });
    while (blocks.length > 1 && blocks[blocks.length - 2].p > blocks[blocks.length - 1].p) {
      const b = blocks.pop(), a = blocks.pop();
      const w = a.w + b.w;
      blocks.push({ ts: a.ts.concat(b.ts), p: (a.p * a.w + b.p * b.w) / w, w });
    }
  }
  const out = [];
  for (const b of blocks) for (const t of b.ts) out.push({ t, p: b.p });
  return out;
}

// P(released by `target`), interpolating survival at a constant hazard between points.
// Past the last market deadline we don't guess: we return that deadline's probability
// as a floor (atLeast: true), since P(by t) can only grow with t.
export function probBy(curve, now, target) {
  const pts = [{ t: now, p: 0 }, ...curve.filter(c => c.t > now)];
  if (pts.length < 2) return { p: null, atLeast: false };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (target <= b.t) {
      const f = (target - a.t) / (b.t - a.t);
      const Sa = 1 - a.p, Sb = 1 - b.p;
      if (Sa <= 0) return { p: 1, atLeast: false };
      if (Sb <= 0) return { p: a.p + f * (b.p - a.p), atLeast: false };
      return { p: 1 - Sa * Math.pow(Sb / Sa, f), atLeast: false };
    }
  }
  return { p: pts[pts.length - 1].p, atLeast: true };
}

// Date by which the market thinks release is 50/50.
export function medianDate(curve, now) {
  const pts = [{ t: now, p: 0 }, ...curve.filter(c => c.t > now)];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (b.p >= 0.5) {
      const Sa = 1 - a.p, Sb = 1 - b.p;
      const f = Sb <= 0 ? (0.5 - a.p) / (b.p - a.p) : Math.log(0.5 / Sa) / Math.log(Sb / Sa);
      return a.t + f * (b.t - a.t);
    }
  }
  return null;
}

export function buildModels(events, now, Q = QUALITY) {
  const groups = new Map();
  for (const ev of events) {
    if (!isReleaseEvent(ev)) continue;
    const lab = labFor(ev);
    if (!lab) continue;
    const key = modelKey(ev.title);
    if (!groups.has(key)) groups.set(key, { key, lab, events: [] });
    groups.get(key).events.push(ev);
  }

  const models = [];
  for (const g of groups.values()) {
    const results = g.events.map(ev => eventPoints(ev, now, Q));
    const points = results.flatMap(r => r.points);
    const dropped = results.reduce((s, r) => s + r.dropped, 0);
    const thinCount = results.reduce((s, r) => s + (r.thin || 0), 0);
    const notes = [...new Set(results.map(r => r.reason).filter(Boolean))];
    if (!points.length) continue;
    // Nothing well traded at all: the curve rests on thin prices only.
    const lowConfidence = points.every(pt => pt.w <= Q.thinWeight);
    const curve = isotonic(points);
    const p7 = probBy(curve, now, now + 7 * DAY);
    const p30 = probBy(curve, now, now + 30 * DAY);
    const main = [...g.events].sort((a, b) => (b.volume || 0) - (a.volume || 0))[0];
    const markets = g.events.flatMap(ev => openMarkets(ev, now).map(m => ({
      id: String(m.id),
      q: m.question,
      kind: marketKind(ev, m),
      deadline: deadline(m.endDate),
      price: yesPrice(m),
      vol: Math.round(m.volumeNum || 0),
      spread: spreadOf(m),
      liquid: isLiquid(m, Q),
      d1: m.oneDayPriceChange ?? null,
      url: `https://polymarket.com/event/${ev.slug}`,
    })));
    const volume = markets.reduce((s, m) => s + m.vol, 0);
    models.push({
      key: g.key,
      name: displayName(main.title),
      lab: g.lab,
      p7: round(p7.p), p7AtLeast: p7.atLeast,
      p30: round(p30.p), p30AtLeast: p30.atLeast,
      median: medianDate(curve, now),
      lastDeadline: curve.length ? curve[curve.length - 1].t : null,
      curve: curve.map(c => ({ t: c.t, p: round(c.p) })),
      volume,
      thin: lowConfidence || volume < 2000,
      lowConfidence,
      ignored: dropped,
      thinUsed: thinCount,
      notes,
      url: `https://polymarket.com/event/${main.slug}`,
      markets,
    });
  }
  return models.sort((a, b) => (b.p30 ?? 0) - (a.p30 ?? 0));
}

// Per lab: its single most likely model in the next 30 days. (Combining a lab's models
// as if independent overstates it badly — "next Opus" and "next Sonnet" move together.)
export function labSummary(models) {
  return LABS.map(lab => {
    const ms = models.filter(m => m.lab === lab.id && m.p30 != null);
    const top = [...ms].sort((a, b) => b.p30 - a.p30)[0] || null;
    return { id: lab.id, name: lab.name, best: top ? top.p30 : null, bestAtLeast: top ? top.p30AtLeast : false,
      top: top ? top.key : null, count: ms.length };
  });
}

function round(v) { return v == null ? null : Math.round(v * 1000) / 1000; }

// ---------- Changes over time & big-move detection ----------
export const THRESHOLDS = {
  model24h: 0.15,      // a model's 7- or 30-day odds move 15+ points vs ~a day ago
  modelLastRun: 0.10,  // ...or 10+ points since the previous run (if that was < 12h ago)
  market24h: 0.15,     // a single liquid "released by" market moves 15+ points in 24h
  marketMinVol: 2500,  // ...with at least $2.5k traded
  marketMaxSpread: 0.10, // ...and a bid-ask spread of 10 points or less
  dedupeHours: 24,     // don't repeat the same alert within this window
  keepDays: 3,         // drop alerts older than this
};

// The snapshot closest to `target` (within `tol`), as { i, ts } or null.
export function snapshotNear(history, target, tol) {
  let best = null, gap = Infinity;
  history.ts.forEach((t, i) => { const g = Math.abs(t - target); if (g < gap) { gap = g; best = i; } });
  return best != null && gap <= tol ? { i: best, ts: history.ts[best] } : null;
}

export function valueAt(history, key, field, target, tol) {
  const snap = snapshotNear(history, target, tol);
  const s = history.series[key];
  if (!snap || !s) return null;
  const v = s[field][snap.i];
  return v == null ? null : { v, ts: snap.ts };
}

// Change vs roughly a day ago. GitHub's scheduler can skip hours, so accept any
// snapshot 16-32h old and report how long the window actually was.
export function dayChange(history, m, field, now) {
  const ref = valueAt(history, m.key, field, now - DAY, 8 * HOUR);
  if (!ref || m[field] == null) return null;
  return { d: round(m[field] - ref.v), hours: Math.round((now - ref.ts) / HOUR), from: ref.v };
}

export function detectMoves(models, history, now, T = THRESHOLDS) {
  const alerts = [];
  const lastTs = history.ts.length ? history.ts[history.ts.length - 1] : null;
  for (const m of models) {
    for (const field of ['p30', 'p7']) {
      if (m[field] == null) continue;
      const day = dayChange(history, m, field, now);
      if (day && Math.abs(day.d) >= T.model24h) {
        alerts.push(alert(m, field, day.from, m[field], `${day.hours}h`, now));
      } else if (lastTs && now - lastTs < 12 * HOUR) {
        const prev = valueAt(history, m.key, field, lastTs, 60000);
        if (prev && Math.abs(m[field] - prev.v) >= T.modelLastRun)
          alerts.push(alert(m, field, prev.v, m[field], `${Math.max(1, Math.round((now - lastTs) / HOUR))}h`, now));
      }
    }
    for (const mk of m.markets) {
      if (mk.kind !== 'by' || mk.d1 == null || Math.abs(mk.d1) < T.market24h) continue;
      if (mk.vol < T.marketMinVol || mk.spread == null || mk.spread > T.marketMaxSpread) continue;
      if (mk.deadline - now < DAY) continue;   // markets in their last day collapse to 0/100 anyway
      alerts.push({
        id: `market:${mk.id}:${mk.d1 > 0 ? 'up' : 'down'}`,
        kind: 'market', ts: now, lab: m.lab, model: m.name, key: m.key,
        text: mk.q, from: round(mk.price - mk.d1), to: round(mk.price), window: '24h', url: mk.url,
      });
    }
  }
  return alerts;
}

function alert(m, field, from, to, window, now) {
  const horizon = field === 'p7' ? '7 days' : '30 days';
  return {
    id: `model:${m.key}:${field}:${to > from ? 'up' : 'down'}`,
    kind: 'model', ts: now, lab: m.lab, model: m.name, key: m.key,
    text: `${m.name}: chance of release within ${horizon}`,
    from: round(from), to: round(to), window, url: m.url,
  };
}

export function mergeAlerts(existing, fresh, now, T = THRESHOLDS, max = 200) {
  const recent = new Map();
  for (const a of existing) if (now - a.ts < T.dedupeHours * HOUR && !recent.has(a.id)) recent.set(a.id, a);
  const added = fresh.filter(a => !recent.has(a.id));
  const all = [...added, ...existing].filter(a => now - a.ts < T.keepDays * DAY).slice(0, max);
  return { added, all };
}

// Appends a snapshot. Runs closer together than `minGap` replace the last snapshot
// instead, so frequent runs don't bloat the file.
export function appendHistory(history, models, now, keepDays = 45, minGap = 45 * 60000) {
  const h = { ts: [...history.ts], series: JSON.parse(JSON.stringify(history.series)) };
  const replace = h.ts.length && now - h.ts[h.ts.length - 1] < minGap;
  if (replace) {
    h.ts[h.ts.length - 1] = now;
    for (const s of Object.values(h.series)) { s.p7.pop(); s.p30.pop(); }
  } else h.ts.push(now);
  const n = h.ts.length;
  for (const m of models) {
    if (!h.series[m.key]) h.series[m.key] = { name: m.name, lab: m.lab, p7: Array(n - 1).fill(null), p30: Array(n - 1).fill(null) };
    const s = h.series[m.key];
    s.name = m.name; s.lab = m.lab;
    while (s.p7.length < n - 1) { s.p7.push(null); s.p30.push(null); }
    s.p7.push(m.p7); s.p30.push(m.p30);
  }
  for (const s of Object.values(h.series)) {
    while (s.p7.length < n) s.p7.push(null);
    while (s.p30.length < n) s.p30.push(null);
  }
  const cutoff = now - keepDays * DAY;
  const drop = h.ts.findIndex(t => t >= cutoff);
  if (drop > 0) {
    h.ts = h.ts.slice(drop);
    for (const s of Object.values(h.series)) { s.p7 = s.p7.slice(drop); s.p30 = s.p30.slice(drop); }
  }
  for (const [k, s] of Object.entries(h.series)) if (s.p30.every(v => v == null)) delete h.series[k];
  return h;
}
