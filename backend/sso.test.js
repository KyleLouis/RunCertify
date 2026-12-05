const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const authRoutes = require('./routes/auth');
const authenticate = require('./routes/auth_middleware');

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

function cookie(response, name) {
  const item = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
  assert.ok(item);
  return { header: item.split(';')[0], attributes: item };
}

test('RunCertify authorizes through Sponsor and validates the shared session on every protected request', async t => {
  const clientSecret = randomBytes(32).toString('hex');
  const sessionToken = randomBytes(32).toString('hex');
  let expectedChallenge;
  let expectedCode;
  let exchangeCalls = 0;
  let active = false;
  let available = true;
  const authority = express();
  authority.use(express.json());
  authority.post('/internal/sso/:action', (req, res) => {
    if (!available) return res.sendStatus(503);
    if (req.get('X-SSO-Client-Secret') !== clientSecret || req.body.client !== 'runcertify') return res.sendStatus(401);
    if (req.params.action === 'exchange') {
      exchangeCalls++;
      if (req.body.code !== expectedCode || createHash('sha256').update(req.body.verifier).digest('hex') !== expectedChallenge) return res.sendStatus(401);
      expectedCode = null;
      active = true;
      return res.json({ token: sessionToken, account: 'admin', expiresAt: Date.now() + 60000 });
    }
    if (req.body.token !== sessionToken || !active) return res.sendStatus(401);
    if (req.params.action === 'validate') return res.json({ id: 1, account: 'admin', expiresAt: Date.now() + 60000 });
    if (req.params.action === 'logout') {
      active = false;
      return res.json({ ok: true });
    }
    return res.sendStatus(404);
  });
  const central = await listen(authority);
  const previous = { ...process.env };
  Object.assign(process.env, {
    RUNCERTIFY_PUBLIC_ORIGIN: 'https://runcertify.example.test',
    SPONSOR_AUTH_ORIGIN: 'https://sponsor.example.test',
    SPONSOR_AUTH_INTERNAL_URL: central.origin,
    SSO_CLIENT_SECRET: clientSecret,
  });
  t.after(() => {
    for (const name of ['RUNCERTIFY_PUBLIC_ORIGIN', 'SPONSOR_AUTH_ORIGIN', 'SPONSOR_AUTH_INTERNAL_URL', 'SSO_CLIENT_SECRET']) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    central.server.closeAllConnections();
    central.server.close();
  });
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use('/api/auth', authRoutes);
  app.post('/protected', authenticate, (req, res) => res.json({ account: req.user.account }));
  app.get('/public', (_req, res) => res.json({ ok: true }));
  const run = await listen(app);
  t.after(() => {
    run.server.closeAllConnections();
    run.server.close();
  });
  const request = (path, options = {}) => fetch(run.origin + path, { redirect: 'manual', ...options });
  const sameOrigin = { Origin: process.env.RUNCERTIFY_PUBLIC_ORIGIN };

  assert.equal((await request('/api/auth/me')).status, 401);
  assert.equal((await request('/protected', { method: 'POST', headers: sameOrigin })).status, 401);
  assert.equal((await request('/api/auth/login', { method: 'POST' })).status, 410);
  assert.equal((await request('/public')).status, 200);

  const begin = await request('/api/auth/sso/start');
  assert.equal(begin.status, 303);
  assert.equal(begin.headers.get('Cache-Control'), 'no-store');
  assert.equal(begin.headers.get('Referrer-Policy'), 'no-referrer');
  const authorize = new URL(begin.headers.get('Location'));
  assert.equal(authorize.origin, process.env.SPONSOR_AUTH_ORIGIN);
  assert.equal(authorize.pathname, '/api/auth/sso/authorize');
  assert.equal(authorize.searchParams.get('client'), 'runcertify');
  const state = authorize.searchParams.get('state');
  expectedChallenge = authorize.searchParams.get('challenge');
  assert.match(state, /^[a-f0-9]{64}$/);
  assert.match(expectedChallenge, /^[a-f0-9]{64}$/);
  const stateCookie = cookie(begin, '__Host-runcertify_sso_state');
  assert.match(stateCookie.attributes, /(?:^|; )Path=\/(?:;|$)/);
  assert.match(stateCookie.attributes, /; Secure/);
  assert.match(stateCookie.attributes, /; HttpOnly/);
  assert.match(stateCookie.attributes, /; SameSite=Lax/);
  assert.doesNotMatch(stateCookie.attributes, /; Domain=/i);

  expectedCode = randomBytes(32).toString('hex');
  const callbackPath = `/api/auth/sso/callback?state=${state}&code=${expectedCode}`;
  const rejected = await request(callbackPath);
  assert.equal(rejected.headers.get('Location'), '/?sso=error');
  assert.equal(exchangeCalls, 0);

  const completed = await request(callbackPath, { headers: { Cookie: stateCookie.header } });
  assert.equal(completed.status, 303);
  assert.equal(completed.headers.get('Location'), '/?sso=1');
  assert.equal(completed.headers.get('Cache-Control'), 'no-store');
  assert.equal(completed.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(exchangeCalls, 1);
  const localSession = cookie(completed, '__Host-runcertify_session');
  assert.match(localSession.attributes, /; Secure/);
  assert.match(localSession.attributes, /; HttpOnly/);
  assert.match(localSession.attributes, /; SameSite=Lax/);
  assert.doesNotMatch(localSession.attributes, /; Domain=/i);
  const repeated = await request(callbackPath, { headers: { Cookie: stateCookie.header } });
  assert.equal(repeated.headers.get('Location'), '/?sso=error');
  assert.equal(exchangeCalls, 1);

  const sessionHeaders = { Cookie: localSession.header };
  const me = await request('/api/auth/me', { headers: sessionHeaders });
  assert.deepEqual(await me.json(), { account: 'admin' });
  const write = await request('/protected', { method: 'POST', headers: { ...sessionHeaders, ...sameOrigin } });
  assert.equal(write.status, 200);
  assert.equal((await request('/protected', {
    method: 'POST', headers: { ...sessionHeaders, Origin: 'https://other.example.test' },
  })).status, 403);

  available = false;
  assert.equal((await request('/protected', { method: 'POST', headers: { ...sessionHeaders, ...sameOrigin } })).status, 503);
  assert.equal((await request('/api/auth/logout', { method: 'POST', headers: { ...sessionHeaders, ...sameOrigin } })).status, 503);
  available = true;
  assert.equal((await request('/api/auth/me', { headers: sessionHeaders })).status, 200);

  const logout = await request('/api/auth/logout', { method: 'POST', headers: { ...sessionHeaders, ...sameOrigin } });
  assert.deepEqual(await logout.json(), { ok: true });
  assert.equal(active, false);
  assert.match(cookie(logout, '__Host-runcertify_session').attributes, /Expires=/);
  assert.equal((await request('/api/auth/me', { headers: sessionHeaders })).status, 401);
});
