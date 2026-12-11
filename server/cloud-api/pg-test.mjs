// Postgres-mode tests for the F3D Cloud accounts service (the serverless/Neon path).
//
//   npm i --no-save @electric-sql/pglite   # an in-process Postgres, test-only
//   node server/cloud-api/pg-test.mjs
//
// Runs the real handler with DATABASE_URL set, against a local Postgres, and
// loads the module TWICE to stand in for two separate serverless instances:
// whatever one instance writes, the other must see on its next request.
import http from 'node:http';

const { PGlite } = await import(process.env.PGLITE || '@electric-sql/pglite');
const pg = new PGlite();
// Same tagged-template call shape as `neon()` from @neondatabase/serverless.
globalThis.__F3D_TEST_SQL = (strings, ...vals) =>
  pg.query(strings.reduce((a, s, i) => a + '$' + i + s), vals).then((r) => r.rows);

Object.assign(process.env, {
  DATABASE_URL: 'postgres://local-test', JWT_SECRET: 'test-secret',
  MOCK_UPSTREAM: '1', MOCK_TOKENS: '2000', RATE_PER_MIN: '500',
  FREE_TOKENS: '5000', PRO_TOKENS: '2000000', GLM_KEY: 'x',
  STRIPE_SECRET_KEY: '', STRIPE_PRICE_ID: '',
});

const A = await import('./index.mjs?instance=a');
const B = await import('./index.mjs?instance=b');
const listen = (handle) => new Promise((r) => { const s = http.createServer(handle).listen(0, () => r(s)); });
const sa = await listen(A.handle), sb = await listen(B.handle);
const base = (s) => `http://127.0.0.1:${s.address().port}`;

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} — ${detail}`); } };
const call = async (s, p, body, token) => {
  const r = await fetch(base(s) + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

try {
  const h = await call(sa, '/health');
  ok('health answers in postgres mode', h.status === 200 && h.body.ok, JSON.stringify(h));

  const su = await call(sa, '/auth/signup', { email: 'Maker@Example.com', password: 'longenough1' });
  ok('signup on instance A', su.status === 200 && su.body.token, JSON.stringify(su.body));
  const token = su.body.token;

  const li = await call(sb, '/auth/login', { email: 'maker@example.com', password: 'longenough1' });
  ok('login on instance B sees the account A created', li.status === 200 && li.body.token, JSON.stringify(li.body));
  const dup = await call(sb, '/auth/signup', { email: 'maker@example.com', password: 'longenough1' });
  ok('duplicate signup refused across instances', dup.status === 409, JSON.stringify(dup));

  const c1 = await call(sa, '/v1/chat', { system: 's', user: 'u' }, token);
  ok('metered chat on A', c1.status === 200, JSON.stringify(c1.body));
  const me = await call(sb, '/me', null, token);
  ok('usage recorded on A is visible on B', me.body?.usage?.used === 2000, JSON.stringify(me.body?.usage));

  // concurrent metering from both instances must not lose tokens
  await Promise.all([call(sa, '/v1/chat', { system: 's', user: 'u' }, token), call(sb, '/v1/chat', { system: 's', user: 'u' }, token)]);
  const rows = await pg.query("SELECT tokens FROM f3d_usage WHERE k LIKE 'maker@example.com|%'");
  ok('concurrent metering on two instances adds up exactly', Number(rows.rows[0]?.tokens) === 6000, JSON.stringify(rows.rows));

  const over = await call(sb, '/v1/chat', { system: 's', user: 'u' }, token);
  ok('free cap enforced from the shared store', over.status === 402, JSON.stringify(over));

  const tr = await call(sa, '/trial/start', { deviceId: 'device-12345' }, token);
  ok('trial starts on A', tr.status === 200 && tr.body.trial?.active, JSON.stringify(tr.body));
  const su2 = await call(sb, '/auth/signup', { email: 'second@example.com', password: 'longenough2' });
  const tr2 = await call(sb, '/trial/start', { deviceId: 'device-12345' }, su2.body.token);
  ok('same device cannot start a second trial via B', tr2.status === 409, JSON.stringify(tr2));
  const me2 = await call(sb, '/me', null, token);
  ok('trial persisted for the account', me2.body?.trial?.active === true, JSON.stringify(me2.body?.trial));
} finally {
  sa.close(); sb.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
