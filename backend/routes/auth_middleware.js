const { validateSession, clearSession, requireSameOrigin } = require('../sso');

async function authenticate(req, res, next) {
  res.set('Cache-Control', 'no-store');
  try {
    const user = await validateSession(req);
    if (!user) {
      clearSession(res);
      return res.status(401).json({ error: '登录已失效，请重新登录。' });
    }
    req.user = user;
    next();
  } catch {
    res.status(503).json({ error: '统一认证服务暂时不可用，请稍后重试。' });
  }
}

module.exports = (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return authenticate(req, res, next);
  }
  return requireSameOrigin(req, res, () => authenticate(req, res, next));
};
