const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');

const client = 'runcertify';
const loginLifetime = 5 * 60 * 1000;
const maxPendingLogins = 2048;
const tokenPattern = /^[a-f0-9]{64}$/;
const pendingLogins = new Map();

function readOrigin(value, name, localOnly = false) {
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      (localOnly && !loopback)) {
    throw new Error(`Invalid ${name}`);
  }
  return url.origin;
}

function settings() {
  const publicOrigin = readOrigin(process.env.RUNCERTIFY_PUBLIC_ORIGIN || 'https://runcertify.aipkstar.com', 'RUNCERTIFY_PUBLIC_ORIGIN');
  const authOrigin = readOrigin(process.env.SPONSOR_AUTH_ORIGIN || 'https://sponsor.aipkstar.com', 'SPONSOR_AUTH_ORIGIN');
  const internalOrigin = readOrigin(process.env.SPONSOR_AUTH_INTERNAL_URL || 'http://127.0.0.1:3007', 'SPONSOR_AUTH_INTERNAL_URL', true);
  const secure = publicOrigin.startsWith('https:');
  const prefix = secure ? '__Host-' : '';
  return {
    publicOrigin, authOrigin, internalOrigin, secure,
    sessionCookie: `${prefix}runcertify_session`,
    stateCookie: `${prefix}runcertify_sso_state`,
  };
}

function cookieOptions(config) {
  return { path: '/', httpOnly: true, sameSite: 'lax', secure: config.secure };
}

function readCookie(req, name) {
  const values = (req.get('cookie') || '').split(';')
    .map(value => value.trim())
    .filter(value => value.startsWith(`${name}=`));
  if (values.length !== 1) return null;
  const token = values[0].slice(name.length + 1);
  return tokenPattern.test(token) ? token : null;
}

function matches(a, b) {
  return typeof a === 'string' && typeof b === 'string' &&
    tokenPattern.test(a) && tokenPattern.test(b) &&
    timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function cleanupPendingLogins(now) {
  for (const [state, record] of pendingLogins) {
    if (record.expiresAt <= now) pendingLogins.delete(state);
  }
}

function startLogin(req, res) {
  const config = settings();
  if (!process.env.SSO_CLIENT_SECRET) throw new Error('SSO client is not configured');
  const now = Date.now();
  cleanupPendingLogins(now);
  const oldState = readCookie(req, config.stateCookie);
  if (oldState) pendingLogins.delete(oldState);
  if (pendingLogins.size >= maxPendingLogins) {
    pendingLogins.delete(pendingLogins.keys().next().value);
  }
  const state = randomBytes(32).toString('hex');
  const verifier = randomBytes(32).toString('hex');
  pendingLogins.set(state, { verifier, expiresAt: now + loginLifetime });

  res.cookie(config.stateCookie, state, { ...cookieOptions(config), maxAge: loginLifetime });
  const url = new URL('/api/auth/sso/authorize', config.authOrigin);
  url.searchParams.set('client', client);
  url.searchParams.set('state', state);
  url.searchParams.set('challenge', createHash('sha256').update(verifier).digest('hex'));
  res.redirect(303, url.href);
}

function consumeLogin(req, res) {
  const config = settings();
  const now = Date.now();
  cleanupPendingLogins(now);
  const state = req.query.state;
  if (!matches(state, readCookie(req, config.stateCookie))) return null;
  const record = pendingLogins.get(state);
  pendingLogins.delete(state);
  res.clearCookie(config.stateCookie, cookieOptions(config));
  if (!record || !tokenPattern.test(typeof req.query.code === 'string' ? req.query.code : '')) return null;
  return { code: req.query.code, verifier: record.verifier };
}

class AuthorityError extends Error {
  constructor(status) {
    super('统一认证服务请求失败');
    this.status = status;
  }
}

async function callAuthority(action, payload) {
  const config = settings();
  const secret = process.env.SSO_CLIENT_SECRET;
  if (!secret) throw new AuthorityError(503);
  try {
    const response = await fetch(`${config.internalOrigin}/internal/sso/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SSO-Client-Secret': secret },
      body: JSON.stringify({ client, ...payload }),
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (response.status === 401) throw new AuthorityError(401);
    if (!response.ok) throw new AuthorityError(503);
    return await response.json();
  } catch (error) {
    if (error instanceof AuthorityError) throw error;
    throw new AuthorityError(503);
  }
}

function validAccount(record) {
  return typeof record?.account === 'string' && record.account.length > 0 &&
    typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) && record.expiresAt > Date.now();
}

async function completeLogin(req, res) {
  const pending = consumeLogin(req, res);
  if (!pending) return false;
  const result = await callAuthority('exchange', pending);
  if (!validAccount(result) || typeof result.token !== 'string' || !tokenPattern.test(result.token)) return false;
  const config = settings();
  res.cookie(config.sessionCookie, result.token, {
    ...cookieOptions(config), maxAge: Math.max(0, result.expiresAt - Date.now()),
  });
  return true;
}

async function validateSession(req) {
  const config = settings();
  const token = readCookie(req, config.sessionCookie);
  if (!token) return null;
  try {
    const record = await callAuthority('validate', { token });
    if (!validAccount(record) || !Number.isInteger(record.id)) return null;
    return { id: record.id, account: record.account, expiresAt: record.expiresAt };
  } catch (error) {
    if (error instanceof AuthorityError && error.status === 401) return null;
    throw error;
  }
}

function clearSession(res) {
  const config = settings();
  res.clearCookie(config.sessionCookie, cookieOptions(config));
}

async function logoutSession(req, res) {
  const token = readCookie(req, settings().sessionCookie);
  if (token) {
    try {
      const result = await callAuthority('logout', { token });
      if (result?.ok !== true) throw new AuthorityError(503);
    } catch (error) {
      if (!(error instanceof AuthorityError && error.status === 401)) throw error;
    }
  }
  clearSession(res);
}

function requireSameOrigin(req, res, next) {
  const origin = req.get('origin');
  const site = req.get('sec-fetch-site');
  if ((origin && origin !== settings().publicOrigin) || site === 'same-site' || site === 'cross-site') {
    return res.status(403).json({ error: '请求来源不受信任' });
  }
  next();
}

module.exports = {
  startLogin, completeLogin, validateSession, clearSession, logoutSession, requireSameOrigin,
};
