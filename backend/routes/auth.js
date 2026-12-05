const router = require('express').Router();
const authenticate = require('./auth_middleware');
const { startLogin, completeLogin, logoutSession, requireSameOrigin } = require('../sso');

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});

router.post('/login', (_req, res) => {
  res.status(410).json({ error: '请使用统一登录。如页面仍显示原登录表单，请刷新页面。' });
});

router.get('/sso/start', (req, res) => {
  try {
    startLogin(req, res);
  } catch {
    res.redirect(303, '/?sso=error');
  }
});

router.get('/sso/callback', async (req, res) => {
  try {
    const authenticated = await completeLogin(req, res);
    res.redirect(303, authenticated ? '/?sso=1' : '/?sso=error');
  } catch {
    res.redirect(303, '/?sso=error');
  }
});

router.get('/me', authenticate, (req, res) => {
  res.json({ account: req.user.account });
});

router.post('/logout', requireSameOrigin, async (req, res) => {
  try {
    await logoutSession(req, res);
    res.json({ ok: true });
  } catch {
    res.status(503).json({ error: '统一认证服务暂时不可用，请稍后重试退出登录。' });
  }
});

module.exports = router;
