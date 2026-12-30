// The usage providers, herdr's own readers for them, and the added list. Node only: never imported by main.js.
// A token or key goes only into the Authorization header to its own host: never refreshed, written or printed.
import { exec, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseAgy, parseJson, parseOmp, parseOmpClaude, parseRecord } from "./logic.js";

// Constant command lines through the shell, so Windows .cmd shims resolve.
export const sh = (command, timeout, env) =>
  new Promise((resolve) => {
    exec(command, { timeout, env, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout));
  });

const fromCommand = async (command, parse) => parse(await sh(command, 45000));

// Whether the shell would find the command, without running it.
export function onPath(name) {
  const names = process.platform === "win32"
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").map((ext) => name + ext) : [name];
  return (process.env.PATH || "").split(path.delimiter)
    .some((dir) => dir && names.some((file) => existsSync(path.join(dir, file))));
}

export const readText = (file) => readFile(file, "utf8").catch(() => null);
const readJson = async (file) => parseJson(await readText(file));

// Outside mods/: a write there hot-reloads the mod.
export const stateDir = () => path.join(
  process.env.XDG_STATE_HOME || (process.platform === "win32" && process.env.LOCALAPPDATA) || path.join(os.homedir(), ".local/state"),
  "herdr-monitor",
);

async function writeState(name, value) {
  const dir = stateDir();
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.${name}.${process.pid}`);
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path.join(dir, name));
}

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

const CLAUDE_CACHE = "claude-limits.json";
// A kept answer this young stands in for a request; a 429 leaves one current for longer.
const CLAUDE_REUSE_MS = 5 * 60000;
const CLAUDE_CURRENT_MS = 15 * 60000;

// The signed-in account in Claude Code's profile. Holds names and addresses: never printed, cached or returned.
async function claudeAccount(dir) {
  const legacy = path.join(dir, ".config.json");
  const profile = existsSync(legacy) ? legacy
    : path.join(process.env.CLAUDE_CONFIG_DIR ? dir : os.homedir(), ".claude.json");
  return (await readJson(profile))?.oauthAccount;
}

const claudeLogin = async (dir) => (await readJson(path.join(dir, ".credentials.json")))?.claudeAiOauth;

// Claude Code's profile states the current tier; the credentials keep the one their token was minted with.
async function claudePlan(dir, login) {
  const account = await claudeAccount(dir);
  const multiplier = (tier) => /max_(\d+x)/i.exec(String(tier || ""))?.[1];
  const times = multiplier(account?.userRateLimitTier || account?.organizationRateLimitTier) ?? multiplier(login.rateLimitTier);
  const subscription = String(login.subscriptionType || "");
  const plan = subscription.slice(0, 1).toUpperCase() + subscription.slice(1);
  return times ? `${plan || "Max"} ${times}` : plan;
}

// The endpoint's percentages (0 to 100) and reset times, as an Omarchy record's limit; null without a percentage.
function claudeLimit(label, percent, resetsAt) {
  const n = Number.parseFloat(String(percent).replace("%", ""));
  if (!(n >= 0)) return null;
  let at = String(resetsAt ?? "").trim();
  // Epoch seconds or milliseconds.
  if (/^\d+$/.test(at)) {
    const date = new Date(Number(at) < 1e12 ? Number(at) * 1000 : Number(at));
    if (!Number.isNaN(date.getTime())) at = date.toISOString();
  }
  return { label, percent: Math.min(1, n / 100), resetsAt: at };
}

function claudeLimits(payload) {
  const limits = [
    claudeLimit("Session (5-hour)", payload?.five_hour?.utilization, payload?.five_hour?.resets_at),
    claudeLimit("Weekly (7-day)", payload?.seven_day?.utilization, payload?.seven_day?.resets_at),
  ];
  // Model-scoped allowances are only in `limits`.
  const seen = new Set();
  for (const entry of Array.isArray(payload?.limits) ? payload.limits : []) {
    const model = entry?.scope?.model;
    const name = String(model?.display_name || model?.id || "").trim();
    const kind = String(entry?.kind || "").trim();
    if (!name || seen.has(`${name}\n${kind}`)) continue;
    const window = /month/i.test(kind) ? "Monthly" : /week|day/i.test(kind) ? "Weekly" : /hour|session/i.test(kind) ? "Session" : "";
    const limit = claudeLimit(window ? `${name} ${window}` : name, entry.percent, entry.resets_at);
    if (!limit) continue;
    seen.add(`${name}\n${kind}`);
    limits.push(limit);
  }
  return limits.filter(Boolean);
}

// { limits } on success, else { status } of the refusal (none when no server answered or it made no sense).
async function probeClaude(token) {
  try {
    const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", Accept: "application/json" },
      // A redirect would carry the token to whatever host it names.
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { status: response.status };
    const limits = claudeLimits(await response.json());
    return limits.length ? { limits } : {};
  } catch {
    return {};
  }
}

async function readClaude({ refresh, now }) {
  const dir = claudeDir();
  const login = await claudeLogin(dir);
  if (!login || typeof login !== "object") return null;
  const plan = await claudePlan(dir, login);
  const cache = await readJson(path.join(stateDir(), CLAUDE_CACHE));
  const kept = Array.isArray(cache?.limits) && cache.limits.length ? cache : null;
  const age = kept ? now - kept.fetchedAt : Infinity;
  const record = (limits, fetchedAt, stale, status = "") => parseRecord(JSON.stringify({
    ready: true, name: "Claude", tierLabel: plan, limits, limitsFetchedAt: fetchedAt, limitsStale: stale, usageStatusText: status,
  }), now);
  const fallback = (stale, status) => (kept ? record(kept.limits, kept.fetchedAt, stale, status) : null);

  // Only Claude Code mints tokens: a lapsed one waits for it to run.
  if (!login.accessToken) return fallback(true, "Waiting for auth");
  if (login.expiresAt > 0 && login.expiresAt <= now) {
    return fallback(true, login.refreshTokenExpiresAt > now ? "Limits paused" : "Sign-in expired");
  }
  if (!refresh && age >= -CLAUDE_REUSE_MS && age < CLAUDE_REUSE_MS) return fallback(false);

  const { limits, status } = await probeClaude(login.accessToken);
  if (limits) {
    // A cache that cannot be written costs only the reuse.
    await writeState(CLAUDE_CACHE, { limits, fetchedAt: now, plan }).catch(() => {});
    return record(limits, now, false);
  }
  if (status === 401 || status === 403) return fallback(true, "Sign-in expired");
  return fallback(!(status === 429 && age < CLAUDE_CURRENT_MS));
}

// The claude ring: a current Omarchy record, else a current answer from herdr's own reader, else omp's
// limits for the same account (a user who runs Claude through omp leaves Claude Code's token to lapse),
// else whatever stale value there is.
export async function claudeUsage({ record, refresh, now }) {
  if (record && !record.stale) return record;
  const own = await readClaude({ refresh, now });
  if (own && !own.stale) return own;
  const kept = record ?? own;
  const dir = claudeDir();
  const account = await claudeAccount(dir);
  if (!account || !onPath("omp")) return kept;
  // Short enough to fit the mod's timeout after the two readers above.
  const omp = parseOmpClaude(await sh("omp usage --json --provider anthropic", 30000), account, now);
  // Without the record flag the mod polls at the slow rate, so omp does not run every minute.
  if (!omp) return kept && { ...kept, record: undefined };
  const login = kept?.plan ? null : await claudeLogin(dir);
  const plan = kept?.plan || (login ? await claudePlan(dir, login) : "");
  return plan ? { ...omp, plan } : omp;
}

const CODEX_ARGS = ["-s", "read-only", "-a", "on-request", "app-server"];

// Codex's app-server, one JSON object per line. `request` resolves to the answer, or null on exit or silence.
function codexServer() {
  const options = { stdio: ["pipe", "pipe", "ignore"], windowsHide: true };
  const win = process.platform === "win32";
  // The shell resolves the .cmd shim.
  const child = win ? spawn(`codex ${CODEX_ARGS.join(" ")}`, { ...options, shell: true }) : spawn("codex", CODEX_ARGS, options);
  let waiting = null, closed = false;
  const close = () => {
    closed = true;
    waiting?.done(null);
  };
  child.on("error", close);
  child.on("close", close);
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = parseJson(line);
    if (waiting && message?.id === waiting.id) waiting.done(message);
  });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  return {
    send,
    request: (id, method, params) => new Promise((resolve) => {
      if (closed) return resolve(null);
      const done = (message) => {
        clearTimeout(timer);
        waiting = null;
        resolve(message);
      };
      const timer = setTimeout(done, 8000, null);
      waiting = { id, done };
      send({ id, method, params });
    }),
    kill: () => {
      // Under a shell, killing the child alone would leave codex running.
      if (win && child.pid && child.exitCode === null) exec(`taskkill /pid ${child.pid} /t /f`, { windowsHide: true }, () => {});
      else child.kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    },
  };
}

// The plans as Codex's own /status names them; a newer one keeps its wire name.
const CODEX_PLANS = {
  free: "Free", go: "Go", plus: "Plus", pro: "Pro 200", prolite: "Pro 100", promax: "Pro 500",
  team: "Business", self_serve_business_usage_based: "Business", self_serve_business_prolite: "Business Premium",
  business: "Enterprise", enterprise_cbp_automation: "Enterprise (Automation)", enterprise_cbp_usage_based: "Enterprise",
  ent26: "Enterprise", enterprise: "Enterprise", edu: "Edu", edu_plus: "Edu Plus", edu_pro: "Edu Pro",
};

// The `account/rateLimits/read` result as an Omarchy record's plan and limits.
function codexLimits(result) {
  // Every metered bucket, else the older single-bucket view; never both.
  let buckets = Object.entries(result?.rateLimitsByLimitId ?? {}).filter(([, b]) => b && typeof b === "object");
  if (!buckets.length && result?.rateLimits) buckets = [["codex", result.rateLimits]];
  buckets.sort(([a], [b]) => (b === "codex") - (a === "codex"));
  const limits = [];
  for (const [id, bucket] of buckets) {
    // The general bucket's windows are the plain ones; any other is a model's own allowance.
    const general = id === "codex" || (buckets.length === 1 && !bucket.limitName);
    const name = String(bucket.limitName || id).trim();
    for (const window of [bucket.primary, bucket.secondary]) {
      const used = window?.usedPercent;
      if (!Number.isFinite(used)) continue;
      const minutes = Number(window.windowDurationMins) || 0;
      const span = minutes >= 28 * 1440 ? "Monthly" : minutes >= 1440 ? "Weekly" : minutes > 0 ? "Session" : "";
      const reset = new Date(window.resetsAt > 0 ? window.resetsAt * 1000 : NaN);
      limits.push({
        label: general ? span || "Limit" : span ? `${name} ${span}` : name,
        percent: Math.max(0, Math.min(1, used / 100)),
        resetsAt: Number.isNaN(reset.getTime()) ? "" : reset.toISOString(),
      });
    }
  }
  const plan = String(buckets.find(([, b]) => b.planType)?.[1].planType ?? result?.rateLimits?.planType ?? "");
  return { tierLabel: CODEX_PLANS[plan] ?? plan.replaceAll("_", " "), limits };
}

async function readCodex({ now }) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const auth = await readJson(path.join(home, "auth.json"));
  // Signed out, or on an API key, which has no plan limits: the app-server is not started.
  if (!auth || (auth.auth_mode != null ? auth.auth_mode === "apikey" : auth.OPENAI_API_KEY)) return null;
  const server = codexServer();
  try {
    const hello = await server.request(1, "initialize", { clientInfo: { name: "herdr-monitor", version: "1" } });
    if (!hello) return null;
    server.send({ method: "initialized", params: {} });
    const result = (await server.request(2, "account/rateLimits/read", {}))?.result;
    return result
      ? parseRecord(JSON.stringify({ ready: true, name: "Codex", ...codexLimits(result), limitsFetchedAt: now }), now)
      : null;
  } finally {
    server.kill();
  }
}

// The environment, else a key opencode, pi or omp saved at sign-in.
async function openrouterKey() {
  const env = process.env.OPENROUTER_API_KEY?.trim();
  if (env) return env;
  const home = os.homedir();
  const pi = process.env.PI_CODING_AGENT_DIR?.trim().replace(/^~(?=$|[/\\])/, () => home);
  for (const dir of [
    path.join(process.env.XDG_DATA_HOME || path.join(home, ".local/share"), "opencode"),
    pi || path.join(home, ".pi/agent"),
    path.join(home, ".omp/agent"),
  ]) {
    const key = String((await readJson(path.join(dir, "auth.json")))?.openrouter?.key ?? "").trim();
    // `$VAR` and `!command` entries only pi can resolve.
    if (key && !/^[!$]/.test(key)) return key;
  }
  return "";
}

// { data } on success, else { status } of the refusal (none when no server answered or it made no sense).
async function openrouterGet(endpoint, key) {
  try {
    const response = await fetch(`https://openrouter.ai/api/v1${endpoint}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return { status: response.status };
    return { data: (await response.json())?.data };
  } catch {
    return {};
  }
}

const amount = (value) => (value === null || value === undefined || typeof value === "boolean" ? NaN : Number(value));

async function readOpenrouter({ now }) {
  const key = await openrouterKey();
  if (!key) return null;
  const [info, credits] = await Promise.all([openrouterGet("/key", key), openrouterGet("/credits", key)]);
  if (!info.data) return null;
  const limits = [];
  const limit = amount(info.data.limit), remaining = Math.max(0, amount(info.data.limit_remaining));
  if (limit > 0 && Number.isFinite(limit) && Number.isFinite(remaining)) {
    const period = { daily: "Daily", weekly: "Weekly", monthly: "Monthly" }[String(info.data.limit_reset).toLowerCase()];
    limits.push({ label: period ? `${period} key limit` : "Key limit", percent: (limit - Math.min(remaining, limit)) / limit, resetsAt: "" });
  }
  // /credits is a management key's to read; refused, there is just no balance.
  const total = amount(credits.data?.total_credits), spent = amount(credits.data?.total_usage);
  const balance = total > 0 && Number.isFinite(spent) ? { remaining: Math.max(0, total - spent) } : null;
  return parseRecord(JSON.stringify({ ready: true, name: "OpenRouter", limits, balance, limitsFetchedAt: now }), now);
}

const signIn = (...argv) => (process.platform === "win32" ? ["cmd", "/c", ...argv] : argv);

// `read` returns { pools, ... } or null. Builtins are always shown; the rest only once added.
export const PROVIDERS = [
  {
    id: "omp", label: "omp", builtin: true, hint: "Sign in from omp with /login",
    read: () => fromCommand("omp usage --json", parseOmp),
  },
  {
    id: "claude", label: "Claude", builtin: true, hint: "Sign in to Claude Code", argv: signIn("claude", "auth", "login"),
    read: readClaude,
  },
  {
    id: "agy", label: "agy", builtin: true, hint: "Run agy and sign in",
    read: () => fromCommand("agy usage", parseAgy),
  },
  {
    id: "codex", label: "Codex", builtin: false, hint: "Sign in to Codex", argv: signIn("codex", "login"),
    read: readCodex,
  },
  {
    id: "openrouter", label: "OpenRouter", builtin: false,
    hint: "Set OPENROUTER_API_KEY, or sign in to OpenRouter in opencode, pi or omp",
    read: readOpenrouter,
  },
];

export const provider = (id) => PROVIDERS.find((p) => p.id === id);
const addable = (id) => provider(id)?.builtin === false;

// The ids added on this machine.
export async function readAdded() {
  const added = (await readJson(path.join(stateDir(), "providers.json")))?.added;
  return Array.isArray(added) ? added.filter(addable) : [];
}

// False, and nothing written, for an id that cannot be added or removed.
export async function setAdded(id, on) {
  if (!addable(id)) return false;
  const others = (await readAdded()).filter((other) => other !== id);
  await writeState("providers.json", { added: on ? [...others, id] : others });
  return true;
}
