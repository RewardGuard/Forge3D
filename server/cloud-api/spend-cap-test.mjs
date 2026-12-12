// The daily Claude budget: once today's estimated Claude spend reaches
// CLAUDE_DAILY_USD, calls go to the next configured provider (free Groq here)
// instead, and the budget survives a restart. Mock upstream, no real spend:
//   node spend-cap-test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f3dcap-'));
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} — ${detail}`); } };
const j = async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) });
const post = (p, body, t) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) }, body: JSON.stringify(body) }).then(j);

// Mock calls cost 2,000 tokens, almost all output: about $0.02 each at $10/MTok.
// A $0.05 budget fits two Claude calls; the third must go to Groq.
const boot = (extra = {}) => {
  const s = spawn(process.execPath, [path.join(__dirname, 'index.mjs')], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(tmp, 'db.json'), JWT_SECRET: 't', MOCK_UPSTREAM: '1', MOCK_TOKENS: '2000',
      RATE_PER_MIN: '500', FREE_TOKENS: '100000', ANTHROPIC_KEY: 'x', GROQ_KEY: 'x', CLAUDE_DAILY_USD: '0.05', ...extra },
    stdio: 'ignore',
  });
  return new Promise((r) => setTimeout(() => r(s), 700));
};
const chat = (t, provider) => post('/v1/chat', { system: 's', user: 'make a cube', maxTokens: 2000, ...(provider ? { provider } : {}) }, t);

let server = await boot();
try {
  console.log('DAILY CLAUDE BUDGET');
  const T = (await post('/auth/signup', { email: 'cap@test.com', password: 'cappass1234' })).body.token;
  const c1 = await chat(T);
  ok('default call goes to Claude while under budget', c1.status === 200 && c1.body.provider === 'claude', JSON.stringify(c1.body));
  const c2 = await chat(T, 'claude');
  ok('second Claude call still fits ($0.04 of $0.05)', c2.body.provider === 'claude', JSON.stringify(c2.body));
  const c3 = await chat(T, 'claude');
  ok('third call would pass $0.05 → answered by Groq instead', c3.status === 200 && c3.body.provider === 'groq', JSON.stringify(c3.body));
  ok('asking for Groq directly is never capped', (await chat(T, 'groq')).body.provider === 'groq');

  server.kill(); await new Promise((r) => setTimeout(r, 200));
  server = await boot();
  ok('the budget is still spent after a restart', (await chat(T)).body.provider === 'groq');

  server.kill(); await new Promise((r) => setTimeout(r, 200));
  server = await boot({ GROQ_KEY: '' });
  const only = await chat(T);
  ok('with no other provider, the call is refused with daily_budget (not billed to Anthropic)', only.status === 503 && only.body.code === 'daily_budget', JSON.stringify(only.body));

  server.kill(); await new Promise((r) => setTimeout(r, 200));
  server = await boot({ CLAUDE_DAILY_USD: '1' });
  ok('a bigger budget lets Claude answer again', (await chat(T)).body.provider === 'claude');
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
