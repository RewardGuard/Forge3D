// ============================================================================
// Forge3D Cloud — accounts, metering and billing for the shared AI proxy.
//
// Replaces the anonymous proxy: using F3D Cloud now requires a (free) account.
//   • Free plan   — 5,000 tokens/month across ANY cloud AI.
//   • Pro plan    — $5/month (Stripe subscription): all cloud AIs, generous cap.
//   • Or skip the cloud entirely by entering your own API keys in the app.
//
// Zero npm dependencies (Node 18+): hand-rolled HS256 JWT, scrypt passwords,
// Stripe via raw REST + manual webhook signature verification, and an atomic
// JSON file store (single process; tmp+rename writes).
//
// Endpoints:
//   GET  /health              → { ok, providers, billing }
//   POST /auth/signup         { email, password } → { token, account }
//   POST /auth/login          { email, password } → { token, account }
//   GET  /me                  (auth) → { email, plan, usage, billing }
//   POST /v1/chat             (auth) { system, user, maxTokens, provider? }
//   POST /v1/vision           (auth) { prompt, imageDataUrl }   — GLM-4.5V via the HF router, server-held HF_TOKEN
//   POST /v1/hf-generate      (auth) { prompt, seed, guidance, steps } — text-to-3D Space, server-held HF_TOKEN
//   POST /billing/checkout    (auth) → { url }   Stripe Checkout ($5/mo)
//   POST /billing/portal      (auth) → { url }   Stripe customer portal
//   POST /billing/webhook     Stripe events (signature-verified)
//   GET  /billing/done        tiny thank-you page after checkout
// ============================================================================
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- .env (KEY=VALUE lines) ----
try {
  const env = fs.readFileSync(path.join(__dirname, '.env'), 'utf-8');
  for (const line of env.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* rely on real env vars */ }

const PORT = Number(process.env.PORT) || 8787;
const FREE_TOKENS = Number(process.env.FREE_TOKENS) || 5000;        // per month, free plan
const PRO_TOKENS = Number(process.env.PRO_TOKENS) || 2_000_000;     // per month courtesy cap, pro plan
const TRIAL_DAYS = Number(process.env.TRIAL_DAYS) || 7;
const STORAGE_BYTES = Number(process.env.STORAGE_BYTES) || 500 * 1024 ** 3; // 500GB default grant
const trialActive = (acct) => Boolean(acct?.trialStartedAt && Date.now() - acct.trialStartedAt < TRIAL_DAYS * 86400_000);
const entitledOf = (acct) => acct?.plan === 'pro' || trialActive(acct); // pro OR live trial unlocks everything
const estimate = (s) => Math.ceil(String(s || '').length / 4);
const PRICE_USD = process.env.PRICE_USD || '5';

// JWT secret: env, else generated once and persisted next to the code.
const SECRET_FILE = path.join(__dirname, '.jwt-secret');
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  try { JWT_SECRET = fs.readFileSync(SECRET_FILE, 'utf-8').trim(); } catch { /* generate below */ }
  if (!JWT_SECRET) {
    // Serverless hosts (Vercel) have no persistent, writable code directory, and a
    // secret generated per instance would sign tokens other instances reject.
    if (process.env.VERCEL || process.env.DATABASE_URL) throw new Error('JWT_SECRET must be set as an environment variable on this host.');
    JWT_SECRET = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(SECRET_FILE, JWT_SECRET, { mode: 0o600 });
  }
}

// ---- cloud AI providers (server-held keys) ----
const PROVIDERS = [
  { id: 'claude',     env: 'ANTHROPIC_KEY',  kind: 'anthropic', model: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5' }, // claude-sonnet-5 is legacy; Anthropic recommends Sonnet 5.5
  { id: 'glm',        env: 'GLM_KEY',        kind: 'openai', url: 'https://api.z.ai/api/paas/v4/chat/completions', model: 'glm-4.5-flash' },
  { id: 'groq',       env: 'GROQ_KEY',       kind: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b' }, // llama-3.3-70b-versatile: Groq shutdown 2026-08-16
  { id: 'gemini',     env: 'GEMINI_KEY',     kind: 'openai', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: process.env.GEMINI_MODEL || 'gemini-3.6-flash' }, // gemini-2.0-flash: Google shutdown 2026-06-01
  { id: 'mistral',    env: 'MISTRAL_KEY',    kind: 'openai', url: 'https://api.mistral.ai/v1/chat/completions', model: process.env.MISTRAL_MODEL || 'mistral-small-latest' }, // codestral-latest: Mistral retires 2026-12-31
  { id: 'openrouter', env: 'OPENROUTER_KEY', kind: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'meta-llama/llama-3.3-70b-instruct:free', extra: { 'HTTP-Referer': 'https://forge3d.app', 'X-Title': 'Forge3D' } },
];
const available = () => PROVIDERS.filter((p) => process.env[p.env]);
// Output ceiling per call. 4,000 truncated a 6,000-token circuit build mid-JSON.
const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS) || 8192;

// ---- Hugging Face, server-held ----
// Vision (Orchestra's "look") and text-to-3D used to need the user's own HF
// token. A Forge3D Cloud account should be able to do everything, so the
// server holds one token and proxies both on the account's behalf.
const HF_TOKEN = process.env.HF_TOKEN || '';
const HF_ROUTER_URL = 'https://router.huggingface.co/v1/chat/completions';
const HF_VISION_MODEL = process.env.HF_VISION_MODEL || 'zai-org/GLM-4.5V';
const HF_SPACE = process.env.HF_SPACE || 'https://tencent-hunyuan3d-2.hf.space';
const HF_FN = process.env.HF_FN || '/call/shape_generation';
// A vision call is priced as a fixed token estimate: the image itself is not
// text, but it is real inference cost and must count against the allowance.
const VISION_TOKEN_COST = Number(process.env.VISION_TOKEN_COST) || 1200;
const HF3D_TOKEN_COST = Number(process.env.HF3D_TOKEN_COST) || 2500;
// A known provider the server has no key for (the app defaults to 'claude'
// while a $0 host may only hold GROQ_KEY) falls back to the first configured
// one, so the app's "Forge3D Cloud (base)" keeps working with any single key.
// An id the server has never heard of is still refused.
const pickProvider = (id) => {
  if (!id) return available()[0];
  if (!PROVIDERS.some((p) => p.id === id)) return undefined;
  return available().find((p) => p.id === id) || available()[0];
};

// ---- store ----
// Two backends with the same in-memory `db` shape:
//   • JSON file (default; the original single-box setup): atomic tmp+rename writes.
//   • Postgres via DATABASE_URL (Neon): for serverless hosts with no persistent
//     disk. State is loaded per request (hydrate) and changed entries are written
//     back before the response goes out (flushStore).
const DB_FILE = process.env.DB_PATH || path.join(__dirname, 'data.json');
let db = { accounts: {}, usage: {}, trials: {} }; // accounts[email]={...}; usage[`${email}|${YYYY-MM}`]=tokens; trials[deviceId]={email,startedAt}
const PG = process.env.DATABASE_URL ? (await import('./neonStore.mjs')).createNeonStore(process.env.DATABASE_URL, globalThis.__F3D_TEST_SQL) : null; // test seam: pg-test.mjs injects a local Postgres
if (!PG) { try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8')); } catch { /* fresh */ } }
if (!db.trials) db.trials = {}; // migrate older stores
// Entries changed since the last flush. The object reference is captured at
// mark time, so a concurrent request re-hydrating `db` can't swap it out.
const dirty = { accounts: new Map(), trials: new Map(), usage: [] };
const markAccount = (email) => dirty.accounts.set(email, db.accounts[email]);
const markTrial = (deviceId) => dirty.trials.set(deviceId, db.trials[deviceId]);
function saveDB() {
  if (PG) return; // written by flushStore()
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}
async function flushStore() {
  if (!PG) return;
  const accounts = [...dirty.accounts]; dirty.accounts.clear();
  const trials = [...dirty.trials]; dirty.trials.clear();
  const usage = dirty.usage.splice(0);
  await Promise.all([
    ...accounts.map(([k, v]) => PG.putAccount(k, v)),
    ...trials.map(([k, v]) => PG.putTrial(k, v)),
    ...usage.map(async ([k, n]) => { db.usage[k] = await PG.addUsage(k, n); }),
  ]);
}
const period = () => new Date().toISOString().slice(0, 7); // YYYY-MM
const usageOf = (email) => db.usage[`${email}|${period()}`] || 0;
function addUsage(email, tokens) {
  const k = `${email}|${period()}`;
  const n = Math.max(0, Math.round(tokens));
  db.usage[k] = (db.usage[k] || 0) + n;
  if (PG) dirty.usage.push([k, n]);
  saveDB();
}
// ---- daily spend cap for paid upstreams (Claude) ----
// Claude is billed per token, so the server stops sending calls to it once the
// estimated spend for the current UTC day reaches CLAUDE_DAILY_USD (default $1).
// Past the cap, calls go to the next configured provider (e.g. free Groq) until
// midnight UTC. Spend is kept in micro-dollars in the same usage table under
// `spend:claude|YYYY-MM-DD`, and in-flight calls reserve their worst case first
// so concurrent requests can't all slip past the cap together.
const SPEND_CAPS = {
  claude: {
    dailyUsd: Number(process.env.CLAUDE_DAILY_USD ?? 1),
    inPerMTok: Number(process.env.CLAUDE_USD_PER_MTOK_IN) || 2, // Claude Sonnet 5.5 list price
    outPerMTok: Number(process.env.CLAUDE_USD_PER_MTOK_OUT) || 10,
  },
};
const day = () => new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
const spendKey = (id) => `spend:${id}|${day()}`;
const spentMicros = (id) => db.usage[spendKey(id)] || 0;
const inflightSpend = new Map(); // provider id -> reserved micro-dollars
const costMicros = (id, inTok, outTok) => {
  const c = SPEND_CAPS[id];
  return c ? Math.ceil((Math.max(0, inTok) * c.inPerMTok + Math.max(0, outTok) * c.outPerMTok)) : 0; // $/MTok == micro-$/token
};
const capMicros = (id) => Math.round((SPEND_CAPS[id]?.dailyUsd ?? Infinity) * 1e6);
// Can this provider take one more call that may cost up to `worst` micro-dollars?
const underCap = (id, worst) => !SPEND_CAPS[id] || spentMicros(id) + (inflightSpend.get(id) || 0) + worst <= capMicros(id);
function holdSpend(id, m) { if (SPEND_CAPS[id]) inflightSpend.set(id, (inflightSpend.get(id) || 0) + m); }
function dropSpend(id, m) {
  if (!SPEND_CAPS[id]) return;
  const left = (inflightSpend.get(id) || 0) - m;
  if (left > 0) inflightSpend.set(id, left); else inflightSpend.delete(id);
}
function addSpend(id, micros) {
  if (!SPEND_CAPS[id] || micros <= 0) return;
  const k = spendKey(id);
  db.usage[k] = (db.usage[k] || 0) + micros;
  if (PG) dirty.usage.push([k, micros]);
  saveDB();
}

const limitOf = (acct) => (entitledOf(acct) ? PRO_TOKENS : FREE_TOKENS); // pro or trial → generous cap

// ---- in-flight token reservations (quota integrity under concurrency) ----
// A provider call takes seconds. Without reserving up-front, every request that
// lands during that await reads the SAME stale usage and passes the cap check —
// measured at 8x overage with 20 concurrent calls, i.e. a free account could
// burn unlimited paid upstream tokens. We reserve the worst case before calling
// and settle to the real number afterwards.
const inflight = new Map(); // email -> reserved token estimate
const reservedOf = (email) => inflight.get(email) || 0;
function reserve(email, tokens) {
  inflight.set(email, reservedOf(email) + Math.max(0, tokens));
}
function release(email, tokens) {
  const left = reservedOf(email) - Math.max(0, tokens);
  if (left > 0) inflight.set(email, left); else inflight.delete(email);
}
// worst case a single call can cost: the provider clamps max_tokens to
// MAX_OUTPUT_TOKENS, and the prompt itself is billed too, so estimate both sides.
const worstCase = (body) =>
  Math.min(Number(body?.maxTokens) || 2000, MAX_OUTPUT_TOKENS) + estimate(body?.system) + estimate(body?.user);

// ---- passwords (scrypt) + JWT (HS256, no deps) ----
const b64u = (buf) => Buffer.from(buf).toString('base64url');
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return { salt, hash };
}
function checkPassword(password, salt, hash) {
  const got = crypto.scryptSync(password, salt, 32);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function signToken(email) {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64u(JSON.stringify({ sub: email, exp: Math.floor(Date.now() / 1000) + 90 * 86400 }));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}
function verifyToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(parts[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (payload.exp < Date.now() / 1000) return null;
    return db.accounts[payload.sub] ? payload.sub : null;
  } catch { return null; }
}
const authOf = (req) => verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));

// ---- Stripe via raw REST (form-encoded) ----
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WHSEC = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_PRICE = process.env.STRIPE_PRICE_ID || '';
const STRIPE_STORAGE_PRICE = process.env.STRIPE_STORAGE_PRICE_ID || ''; // F3D Storage ($3/mo · 500GB)
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://18.222.194.21:${PORT}`).replace(/\/$/, '');
const billingConfigured = () => Boolean(STRIPE_KEY && STRIPE_PRICE);
const storageBillingConfigured = () => Boolean(STRIPE_KEY && STRIPE_STORAGE_PRICE);

// ---- trial + storage constants ----

// Look up an active promotion code by the text the user typed (e.g. "LAUNCH90").
// Returns its Stripe id, or null if it doesn't exist / isn't active. Read-only.
async function lookupPromoCode(code) {
  const clean = String(code || '').trim();
  if (!clean) return null;
  const q = new URLSearchParams({ code: clean, active: 'true', limit: '1' });
  const res = await fetch(`https://api.stripe.com/v1/promotion_codes?${q}`, { headers: { authorization: `Bearer ${STRIPE_KEY}` } });
  const data = await res.json().catch(() => ({}));
  return data?.data?.[0]?.id || null;
}

async function stripe(pathname, params) {
  const body = new URLSearchParams();
  const flat = (obj, prefix = '') => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}[${k}]` : k;
      if (v && typeof v === 'object') flat(v, key);
      else body.append(key, String(v));
    }
  };
  flat(params);
  const res = await fetch(`https://api.stripe.com${pathname}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${STRIPE_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Stripe error ${res.status}`);
  return data;
}

function verifyStripeSig(rawBody, header) {
  if (!STRIPE_WHSEC || !header) return false;
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=')));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false; // 5 min tolerance
  const expected = crypto.createHmac('sha256', STRIPE_WHSEC).update(`${parts.t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(parts.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- provider calls ----
function stripFences(t) {
  return String(t || '').replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
}

// Optional Headroom compression: route a provider's upstream through a Headroom
// proxy (github.com/RewardGuard/headroom) to cut input tokens 60–95%. Off by
// default — set HEADROOM_URL_<PROVIDER> (e.g. HEADROOM_URL_GLM) to a running
// Headroom endpoint and this provider's calls go through it; unset = direct.
const upstreamFor = (p, fallback) => process.env['HEADROOM_URL_' + p.id.toUpperCase()] || fallback;
// fetch the upstream, but if it's a Headroom override and Headroom is unreachable
// (connection error, not an HTTP error), retry once DIRECT — so a compression
// proxy that goes down can never take the live free tier with it.
// Hard ceiling on one model call. The desktop app shows "Sending…" until this
// returns; without a ceiling a slow model (GLM once took 147 s on a circuit)
// left the user staring at that message with no idea if anything was alive.
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 120_000;
async function upstreamFetch(url, direct, opts) {
  const withTimeout = { ...opts, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) };
  try { return await fetch(url, withTimeout); }
  catch (e) {
    if (e?.name === 'TimeoutError') throw new Error(`The model did not answer within ${Math.round(UPSTREAM_TIMEOUT_MS / 1000)} s. Try again, or pick a faster cloud model (Claude) in Settings → account card.`);
    if (url !== direct) { console.warn(`[headroom] ${url} unreachable (${e?.message}); falling back direct`); return fetch(direct, withTimeout); }
    throw e;
  }
}

// An upstream refusal, named. "You have reached your specified API usage
// limits" from Anthropic means the SERVER's key hit its monthly spend cap —
// the user can do nothing about it from the app except pick another model,
// so say exactly that instead of relaying a sentence written for a developer.
function upstreamError(p, status, message) {
  const msg = String(message || '');
  const quota = status === 429 || /usage limits|spend limit|quota|insufficient.*(credit|balance)|billing/i.test(msg);
  const resets = msg.match(/regain access on ([0-9]{4}-[0-9]{2}-[0-9]{2})/)?.[1];
  const err = new Error(quota
    ? `${p.id} is out of quota on Forge3D Cloud${resets ? ` until ${resets}` : ''}. Pick another cloud model (Settings → F3D Cloud Account → Cloud AI: GLM, Groq, Gemini…) or use your own API key.`
    : `${p.id}: ${msg}`);
  err.status = quota ? 503 : 502;
  err.code = quota ? 'provider_quota' : 'provider_error';
  err.provider = p.id;
  if (resets) err.resetsAt = resets;
  return err;
}

async function callProvider(p, { system, user, maxTokens }) {
  if (process.env.MOCK_UPSTREAM === '1') { // local test mode — no real AI spend
    // MOCK_UPSTREAM_FAIL="claude:429:You have reached your specified API usage limits…"
    // + a prompt containing __upstream_fail__ lets the suite exercise the
    // failure path without a real provider.
    const [failId, failStatus, ...failMsg] = String(process.env.MOCK_UPSTREAM_FAIL || '').split(':');
    if (failId && failId === p.id && /__upstream_fail__/.test(String(user))) throw upstreamError(p, Number(failStatus) || 500, failMsg.join(':'));
    const mockTokens = Number(process.env.MOCK_TOKENS) || 2000;
    const inTok = Math.min(mockTokens, estimate(system) + estimate(user));
    return { text: `mock(${p.id})@${upstreamFor(p, 'direct')}: ok`, tokens: mockTokens, inTok, outTok: mockTokens - inTok };
  }
  if (p.kind === 'anthropic') {
    const direct = 'https://api.anthropic.com/v1/messages';
    const res = await upstreamFetch(upstreamFor(p, direct), direct, {
      method: 'POST',
      headers: { 'x-api-key': process.env[p.env], 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: p.model, max_tokens: Math.min(Number(maxTokens) || 2000, MAX_OUTPUT_TOKENS),
        system: system || undefined, messages: [{ role: 'user', content: String(user || '') }],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw upstreamError(p, res.status, data?.error?.message || `claude error ${res.status}`);
    const text = stripFences((data.content || []).map((c) => c.text || '').join(''));
    const inTok = data.usage?.input_tokens ?? estimate(system) + estimate(user);
    const outTok = data.usage?.output_tokens ?? estimate(text);
    const tokens = inTok + outTok;
    return { text, tokens, inTok, outTok };
  }
  // OpenAI-compatible
  const res = await upstreamFetch(upstreamFor(p, p.url), p.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env[p.env]}`, 'content-type': 'application/json', ...(p.extra || {}) },
    body: JSON.stringify({
      model: p.model, max_tokens: Math.min(Number(maxTokens) || 2000, MAX_OUTPUT_TOKENS), temperature: 0.4,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: String(user || '') }],
      // GLM-4.5 "thinks" by default: minutes of hidden reasoning billed as
      // output tokens (7,972 for one circuit). Forge3D asks for JSON, not essays.
      ...(p.id === 'glm' ? { thinking: { type: 'disabled' } } : {}),
      // gpt-oss reasons before answering; keep it short so the answer fits in
      // max_tokens, and keep the reasoning out of the reply.
      ...(/gpt-oss/.test(p.model) ? { reasoning_effort: 'low', include_reasoning: false } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw upstreamError(p, res.status, data?.error?.message || `${p.id} error ${res.status}`);
  const text = stripFences(data.choices?.[0]?.message?.content);
  const tokens = (data.usage?.prompt_tokens || 0) + (data.usage?.completion_tokens || 0) || estimate(system) + estimate(user) + estimate(text);
  return { text, tokens };
}

// ---- per-IP rate limit (protects shared keys + auth endpoints) ----
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = Number(process.env.RATE_PER_MIN) || 30;
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < WINDOW_MS)) hits.delete(k);
  return arr.length > MAX_PER_WINDOW;
}

// ---- http plumbing ----
function send(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'POST, GET, OPTIONS',
  });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > limit) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}
const meOf = (email) => {
  const a = db.accounts[email];
  const active = trialActive(a);
  return {
    email, plan: a.plan || 'free',
    entitled: entitledOf(a), // pro OR live trial — the app hides ads / unlocks perks on this
    trial: { active, endsAt: a.trialStartedAt ? a.trialStartedAt + TRIAL_DAYS * 86400_000 : null, used: Boolean(a.trialStartedAt) },
    storage: { plan: a.storagePlan || 'none', bytes: a.storageBytes || STORAGE_BYTES },
    usage: { used: usageOf(email), limit: limitOf(a), period: period() },
    billing: { configured: billingConfigured(), storageConfigured: storageBillingConfigured(), subscriptionStatus: a.subStatus || null },
  };
};

async function route(req, res) {
  if (req.method === 'OPTIONS') return send(res, 200, { ok: true });
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || '?';
  const url = new URL(req.url, 'http://x');

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, providers: available().map((p) => p.id), billing: billingConfigured(), storageBilling: storageBillingConfigured(), vision: Boolean(HF_TOKEN), textTo3d: Boolean(HF_TOKEN), accounts: true, provider: available()[0]?.id || null, configured: available().length > 0 });
    }

    if (req.method === 'GET' && url.pathname === '/billing/done') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body style="font-family:system-ui;background:#0e1116;color:#d7dee8;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center"><h1>✦ You are Pro now</h1><p>All F3D Cloud AIs are unlocked. Head back to Forge3D — no restart needed.</p></div></body></html>');
    }

    // ---- Stripe webhook (raw body BEFORE json parse; signature-verified) ----
    if (req.method === 'POST' && url.pathname === '/billing/webhook') {
      const raw = await readBody(req, 1024 * 1024);
      if (!verifyStripeSig(raw, req.headers['stripe-signature'])) return send(res, 400, { error: 'bad signature' });
      const event = JSON.parse(raw);
      const obj = event.data?.object || {};
      if (event.type === 'checkout.session.completed') {
        const email = obj.client_reference_id || obj.customer_details?.email;
        const a = db.accounts[email];
        if (a) {
          // which product? prefer the metadata tag we set on the session, fall
          // back to the amount ($3.00 = storage, otherwise Pro).
          const kind = obj.metadata?.plan || (obj.amount_total === 300 ? 'storage' : 'pro');
          if (kind === 'storage') { a.storagePlan = 'storage'; a.storageBytes = STORAGE_BYTES; a.stripeStorageSub = obj.subscription; }
          else { a.plan = 'pro'; a.stripeSub = obj.subscription; a.subStatus = 'active'; }
          a.stripeCustomer = obj.customer;
          markAccount(email);
          saveDB();
        }
      } else if (event.type === 'customer.subscription.deleted' || event.type === 'customer.subscription.updated') {
        const active = obj.status === 'active' || obj.status === 'trialing';
        const email = Object.keys(db.accounts).find((e) => db.accounts[e].stripeCustomer === obj.customer);
        if (email) {
          const a = db.accounts[email];
          const priceId = obj.items?.data?.[0]?.price?.id;
          if (priceId && priceId === STRIPE_STORAGE_PRICE) { a.storagePlan = active ? 'storage' : 'none'; }
          else { a.plan = active ? 'pro' : 'free'; a.subStatus = obj.status; } // Pro price or unknown → treat as Pro sub
          markAccount(email);
          saveDB();
        }
      }
      return send(res, 200, { received: true });
    }

    if (rateLimited(ip)) return send(res, 429, { error: 'Rate limit exceeded — try again in a minute.' });

    const body = req.method === 'POST' ? JSON.parse((await readBody(req)) || '{}') : {};

    // ---- auth ----
    if (req.method === 'POST' && url.pathname === '/auth/signup') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: 'Enter a valid email address.' });
      if (password.length < 8) return send(res, 400, { error: 'Password must be at least 8 characters.' });
      if (db.accounts[email]) return send(res, 409, { error: 'That email already has an account — sign in instead.' });
      const { salt, hash } = hashPassword(password);
      db.accounts[email] = { salt, hash, plan: 'free', createdAt: Date.now() };
      markAccount(email);
      saveDB();
      return send(res, 200, { token: signToken(email), account: meOf(email) });
    }
    if (req.method === 'POST' && url.pathname === '/auth/login') {
      const email = String(body.email || '').trim().toLowerCase();
      const a = db.accounts[email];
      if (!a || !checkPassword(String(body.password || ''), a.salt, a.hash)) return send(res, 401, { error: 'Wrong email or password.' });
      return send(res, 200, { token: signToken(email), account: meOf(email) });
    }

    // ---- everything below needs an account ----
    const email = authOf(req);
    if (!email) return send(res, 401, { error: 'F3D Cloud needs a free account now — create one in Forge3D Settings (or use your own API keys).', code: 'auth_required' });

    if (req.method === 'GET' && url.pathname === '/me') return send(res, 200, meOf(email));

    if (req.method === 'POST' && url.pathname === '/billing/checkout') {
      if (!billingConfigured()) return send(res, 503, { error: 'Billing is not configured on the server yet.' });
      const params = {
        mode: 'subscription',
        'line_items[0][price]': STRIPE_PRICE,
        'line_items[0][quantity]': 1,
        client_reference_id: email,
        customer_email: email,
        'metadata[plan]': 'pro',
        success_url: `${PUBLIC_URL}/billing/done`,
        cancel_url: `${PUBLIC_URL}/billing/done`,
      };
      // A typed-in code pre-applies that exact discount; otherwise fall back to
      // Stripe's own "Add promotion code" field on the hosted checkout page
      // (the two are mutually exclusive on a single Checkout Session).
      if (body.promoCode) {
        const promoId = await lookupPromoCode(body.promoCode);
        if (!promoId) return send(res, 400, { error: `"${body.promoCode}" isn't a valid or active discount code.` });
        params['discounts[0][promotion_code]'] = promoId;
      } else {
        params.allow_promotion_codes = 'true';
      }
      const session = await stripe('/v1/checkout/sessions', params);
      return send(res, 200, { url: session.url });
    }
    if (req.method === 'POST' && url.pathname === '/billing/portal') {
      const a = db.accounts[email];
      if (!billingConfigured() || !a.stripeCustomer) return send(res, 503, { error: 'No subscription to manage yet.' });
      const session = await stripe('/v1/billing_portal/sessions', { customer: a.stripeCustomer, return_url: `${PUBLIC_URL}/billing/done` });
      return send(res, 200, { url: session.url });
    }
    if (req.method === 'POST' && url.pathname === '/billing/checkout-storage') {
      if (!storageBillingConfigured()) return send(res, 503, { error: 'F3D Storage billing is not configured on the server yet.' });
      const params = {
        mode: 'subscription',
        'line_items[0][price]': STRIPE_STORAGE_PRICE,
        'line_items[0][quantity]': 1,
        client_reference_id: email,
        customer_email: email,
        'metadata[plan]': 'storage',
        success_url: `${PUBLIC_URL}/billing/done`,
        cancel_url: `${PUBLIC_URL}/billing/done`,
      };
      // Storage used to ignore discount codes entirely — a code could only ever
      // be spent on Pro. Same handling as /billing/checkout now.
      if (body.promoCode) {
        const promoId = await lookupPromoCode(body.promoCode);
        if (!promoId) return send(res, 400, { error: `"${body.promoCode}" isn't a valid or active discount code.` });
        params['discounts[0][promotion_code]'] = promoId;
      } else {
        params.allow_promotion_codes = 'true';
      }
      const session = await stripe('/v1/checkout/sessions', params);
      return send(res, 200, { url: session.url });
    }

    // ---- 7-day free trial: one per device, ever (survives account churn) ----
    if (req.method === 'POST' && url.pathname === '/trial/start') {
      const a = db.accounts[email];
      const deviceId = String(body.deviceId || '').trim();
      if (!deviceId || deviceId.length < 8) return send(res, 400, { error: 'Missing device id.' });
      if (a.trialStartedAt) return send(res, 200, meOf(email)); // already on trial — idempotent
      if (db.trials[deviceId]) {
        return send(res, 409, { error: 'A free trial was already used on this device.', code: 'trial_used' });
      }
      db.trials[deviceId] = { email, startedAt: Date.now() };
      a.trialStartedAt = Date.now();
      markTrial(deviceId); markAccount(email);
      saveDB();
      return send(res, 200, meOf(email));
    }

    // ---- metered chat ----
    if (req.method === 'POST' && url.pathname === '/v1/chat') {
      const a = db.accounts[email];
      const limit = limitOf(a);
      // count in-flight reservations, so concurrent calls can't all read a stale
      // usage number and sail past the cap together
      const used = usageOf(email) + reservedOf(email);
      if (used >= limit) {
        return send(res, 402, {
          error: a.plan === 'pro'
            ? `You hit this month's fair-use cap (${limit.toLocaleString()} tokens). It resets on the 1st.`
            : `You used your ${FREE_TOKENS.toLocaleString()} free tokens this month. Upgrade to Pro ($${PRICE_USD}/month) for all F3D Cloud AIs, or add your own API key in Settings.`,
          code: 'upgrade_required', used: usageOf(email), limit,
        });
      }
      let p = pickProvider(body.provider);
      if (!p) return send(res, 503, { error: body.provider ? `Provider "${body.provider}" is not available on F3D Cloud.` : 'No cloud provider configured.' });
      const hold = worstCase(body);
      const outMax = Math.min(Number(body?.maxTokens) || 2000, MAX_OUTPUT_TOKENS);
      const worstSpend = (id) => costMicros(id, hold - outMax, outMax);
      // Over today's spend cap → the next configured provider that is under its own.
      if (!underCap(p.id, worstSpend(p.id))) {
        const alt = available().find((x) => x.id !== p.id && underCap(x.id, worstSpend(x.id)));
        if (!alt) return send(res, 503, { error: 'F3D Cloud reached today\'s AI budget. It resets at midnight UTC, or add your own API key in Settings.', code: 'daily_budget' });
        p = alt;
      }
      const spendHold = worstSpend(p.id);
      reserve(email, hold);
      holdSpend(p.id, spendHold);
      const t0 = Date.now();
      let text, tokens, inTok, outTok;
      try {
        ({ text, tokens, inTok, outTok } = await callProvider(p, { system: body.system, user: body.user, maxTokens: body.maxTokens }));
      } finally {
        release(email, hold); // always released, even if the provider throws
        dropSpend(p.id, spendHold);
      }
      addUsage(email, tokens);
      addSpend(p.id, costMicros(p.id, inTok ?? 0, outTok ?? tokens));
      console.log(`[chat] ${p.id} ${tokens}tok ${Date.now() - t0}ms plan=${a.plan}`);
      return send(res, 200, { text, provider: p.id, model: p.model, tokens, usage: { used: usageOf(email), limit } });
    }

    if (req.method === 'POST' && url.pathname === '/v1/vision') {
      if (!HF_TOKEN) return send(res, 503, { error: 'Vision is not configured on this server (HF_TOKEN missing).', code: 'vision_unavailable' });
      if (!body?.imageDataUrl) return send(res, 400, { error: 'imageDataUrl is required' });
      const a = db.accounts[email];
      const limit = limitOf(a);
      const used = usageOf(email) + reservedOf(email);
      if (used + VISION_TOKEN_COST > limit) {
        return send(res, 402, {
          error: a.plan === 'pro'
            ? `You hit this month's fair-use cap (${limit.toLocaleString()} tokens).`
            : `Vision needs ${VISION_TOKEN_COST.toLocaleString()} tokens and you have ${Math.max(0, limit - used).toLocaleString()} free tokens left. Upgrade to Pro for all F3D Cloud AI.`,
          code: 'upgrade_required', used: usageOf(email), limit,
        });
      }
      reserve(email, VISION_TOKEN_COST);
      const t0 = Date.now();
      try {
        const r = await fetch(HF_ROUTER_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${HF_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: HF_VISION_MODEL,
            max_tokens: Math.min(Number(body.maxTokens) || 600, 1200),
            messages: [{ role: 'user', content: [
              { type: 'text', text: String(body.prompt || 'Describe the image and whether it matches the described goal.') },
              { type: 'image_url', image_url: { url: String(body.imageDataUrl) } },
            ] }],
          }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return send(res, 502, { error: data?.error?.message || `vision upstream ${r.status}` });
        const text = data?.choices?.[0]?.message?.content || '';
        const tokens = Number(data?.usage?.total_tokens) || VISION_TOKEN_COST;
        addUsage(email, tokens);
        console.log(`[vision] ${HF_VISION_MODEL} ${tokens}tok ${Date.now() - t0}ms plan=${a.plan}`);
        return send(res, 200, { text, model: HF_VISION_MODEL, tokens, usage: { used: usageOf(email), limit } });
      } finally {
        release(email, VISION_TOKEN_COST);
      }
    }

    if (req.method === 'POST' && url.pathname === '/v1/hf-generate') {
      if (!HF_TOKEN) return send(res, 503, { error: 'Text-to-3D is not configured on this server (HF_TOKEN missing).', code: 'hf_unavailable' });
      if (!body?.prompt) return send(res, 400, { error: 'prompt is required' });
      const a = db.accounts[email];
      const limit = limitOf(a);
      const used = usageOf(email) + reservedOf(email);
      if (used + HF3D_TOKEN_COST > limit) {
        return send(res, 402, { error: `Text-to-3D costs ${HF3D_TOKEN_COST.toLocaleString()} tokens; you have ${Math.max(0, limit - used).toLocaleString()} left.`, code: 'upgrade_required', used: usageOf(email), limit });
      }
      reserve(email, HF3D_TOKEN_COST);
      const t0 = Date.now();
      try {
        const headers = { authorization: `Bearer ${HF_TOKEN}`, 'content-type': 'application/json' };
        const post = await fetch(`${HF_SPACE}${HF_FN}`, {
          method: 'POST', headers,
          body: JSON.stringify({ data: [String(body.prompt), Number(body.seed) || 0, Number(body.guidance) || 15.0, Number(body.steps) || 32] }),
        });
        if (!post.ok) return send(res, 502, { error: `HF Space submit failed (${post.status})` });
        const { event_id } = await post.json().catch(() => ({}));
        if (!event_id) return send(res, 502, { error: 'No event_id from the Space.' });
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 240000);
        let text;
        try {
          const stream = await fetch(`${HF_SPACE}${HF_FN}/${event_id}`, { headers: { authorization: `Bearer ${HF_TOKEN}` }, signal: ac.signal });
          text = await stream.text();
        } finally { clearTimeout(timer); }
        addUsage(email, HF3D_TOKEN_COST);
        console.log(`[hf3d] ${Date.now() - t0}ms plan=${a.plan}`);
        return send(res, 200, { raw: text, tokens: HF3D_TOKEN_COST, usage: { used: usageOf(email), limit } });
      } finally {
        release(email, HF3D_TOKEN_COST);
      }
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e?.status || 500, { error: String(e?.message || e), ...(e?.code ? { code: e.code } : {}), ...(e?.provider ? { provider: e.provider } : {}), ...(e?.resetsAt ? { resetsAt: e.resetsAt } : {}) });
  }
}

// One request. With Postgres, load the current state first and write changed
// entries back BEFORE the response is finished: a serverless instance may be
// frozen as soon as the response ends, so a write after it could be lost.
export async function handle(req, res) {
  if (!PG) return route(req, res);
  const end = res.end.bind(res);
  let flushed = false;
  res.end = (...args) => {
    if (flushed) return end(...args);
    flushed = true;
    flushStore().catch((e) => console.error('[f3d-cloud] store write failed:', e?.message || e)).finally(() => end(...args));
    return res;
  };
  try {
    await PG.hydrate(db, period(), day());
  } catch (e) {
    console.error('[f3d-cloud] store unavailable:', e?.message || e);
    return send(res, 503, { error: 'F3D Cloud is temporarily unavailable. Try again in a minute.', code: 'store_unavailable' });
  }
  return route(req, res);
}

// Run as a long-lived server when started directly (`node index.mjs`); a
// serverless host imports `handle` instead (see api/f3d.mjs at the repo root).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  http.createServer(handle).listen(PORT, () => {
    console.log(`[f3d-cloud] accounts+billing proxy on :${PORT} — providers: ${available().map((p) => p.id).join(', ') || 'NONE'} — billing: ${billingConfigured() ? 'on' : 'off'} — store: ${PG ? 'postgres' : 'file'}`);
  });
}
