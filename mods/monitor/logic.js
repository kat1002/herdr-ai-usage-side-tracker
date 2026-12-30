// Parsing and formatting for the monitor mod. Pure: imported by the mod, the collector (node) and the tests.

// User settings (settings.json). Colors are "#rrggbb" or a theme token name.
export const DEFAULT_SETTINGS = {
  colors: { normal: "accent", warning: "ansi3", critical: "ansi1" },
  wkOpacity: 0.55,
  thresholds: { sysWarn: 85, sysCrit: 95, usageCrit: 90, usageWarnNull: 70, usageWarnMin: 50, usageAhead: 10 },
  style: "ring",
  compact: null,
};

const THEME_TOKENS = new Set([
  "accent", "foreground", "background", "muted", "dim", "border", "surface", "hover",
  ...Array.from({ length: 16 }, (_, i) => `ansi${i}`),
]);

// Anything missing or invalid keeps its default; numbers out of range are clamped.
export function sanitizeSettings(raw) {
  const d = DEFAULT_SETTINGS;
  const number = (v, fallback, max) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(0, v)) : fallback);
  const color = (v, fallback) => (THEME_TOKENS.has(v) || /^#[0-9a-f]{6}$/i.test(v) ? v : fallback);
  return {
    colors: Object.fromEntries(Object.entries(d.colors).map(([key, v]) => [key, color(raw?.colors?.[key], v)])),
    wkOpacity: number(raw?.wkOpacity, d.wkOpacity, 1),
    thresholds: Object.fromEntries(
      Object.entries(d.thresholds).map(([key, v]) => [key, number(raw?.thresholds?.[key], v, 100)])),
    style: raw?.style === "bar" ? "bar" : d.style,
    compact: raw?.compact === "narrow" || raw?.compact === "rail" ? raw.compact : d.compact,
  };
}

// System meters.
// Safe as a `map` callback: an index is not settings.
export const systemLevel = (pct, settings) => {
  const th = settings?.thresholds ?? DEFAULT_SETTINGS.thresholds;
  return pct >= th.sysCrit ? "critical" : pct >= th.sysWarn ? "warning" : "normal";
};

// A usage window: red near the limit, yellow when spending runs ahead of the clock.
export function usageLevel(used, elapsedFraction, { thresholds: th } = DEFAULT_SETTINGS) {
  if (used >= th.usageCrit) return "critical";
  const ahead = elapsedFraction === null ? used >= th.usageWarnNull
    : used >= th.usageWarnMin && used - elapsedFraction * 100 > th.usageAhead;
  return ahead ? "warning" : "normal";
}

// The color of a level. `text` replaces the normal color where a number is drawn, not a graphic.
export function levelColor(t, level, { colors } = DEFAULT_SETTINGS, text = null) {
  if (level === "normal" && text !== null) return text;
  const value = colors[level];
  return value.startsWith("#") ? value : t[value] ?? t[DEFAULT_SETTINGS.colors[level]];
}

export const WINDOW_MS = { h5: 5 * 3600000, wk: 7 * 86400000 };

// Fraction of the window already gone, null when the reset time is absent or past.
export function elapsed(resetsAt, windowMs, now) {
  const left = new Date(resetsAt || NaN).getTime() - now;
  return left > 0 ? Math.max(0, 1 - left / windowMs) : null;
}

// The sidebar mods go compact under 160 px; under 200 px three full rings no longer fit.
// `compact` forces a smaller tier; a folded sidebar stays a rail.
export const tier = (width, compact = null) =>
  (width < 160 || compact === "rail" ? "rail" : compact === "narrow" || width < 200 ? "narrow" : "full");

const RING = 66;
// Three rings share the sidebar with a small gap between them.
export const ringSize = (width) => Math.min(RING, Math.floor(width / 3) - 4);

// The double ring at diameter d, in proportion to the 66 px one: weekly outside, 5 hour inside.
export function ringGeometry(d) {
  const k = d / RING;
  // Whole-pixel radii: a fractional arc radius (15.6 at d 49) drew the inner ring as a lens.
  return { d, mid: d / 2, stroke: 5 * k, tick: 3 * k, tickStroke: 1.5 * k, wk: Math.round(30 * k), h5: Math.round(21 * k) };
}

// Where a fraction of a turn lands on a circle, clockwise from 12 o'clock.
export function ringPoint(c, r, fraction) {
  const a = fraction * 2 * Math.PI;
  return [c + r * Math.sin(a), c - r * Math.cos(a)];
}

// End points of the arcs that cover `fraction` of a circle from 12 o'clock; none at 0. Past half
// a turn it is two arcs, so a full ring never ends where it starts.
export function arcEnds(c, r, fraction) {
  const f = Math.min(1, fraction);
  if (!(f > 0)) return [];
  return (f > 0.5 ? [0.5, f] : [f]).map((at) => ringPoint(c, r, at));
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const clamp = (v) => Math.min(100, Math.max(0, v));

export function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// Pools are { name, h5, wk }, each window { used (percent), resetsAt (ISO, ms or null) } or null;
// parseRecord and mergePools add the `known`, `scoped` and `live` flags.
// Only these fields leave the parsers, so account names and emails never do.
function addWindow(pools, name, key, used, resetsAt) {
  if (used === null) return;
  let pool = pools.find((p) => p.name === name);
  if (!pool) pools.push(pool = { name, h5: null, wk: null });
  if (!pool[key] || used > pool[key].used) pool[key] = { used: clamp(used), resetsAt: resetsAt || null };
}

const HOUR = 3600000;

// An omp limit's window key (null for one the rings do not show) and fraction used (null when unknown).
function ompLimit(limit) {
  const ms = num(limit?.window?.durationMs);
  const key = ms === null ? null : ms <= 6 * HOUR ? "h5" : ms >= 144 * HOUR && ms <= 192 * HOUR ? "wk" : null;
  const a = limit?.amount ?? {};
  return { key, fraction: num(a.usedFraction) ?? (num(a.used) !== null && a.limit > 0 ? a.used / a.limit : null) };
}

// `omp usage --json`. Returns null when nothing usable is in it.
export function parseOmp(text) {
  const reports = parseJson(text)?.reports;
  if (!Array.isArray(reports)) return null;
  const pools = [];
  const seen = {};
  for (const report of reports) {
    const provider = String(report?.provider ?? "unknown");
    // A second account of a provider gets its own pools.
    const n = seen[provider] = (seen[provider] ?? 0) + 1;
    for (const limit of Array.isArray(report?.limits) ? report.limits : []) {
      const { key, fraction } = ompLimit(limit);
      if (!key) continue;
      const tier = limit.scope?.tier ? ` ${limit.scope.tier}` : "";
      addWindow(pools, `${provider}${tier}${n > 1 ? ` #${n}` : ""}`, key, fraction === null ? null : fraction * 100, num(limit.window.resetsAt));
    }
  }
  return pools.length ? { pools } : null;
}

// Whether an omp report's metadata is Claude Code's `oauthAccount`: never another org, and the same
// user by account id, else email. The org alone decides only when neither side names a user.
function sameAccount(meta, account) {
  const same = (a, b) => (a && b ? String(a).toLowerCase() === String(b).toLowerCase() : null);
  const org = same(meta?.orgId, account.organizationUuid);
  if (org === false) return false;
  return same(meta?.accountId, account.accountUuid) ?? same(meta?.email, account.emailAddress) ?? org === true;
}

// The Anthropic report of `omp usage --json` for that account, as a Claude record. Null without a
// matching report, or when omp's answer is too old to count as current.
export function parseOmpClaude(text, account, now) {
  const reports = parseJson(text)?.reports;
  const report = Array.isArray(reports)
    ? reports.find((r) => r?.provider === "anthropic" && sameAccount(r.metadata, account)) : null;
  if (!report) return null;
  const limits = [];
  for (const limit of Array.isArray(report.limits) ? report.limits : []) {
    const { key, fraction } = ompLimit(limit);
    if (!key) continue;
    const window = key === "h5" ? "Session" : "Weekly";
    const tier = String(limit.scope?.tier ?? "");
    const at = num(limit.window.resetsAt);
    limits.push({
      label: tier ? `${tier[0].toUpperCase()}${tier.slice(1)} ${window}` : window,
      percent: fraction,
      resetsAt: at === null ? "" : new Date(at).toISOString(),
    });
  }
  const record = parseRecord(JSON.stringify({ ready: true, name: "Claude", limits, limitsFetchedAt: report.fetchedAt }), now);
  return record && !record.stale ? record : null;
}

// `agy usage`: tab separated group, window, REMAINING percent, reset time. The ring tracks Gemini, so
// every other pool is `scoped`.
export function parseAgy(text) {
  const pools = [];
  for (const line of String(text ?? "").split("\n")) {
    const [group, window, remaining, reset] = line.split("\t").map((s) => s?.trim());
    const key = /five hour/i.test(window) ? "h5" : /weekly/i.test(window) ? "wk" : null;
    const match = /^(\d+(?:\.\d+)?)%$/.exec(remaining ?? "");
    if (!group || !key || !match) continue;
    addWindow(pools, group.replace(/\s+models$/i, ""), key, 100 - Number(match[1]), reset);
  }
  for (const pool of pools) if (pool.name !== "Gemini") pool.scoped = true;
  return pools.length ? { pools } : null;
}

const STALE_MS = 30 * 60000;

// An Omarchy usage record (limits[].percent is 0..1). Returns null unless it is ready and has a
// limit or a balance. Model-scoped allowances ("<Model> Weekly") get pools of their own, marked
// `scoped`; `other` is the fullest limit of a record that has no 5 hour or weekly window.
export function parseRecord(text, now) {
  const r = parseJson(text);
  if (r?.ready !== true) return null;
  const pools = [];
  let account = false, other = null, scopedOther = null;
  for (const limit of Array.isArray(r.limits) ? r.limits : []) {
    const percent = num(limit?.percent);
    if (percent === null || percent < 0) continue;
    const label = String(limit.title || limit.label || "");
    const at = Date.parse(limit.resetsAt);
    // A window that has reset since it was measured is empty again.
    const expired = at <= now;
    const used = expired ? 0 : clamp(percent * 100);
    const resetsAt = expired || Number.isNaN(at) ? null : limit.resetsAt;
    const scoped = /^(.+) (Session|Weekly|Monthly)$/.exec(label);
    const window = scoped ? scoped[2] : label;
    const key = /^session|5[- ]?h(our)?\b/i.test(window) ? "h5" : /^weekly/i.test(window) ? "wk" : null;
    if (key) {
      const name = scoped ? scoped[1] : String(r.name || r.id);
      addWindow(pools, name, key, used, resetsAt);
      const pool = pools.find((p) => p.name === name);
      pool.known = true;
      if (scoped) pool.scoped = true;
      else account = true;
    } else if (scoped) {
      if (!scopedOther || used > scopedOther.used) scopedOther = { label, used, resetsAt };
    } else if (!other || used > other.used) other = { label, used, resetsAt };
  }
  other ??= scopedOther;
  const balance = pools.length || other ? null : num(r.balance?.remaining);
  if (!pools.length && !other && balance === null) return null;
  const record = { pools };
  if (!account && other) record.other = other;
  if (balance !== null) record.balance = balance;
  if (r.tierLabel) record.plan = String(r.tierLabel);
  if (r.usageStatusText) record.status = String(r.usageStatusText);
  const measuredAt = num(r.limitsFetchedAt);
  if (measuredAt > 0) record.measuredAt = measuredAt;
  if (r.limitsStale === true || (measuredAt > 0 && now - measuredAt > STALE_MS)) record.stale = true;
  return record;
}

// Tokens of the recent days over all raw records; Omarchy calls the field messageCount.
export function weekTokens(records) {
  let sum = 0;
  for (const record of records) {
    for (const day of Array.isArray(record?.recentDays) ? record.recentDays : []) sum += num(day?.messageCount) ?? 0;
  }
  return sum;
}

export function tokenText(n) {
  const [size, unit] = n >= 1e9 ? [1e9, "B"] : n >= 1e6 ? [1e6, "M"] : n >= 1e3 ? [1e3, "K"] : [1, ""];
  return `${(n / size).toFixed(1).replace(/\.0$/, "")}${unit}`;
}

// The record's pools with `agy usage`'s live non-Gemini pools added or put in their place.
export function mergePools(recordPools, extraPools) {
  let pools = recordPools ?? [];
  for (const extra of extraPools ?? []) {
    if (extra.name === "Gemini") continue;
    const same = (p) => poolName(p.name) === poolName(extra.name);
    const scoped = pools.some((p) => same(p) && p.scoped);
    pools = [...pools.filter((p) => !same(p)), { ...extra, ...(scoped && { scoped }), live: true }];
  }
  return pools;
}

// nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv,noheader,nounits (MiB), first GPU.
export function parseGpu(text) {
  const parts = String(text ?? "").split("\n")[0].split(",").map((s) => s.trim());
  if (parts.length < 3) return null;
  const total = Number(parts.pop()), used = Number(parts.pop());
  if (!(total > 0) || !(used >= 0)) return null;
  return { name: parts.join(", "), used, total };
}

// Percent busy between two cumulative samples; null without both, or when no time passed.
export function cpuPercent(prev, next) {
  if (!prev || !next) return null;
  const total = next.total - prev.total, busy = next.busy - prev.busy;
  return total > 0 ? clamp((busy / total) * 100) : null;
}

// A source keeps its last good value; `ok` false marks it stale.
export const emptySource = () => ({ data: null, ok: false, at: 0 });
export const applyResult = (prev, data, now) =>
  data === null || data === undefined ? { ...prev, ok: false } : { data, ok: true, at: now };

// The window with the highest used value over all pools, so its reset time comes with it.
export function pickWindow(pools, key) {
  let best = null;
  for (const pool of pools ?? []) {
    if (!pool.scoped && pool[key] && (!best || pool[key].used > best.used)) best = pool[key];
  }
  return best;
}

export const poolName = (name) => name.replace("Claude and GPT", "Claude/GPT");
// A record's window at 0% without a reset is a reset one, not an unused pool.
export const unusedPool = (pool) => !pool.known && [pool.h5, pool.wk].every((w) => !w || (w.used === 0 && !w.resetsAt));

export const percentText = (pct) => `${Math.round(pct)}%`;

const GIB = 1024 ** 3;
export const bytesToGb = (bytes) => bytes / GIB;
export const gbText = (used, total) => `${used.toFixed(1)}/${total.toFixed(1)} GB`;

// A span in its largest unit, floored.
const span = (minutes) =>
  minutes >= 1440 ? `${Math.floor(minutes / 1440)}d` : minutes >= 60 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`;

// Time to the reset.
export function shortReset(resetsAt, now) {
  const left = new Date(resetsAt || NaN).getTime() - now;
  if (Number.isNaN(left)) return null;
  if (left <= 0) return "due";
  const minutes = Math.floor(left / 60000);
  return minutes < 1 ? "<1m" : span(minutes);
}

// How old a measurement is; null without a time.
export const ageText = (at, now) => (at ? `${span(Math.max(0, Math.floor((now - at) / 60000)))} old` : null);

// What a record without a 5 hour or weekly window shows instead; null for one that has them.
export function otherText(data) {
  if (data?.other) return `${/month/i.test(data.other.label) ? "mo" : "use"} ${percentText(data.other.used)}`;
  return data?.balance === undefined ? null : `$${data.balance.toFixed(2)}`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Local reset time, with the weekday when it is not today.
export function resetClock(resetsAt, now) {
  const at = new Date(resetsAt || NaN);
  if (Number.isNaN(at.getTime())) return null;
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return at.toDateString() === new Date(now).toDateString() ? clock : `${DAYS[at.getDay()]} ${clock}`;
}

export const agoText = (at, now) => (at ? `updated ${Math.max(0, Math.floor((now - at) / 1000))}s ago` : "no data yet");

// Rail hover text. A null `windows` is a failed source; `data` is its result.
export function usageTip(agent, windows, now, data = null) {
  if (!windows) return `${agent}: no data`;
  const age = data?.stale ? ageText(data.measuredAt, now) : null;
  const stale = data?.stale ? ` (stale${age ? `, ${age}` : ""})` : "";
  const other = otherText(data);
  if (other !== null) return `${agent}: ${other}${stale}`;
  const part = (label, w) => {
    if (!w) return `${label} –`;
    const reset = shortReset(w.resetsAt, now);
    return `${label} ${percentText(w.used)}${reset ? ` (${reset})` : ""}`;
  };
  return `${agent}: ${part("5h", windows.h5)}, ${part("week", windows.wk)}${stale}`;
}

// Rows are { label, pct (null without data), value (shown instead of the percent) }.
export const systemTip = (rows) =>
  rows.map((r) => `${r.label} ${r.pct === null ? "–" : r.value || percentText(r.pct)}`).join(", ");
