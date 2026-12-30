import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claudeUsage, provider, stateDir } from "../mods/monitor/providers.mjs";
import { DEFAULT_SETTINGS } from "../mods/monitor/logic.js";

const MOD = fileURLToPath(new URL("../mods/monitor/", import.meta.url));
const TOKEN = "sk-ant-oat01-SECRET";
const NOW = Date.parse("2030-01-01T12:00:00Z");
const MIN = 60000;

const temp = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "monitor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("settings come from the state dir, with defaults for a missing or broken file", (t) => {
  const dir = temp(t);
  const read = () => {
    const env = { ...process.env, XDG_STATE_HOME: dir };
    const run = spawnSync(process.execPath, [path.join(MOD, "collect.mjs"), "settings"], { env, encoding: "utf8" });
    assert.equal(run.status, 0);
    return JSON.parse(run.stdout);
  };
  assert.deepEqual(read(), DEFAULT_SETTINGS);
  const file = path.join(dir, "herdr-monitor", "settings.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{ not json");
  assert.deepEqual(read(), DEFAULT_SETTINGS);
  writeFileSync(file, `\uFEFF${JSON.stringify({ style: "bar", thresholds: { sysCrit: 500 } })}`);
  assert.deepEqual(read(), {
    ...DEFAULT_SETTINGS, style: "bar", thresholds: { ...DEFAULT_SETTINGS.thresholds, sysCrit: 100 },
  });
});

// A signed-in Claude Code and an empty state dir; `fetch` answers with `reply` and records its calls.
function claude(t, login = {}, profile = {}) {
  const dir = temp(t);
  const { CLAUDE_CONFIG_DIR, XDG_STATE_HOME } = process.env;
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.XDG_STATE_HOME = path.join(dir, "state");
  t.after(() => {
    for (const [name, value] of Object.entries({ CLAUDE_CONFIG_DIR, XDG_STATE_HOME })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({
    claudeAiOauth: {
      accessToken: TOKEN, expiresAt: NOW + 3600 * MIN, refreshTokenExpiresAt: NOW + 7200 * MIN,
      subscriptionType: "pro", rateLimitTier: "default_claude_ai", ...login,
    },
  }));
  writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "someone@example.test", ...profile } }));
  const api = { calls: [], reply: () => Response.json({ five_hour: { utilization: 3, resets_at: "2030-01-01T15:00:00Z" } }) };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    api.calls.push({ url, options });
    return api.reply();
  });
  api.read = (at = NOW, refresh = false) => provider("claude").read({ refresh, now: at });
  api.login = (patch) => {
    const file = path.join(dir, ".credentials.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(data.claudeAiOauth, patch);
    writeFileSync(file, JSON.stringify(data));
  };
  return api;
}

test("percentages, resets and model-scoped limits become pools, and the token stays in the header", async (t) => {
  const api = claude(t);
  api.reply = () => Response.json({
    five_hour: { utilization: 0.6, resets_at: "2030-01-01T15:00:00Z" },
    seven_day: { utilization: "75%", resets_at: 1893600000 },
    limits: [
      { kind: "weekly_scoped", percent: 40, scope: { model: { display_name: "Opus 5 (1M context)" } } },
      { kind: "weekly_scoped", percent: 90, scope: { model: { display_name: "Opus 5 (1M context)" } } },
      { kind: "weekly_all", percent: 75 },
    ],
  });
  const out = await api.read();
  assert.deepEqual(out.pools.map((p) => [p.name, p.scoped, p.h5?.used, p.wk?.used]), [
    ["Claude", undefined, 0.6, 75], ["Opus 5 (1M context)", true, undefined, 40],
  ]);
  assert.equal(out.pools[0].wk.resetsAt, "2030-01-02T16:00:00.000Z");
  assert.deepEqual([out.plan, out.measuredAt, out.stale, out.status], ["Pro", NOW, undefined, undefined]);

  const [{ url, options }] = api.calls;
  assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
  assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(options.redirect, "error");
  const files = readdirSync(stateDir());
  assert.deepEqual(files, ["claude-limits.json"]);
  const cache = readFileSync(path.join(stateDir(), files[0]), "utf8");
  for (const text of [cache, JSON.stringify(out)]) {
    assert.ok(!text.includes("SECRET") && !text.includes("@"), text);
  }
});

test("the profile's multiplier outranks the credentials' tier", async (t) => {
  const api = claude(t, { subscriptionType: "max", rateLimitTier: "default_claude_max_5x" },
    { organizationRateLimitTier: "default_claude_max_20x" });
  assert.equal((await api.read()).plan, "Max 20x");
});

test("an answer is reused for 5 minutes unless a refresh is asked", async (t) => {
  const api = claude(t);
  await api.read();
  const reused = await api.read(NOW + 4 * MIN);
  assert.equal(api.calls.length, 1);
  assert.deepEqual([reused.pools[0].h5.used, reused.stale, reused.measuredAt], [3, undefined, NOW]);
  await api.read(NOW + 4 * MIN, true);
  await api.read(NOW + 10 * MIN);
  assert.equal(api.calls.length, 3);
});

test("an expired token asks nothing and keeps the cached limits, stale", async (t) => {
  const api = claude(t);
  await api.read();
  api.login({ expiresAt: NOW });
  const paused = await api.read(NOW + 6 * MIN, true);
  assert.deepEqual([paused.pools[0].h5.used, paused.stale, paused.status], [3, true, "Limits paused"]);
  api.login({ refreshTokenExpiresAt: NOW });
  assert.equal((await api.read(NOW + 6 * MIN)).status, "Sign-in expired");
  assert.equal(api.calls.length, 1);
});

test("a refused sign-in, a rate limit and a lost network fall back on the cache", async (t) => {
  const api = claude(t);
  await api.read();
  api.reply = () => new Response("someone@example.test", { status: 401 });
  const refused = await api.read(NOW + 6 * MIN);
  assert.deepEqual([refused.stale, refused.status, refused.pools[0].h5.used], [true, "Sign-in expired", 3]);
  api.reply = () => new Response("", { status: 429 });
  assert.equal((await api.read(NOW + 14 * MIN)).stale, undefined);
  assert.equal((await api.read(NOW + 16 * MIN)).stale, true);
  api.reply = () => { throw new TypeError(`bad header ${TOKEN}`); };
  const offline = await api.read(NOW + 6 * MIN);
  assert.deepEqual([offline.stale, offline.status], [true, undefined]);
});

test("without a cache or a login there is nothing to show", async (t) => {
  const api = claude(t);
  api.reply = () => new Response("", { status: 429 });
  assert.equal(await api.read(), null);
  api.login({ expiresAt: NOW });
  assert.equal(await api.read(), null);
  process.env.CLAUDE_CONFIG_DIR = path.join(process.env.CLAUDE_CONFIG_DIR, "none");
  assert.equal(await api.read(), null);
  assert.equal(api.calls.length, 1);
});

test("the added list persists across processes and takes only addable ids", (t) => {
  const env = { ...process.env, XDG_STATE_HOME: temp(t) };
  // The registry gets a stand-in addable entry in each process.
  const node = (body) => {
    const script = `import * as p from ${JSON.stringify(pathToFileURL(path.join(MOD, "providers.mjs")).href)};
      p.PROVIDERS.push({ id: "extra", builtin: false });
      console.log(JSON.stringify(${body}));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  assert.deepEqual(node("await p.readAdded()"), []);
  assert.equal(node('await p.setAdded("extra", true)'), true);
  assert.equal(node('await p.setAdded("extra", true)'), true);
  assert.deepEqual(node("await p.readAdded()"), ["extra"]);
  assert.deepEqual(node('[await p.setAdded("claude", true), await p.setAdded("nope", true)]'), [false, false]);
  assert.equal(node('await p.setAdded("extra", false)'), true);
  assert.deepEqual(node("await p.readAdded()"), []);

  const file = path.join(env.XDG_STATE_HOME, "herdr-monitor", "providers.json");
  writeFileSync(file, '{"added":["gone","claude","extra"]}');
  assert.deepEqual(node("await p.readAdded()"), ["extra"]);
  writeFileSync(file, "not json");
  assert.deepEqual(node("await p.readAdded()"), []);

  const collect = (...args) => spawnSync(process.execPath, [path.join(MOD, "collect.mjs"), ...args], { env, encoding: "utf8" });
  for (const args of [["add", "nope"], ["add", "claude"], ["remove"], ["nope"]]) {
    const run = collect(...args);
    assert.deepEqual([run.status, run.stdout], [2, ""], args.join(" "));
  }
  const list = JSON.parse(collect("providers").stdout).providers;
  assert.deepEqual(list.map((p) => [p.id, p.builtin, p.added, p.omarchy]), [
    ["omp", true, false, false], ["claude", true, false, false], ["agy", true, false, false],
    ["codex", false, false, false], ["openrouter", false, false, false],
  ]);
});

// Environment variables for one test, restored after it; undefined unsets.
function setEnv(t, values) {
  const apply = (entries) => {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const before = Object.keys(values).map((name) => [name, process.env[name]]);
  t.after(() => apply(before));
  apply(Object.entries(values));
}

// A `codex` on PATH that records what it is sent and answers each request with `replies[method]`.
function fakeCodex(t, replies) {
  const dir = temp(t);
  const log = path.join(dir, "log");
  writeFileSync(path.join(dir, "codex"), `#!${process.execPath}
    const { appendFileSync } = require("node:fs");
    const replies = ${JSON.stringify(replies)};
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      appendFileSync(${JSON.stringify(log)}, line + "\\n");
      const { id, method } = JSON.parse(line);
      if (id) console.log('{"method":"noise"}\\n' + JSON.stringify({ id, ...replies[method] }));
    });
  `, { mode: 0o755 });
  writeFileSync(path.join(dir, "codex.cmd"), `@"${process.execPath}" "%~dp0codex" %*\r\n`);
  setEnv(t, { CODEX_HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` });
  return {
    auth: (data) => writeFileSync(path.join(dir, "auth.json"), JSON.stringify(data)),
    sent: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []),
    read: () => provider("codex").read({ refresh: false, now: NOW }),
  };
}

const bucket = (primary, secondary, extra) => ({ primary, secondary, ...extra });
const limitWindow = (usedPercent, windowDurationMins) => ({ usedPercent, windowDurationMins, resetsAt: NOW / 1000 + 3600 });

test("codex starts nothing when signed out or on an API key", async (t) => {
  const codex = fakeCodex(t, {});
  assert.equal(await codex.read(), null);
  codex.auth({ auth_mode: "apikey" });
  assert.equal(await codex.read(), null);
  codex.auth({ OPENAI_API_KEY: "sk-SECRET" });
  assert.equal(await codex.read(), null);
  assert.deepEqual(codex.sent(), []);
});

test("codex's rate limit buckets become pools", async (t) => {
  const codex = fakeCodex(t, {
    initialize: { result: {} },
    "account/rateLimits/read": {
      result: {
        rateLimits: bucket(limitWindow(99, 300)),
        rateLimitsByLimitId: {
          spark: bucket(limitWindow(5, 300), null, { limitName: "Spark" }),
          codex: bucket(limitWindow(12, 300), limitWindow(34, 10080), { planType: "plus" }),
        },
      },
    },
  });
  codex.auth({ auth_mode: "chatgpt", tokens: {} });
  const out = await codex.read();
  assert.deepEqual(out.pools.map((p) => [p.name, p.scoped, p.h5?.used, p.wk?.used]), [
    ["Codex", undefined, 12, 34], ["Spark", true, 5, undefined],
  ]);
  assert.equal(out.pools[0].h5.resetsAt, "2030-01-01T13:00:00.000Z");
  assert.deepEqual([out.plan, out.measuredAt], ["Plus", NOW]);
  assert.deepEqual(codex.sent().map((m) => (Array.isArray(m) ? m.join(" ") : m.method)), [
    "-s read-only -a on-request app-server", "initialize", "initialized", "account/rateLimits/read",
  ]);
});

test("a codex error answer shows nothing", async (t) => {
  const codex = fakeCodex(t, { initialize: { result: {} }, "account/rateLimits/read": { error: { message: "auth required" } } });
  codex.auth({ tokens: {} });
  assert.equal(await codex.read(), null);
});

// No keys on this machine; `fetch` answers each endpoint from `replies` and records its calls.
function openrouter(t) {
  const home = temp(t);
  setEnv(t, {
    HOME: home, USERPROFILE: home, XDG_DATA_HOME: path.join(home, "data"),
    OPENROUTER_API_KEY: undefined, PI_CODING_AGENT_DIR: undefined,
  });
  const api = { calls: [], replies: {} };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    api.calls.push({ url, options });
    return api.replies[url.slice("https://openrouter.ai/api/v1".length)]();
  });
  api.save = (dir, key) => {
    mkdirSync(path.join(home, dir), { recursive: true });
    writeFileSync(path.join(home, dir, "auth.json"), JSON.stringify({ openrouter: { key } }));
  };
  api.read = () => provider("openrouter").read({ refresh: false, now: NOW });
  return api;
}

test("openrouter's key comes from the environment, then opencode, pi and omp", async (t) => {
  const api = openrouter(t);
  api.replies["/key"] = api.replies["/credits"] = () => new Response("", { status: 401 });
  assert.equal(await api.read(), null);
  assert.equal(api.calls.length, 0);
  const used = async () => {
    await api.read();
    return api.calls.at(-1).options.headers.Authorization;
  };
  api.save(".omp/agent", "omp-key");
  assert.equal(await used(), "Bearer omp-key");
  api.save(".pi/agent", "$OPENROUTER_KEY");
  assert.equal(await used(), "Bearer omp-key");
  api.save(".pi/agent", "pi-key");
  assert.equal(await used(), "Bearer pi-key");
  api.save("data/opencode", "opencode-key");
  assert.equal(await used(), "Bearer opencode-key");
  process.env.OPENROUTER_API_KEY = " env-key ";
  assert.equal(await used(), "Bearer env-key");
});

test("openrouter shows the key limit, else the balance, and survives refused credits", async (t) => {
  const api = openrouter(t);
  process.env.OPENROUTER_API_KEY = "sk-or-SECRET";
  const key = (data) => () => Response.json({ data });
  api.replies["/key"] = key({ limit: 20, limit_remaining: 15, limit_reset: "monthly" });
  api.replies["/credits"] = () => new Response("", { status: 403 });
  const limited = await api.read();
  assert.deepEqual(limited.other, { label: "Monthly key limit", used: 25, resetsAt: null });
  assert.equal(limited.balance, undefined);
  assert.equal(api.calls[0].options.redirect, "error");
  assert.ok(!JSON.stringify(limited).includes("SECRET"));

  api.replies["/key"] = key({ limit: 10, limit_remaining: 0 });
  assert.equal((await api.read()).other.label, "Key limit");

  api.replies["/key"] = key({ limit: null });
  assert.equal(await api.read(), null);
  api.replies["/credits"] = key({ total_credits: 10, total_usage: 2.5 });
  const funded = await api.read();
  assert.deepEqual([funded.balance, funded.pools], [7.5, []]);
  assert.ok(!JSON.stringify(funded).includes("SECRET"));
});

const ACCOUNT = { accountUuid: "acct-1", organizationUuid: "org-1", emailAddress: "someone@example.test" };

// The claude harness with an expired token, and an `omp` on PATH answering `usage` with `reports`.
function claudeViaOmp(t, reports, profile = ACCOUNT) {
  const api = claude(t, { expiresAt: NOW }, profile);
  const dir = temp(t);
  const log = path.join(dir, "log");
  writeFileSync(path.join(dir, "omp"), `#!${process.execPath}
    require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
    console.log(${JSON.stringify(JSON.stringify({ reports }))});
  `, { mode: 0o755 });
  writeFileSync(path.join(dir, "omp.cmd"), `@"${process.execPath}" "%~dp0omp" %*\r\n`);
  setEnv(t, { PATH: `${dir}${path.delimiter}${process.env.PATH}` });
  api.ran = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return api;
}

const ompReport = (metadata, used, tier) => ({
  provider: "anthropic", fetchedAt: NOW, metadata,
  limits: [
    { scope: {}, window: { durationMs: 18000000, resetsAt: NOW + 60 * MIN }, amount: { usedFraction: used } },
    { scope: tier ? { tier } : {}, window: { durationMs: 604800000, resetsAt: NOW + 600 * MIN }, amount: { usedFraction: used } },
  ],
});
const MINE = { accountId: "acct-1", orgId: "org-1", email: "someone@example.test" };
const STALE = { pools: [{ name: "Claude", h5: { used: 0, resetsAt: null }, wk: null }], plan: "Pro", stale: true, record: true };
const usage = (record) => claudeUsage({ record, refresh: false, now: NOW });

test("omp's limits for Claude Code's account replace a stale record", async (t) => {
  const other = { accountId: "acct-2", orgId: "org-2", email: "other@example.test" };
  const api = claudeViaOmp(t, [ompReport(other, 0.9), ompReport(MINE, 0.18, "opus")]);
  const out = await usage(STALE);
  assert.deepEqual(out.pools.map((p) => [p.name, p.scoped, p.h5?.used, p.wk?.used]), [
    ["Claude", undefined, 18, undefined], ["Opus", true, undefined, 18],
  ]);
  assert.deepEqual([out.plan, out.stale, out.record], ["Pro", undefined, undefined]);
  assert.ok(!/@|acct-|org-/.test(JSON.stringify(out)));
  assert.deepEqual(api.ran(), ["usage --json --provider anthropic"]);
  // Without a record or a cache the plan comes from Claude Code's sign-in.
  assert.equal((await usage(null)).plan, "Pro");
});

test("an omp account that is not Claude Code's is skipped", async (t) => {
  claudeViaOmp(t, [
    ompReport({ ...MINE, orgId: "org-2" }, 0.5),
    ompReport({ ...MINE, accountId: "acct-2" }, 0.5),
    ompReport({ orgId: "org-1", email: "other@example.test" }, 0.5),
  ]);
  const out = await usage(STALE);
  assert.deepEqual([out.pools[0].h5.used, out.stale, out.record], [0, true, undefined]);
  assert.equal(await usage(null), null);
});

test("without Claude Code's account omp is not asked", async (t) => {
  const api = claudeViaOmp(t, [ompReport(MINE, 0.5)]);
  writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}");
  assert.equal(await usage(STALE), STALE);
  assert.deepEqual(api.ran(), []);
});

test("a fresh Claude source wins over omp", async (t) => {
  const api = claudeViaOmp(t, [ompReport(MINE, 0.5)]);
  const fresh = { ...STALE, stale: undefined };
  assert.equal(await usage(fresh), fresh);
  api.login({ expiresAt: NOW + 60 * MIN });
  assert.equal((await usage(STALE)).pools[0].h5.used, 3);
  assert.deepEqual(api.ran(), []);
});

test("without omp the stale record stays and the ring list says so", async (t) => {
  claude(t, { expiresAt: NOW }, ACCOUNT);
  setEnv(t, { PATH: temp(t) });
  assert.equal(await usage(STALE), STALE);
  const run = spawnSync(process.execPath, [path.join(MOD, "collect.mjs"), "providers"], { env: process.env, encoding: "utf8" });
  assert.equal(JSON.parse(run.stdout).providers.find((p) => p.id === "omp").installed, false);
});
