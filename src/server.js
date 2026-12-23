'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadEnv } = require('./env'); loadEnv();
const { openDatabaseFromEnv } = require('./db');
const { Domain } = require('./domain');
const { MercadoPagoService, processMercadoPagoWebhook } = require('./mercadopago');
const { TelegramBot, TERMS } = require('./telegram');

function createApp(env = process.env) {
  const db = openDatabaseFromEnv(env); // DATABASE_URL=postgres:// -> Neon; senão SQLite
  const domain = new Domain(db, env);
  const mp = new MercadoPagoService(env);
  const bot = new TelegramBot({ domain, mp, env });
  domain.notifier = (telegramId, text) => bot.notify(telegramId, text);
  let syncing = false;
  const syncAllDeposits = async () => { if (!mp.configured || syncing) return; syncing = true; try { for (const d of domain.allPendingDeposits()) { try { const pay = await mp.getPayment(d.provider_payment_id); if (pay.status === 'approved') domain.confirmDepositByProviderPayment(d.provider_payment_id, Math.round(Number(pay.transaction_amount)*100)); } catch {} } } finally { syncing = false; } };
  setInterval(syncAllDeposits, 5000).unref?.();
  const secret = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'); // sem segredo fixo conhecido: sessão só vale neste processo
  const adminPassword = env.ADMIN_PASSWORD || '';

  const sign = payload => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return `${body}.${sig}`;
  };
  const verifySession = req => {
    const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('admin_session='));
    if (!cookie) return false;
    const [body, sig] = cookie.slice('admin_session='.length).split('.');
    if (!body || !sig) return false;
    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    try { return JSON.parse(Buffer.from(body, 'base64url').toString()).exp > Date.now(); } catch { return false; }
  };
  const json = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(JSON.stringify(data));
  };
  const readBody = req => new Promise((resolve, reject) => {
    let raw = ''; let done = false;
    req.on('data', c => { raw += c; if (raw.length > 1e6 && !done) { done = true; reject(new Error('Corpo da requisição muito grande')); req.destroy(); } });
    req.on('end', () => { if (done) return; done = true; try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('JSON inválido')); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
  const loginAttempts = new Map(); // ip -> {fails, blockedUntil}
  const secureCookie = req => String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, { ok: true, database: db.kind || 'sqlite', telegram_configured: bot.configured, mercadopago_configured: mp.configured,
          payouts_enabled: mp.payoutsEnabled, payouts_limitation: mp.payoutsEnabled ? 'contrato precisa validação' : 'Payouts não habilitados; saque aprovado aguarda pagamento manual', campaign_available_cents: domain.campaignAvailableCents() });
      }
      if (req.method === 'GET' && url.pathname === '/terms') return json(res, 200, { terms: TERMS });
      if (req.method === 'POST' && url.pathname === '/webhooks/mercadopago') {
        const body = await readBody(req);
        const result = await processMercadoPagoWebhook({ domain, mp, headers: req.headers, body,
          query: Object.fromEntries(url.searchParams) });
        return json(res, result.status === 'invalid_signature' ? 401 : 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/login') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const att = loginAttempts.get(ip) || { fails: 0, blockedUntil: 0 };
        if (att.blockedUntil > Date.now()) return json(res, 429, { error: 'Muitas tentativas; aguarde alguns minutos' });
        const { password } = await readBody(req);
        const given = Buffer.from(String(password || '')), expected = Buffer.from(adminPassword);
        const ok = Boolean(adminPassword) && given.length === expected.length && crypto.timingSafeEqual(given, expected);
        if (!ok) {
          att.fails += 1;
          if (att.fails >= 10) { att.blockedUntil = Date.now() + 15 * 60e3; att.fails = 0; }
          loginAttempts.set(ip, att);
          return json(res, 401, { error: 'Senha inválida ou ADMIN_PASSWORD não configurada' });
        }
        loginAttempts.delete(ip);
        const token = sign({ role: 'admin', exp: Date.now() + 12 * 3600e3 });
        return json(res, 200, { ok: true }, { 'Set-Cookie': `admin_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secureCookie(req)}` });
      }
      if (url.pathname.startsWith('/api/admin/')) {
        if (!verifySession(req)) return json(res, 401, { error: 'Não autorizado' });
        if (req.method === 'POST' && url.pathname === '/api/admin/logout')
          return json(res, 200, { ok: true }, { 'Set-Cookie': 'admin_session=; HttpOnly; Path=/; Max-Age=0' });
        if (req.method === 'GET' && url.pathname === '/api/admin/dashboard') return json(res, 200, domain.dashboard());
        if (req.method === 'GET' && url.pathname === '/api/admin/users') return json(res, 200, domain.adminUsers(url.searchParams.get('q') || ''));
        if (req.method === 'GET' && url.pathname === '/api/admin/withdrawals') return json(res, 200, domain.adminWithdrawals());
        if (req.method === 'GET' && url.pathname === '/api/admin/referrals') return json(res, 200, domain.adminReferrals());
        if (req.method === 'POST' && url.pathname === '/api/admin/settings') return json(res, 200, domain.updateSettings(await readBody(req)));
        let m = url.pathname.match(/^\/api\/admin\/withdrawals\/(\d+)\/decision$/);
        if (req.method === 'POST' && m) {
          const { decision, note } = await readBody(req);
          const w = domain.decideWithdrawal(Number(m[1]), decision, note || '');
          const user = domain.userById(w.user_id);
          bot.notify(user.telegram_id, `🏦 Atualização do saque #${w.id}: ${w.status}. Qualquer informação ou dúvida, só falar com o suporte.`).catch(() => {});
          return json(res, 200, w);
        }
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/referral$/);
        if (req.method === 'POST' && m) return json(res, 200, domain.adminAddReferral(Number(m[1])));
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/receita-check$/);
        if (req.method === 'POST' && m) { const b = await readBody(req); return json(res, 200, domain.setReceitaCheck(Number(m[1]), b.status, b.note || '')); }
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/balance$/);
        if (req.method === 'POST' && m) { const b = await readBody(req); return json(res, 200, domain.adjustBalance(Number(m[1]), b.amount_cents)); }
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/status$/);
        if (req.method === 'POST' && m) {
          const { status, note } = await readBody(req);
          return json(res, 200, domain.setUserStatus(Number(m[1]), status, note || ''));
        }

        if (req.method === 'GET' && url.pathname === '/api/admin/levels') return json(res, 200, domain.adminLevelRequests());
        m = url.pathname.match(/^\/api\/admin\/levels\/(\d+)\/decision$/);
        if (req.method === 'POST' && m) { const { decision, note } = await readBody(req); return json(res, 200, domain.decideLevelRequest(Number(m[1]), decision, note || '')); }
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/profile$/);
        if (req.method === 'GET' && m) { const prof = domain.adminUserProfile(Number(m[1])); return prof ? json(res, 200, prof) : json(res, 404, { error: 'Usuário não encontrado' }); }
        if (req.method === 'GET' && url.pathname === '/api/admin/group') return json(res, 200, domain.groupStatus());
        if (req.method === 'POST' && url.pathname === '/api/admin/group/test') {
          const g = domain.groupStatus();
          if (!g.group_id) return json(res, 200, { ...g, test: { ok: false, error: 'group_id_not_configured' } });
          try { const chat = await bot.api('getChat', { chat_id: g.group_id });
            if (chat.title) domain.updateSettings({ group_name: chat.title });
            return json(res, 200, { ...domain.groupStatus(), test: { ok: true, title: chat.title || null, type: chat.type || null } });
          } catch (e) { return json(res, 200, { ...g, test: { ok: false, error: e.message } }); }
        }
        if (req.method === 'GET' && url.pathname === '/api/admin/missions') return json(res, 200, domain.listMissions());
        if (req.method === 'POST' && url.pathname === '/api/admin/missions') return json(res, 200, domain.upsertMission(await readBody(req)));
        m = url.pathname.match(/^\/api\/admin\/missions\/(\d+)\/complete$/);
        if (req.method === 'POST' && m) { const { user_id, note } = await readBody(req); return json(res, 200, domain.completeMissionManually(Number(user_id), Number(m[1]), note || '')); }
        if (req.method === 'GET' && url.pathname === '/api/admin/campaigns') return json(res, 200, domain.listCampaigns());
        if (req.method === 'POST' && url.pathname === '/api/admin/campaigns') return json(res, 200, domain.upsertCampaign(await readBody(req)));
        if (req.method === 'GET' && url.pathname === '/api/admin/fraud') return json(res, 200, domain.adminFraud());
        if (req.method === 'GET' && url.pathname === '/api/admin/audit') return json(res, 200, domain.adminAudit());
        if (req.method === 'GET' && url.pathname === '/api/admin/notifications') return json(res, 200, domain.adminNotifications());
        if (req.method === 'GET' && url.pathname === '/api/admin/ranking') return json(res, 200, domain.ranking(url.searchParams.get('period') || 'all', 10));
        m = url.pathname.match(/^\/api\/admin\/withdrawals\/(\d+)\/approve-pay$/);
        if (req.method === 'POST' && m) {
          const { note } = await readBody(req);
          let w = domain.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(Number(m[1]));
          if (!w) return json(res, 404, { error: 'Saque não encontrado' });
          if (w.status === 'paid') return json(res, 200, { withdrawal: w, payout: { status: 'already_paid' } });
          if (!['pending_manual','in_analysis','approved_pending_payout','payment_processing','payment_failed'].includes(w.status))
            return json(res, 400, { error: `Saque em status ${w.status} não pode ser aprovado/pago` });
          domain.assertReceitaChecked(w.user_id); // pendente/divergente: não aprova nem inicia payout
          if (w.status === 'pending_manual' || w.status === 'in_analysis') w = domain.decideWithdrawal(w.id, 'approve', note || '');
          try {
            const payout = await mp.createPayout(w);
            // Só marca pago com confirmação efetiva do provedor.
            if (payout && ['approved','paid','completed'].includes(String(payout.status))) {
              w = domain.decideWithdrawal(w.id, 'mark_paid', String(payout.id || 'payout'));
              return json(res, 200, { withdrawal: w, payout });
            }
            domain.db.prepare("UPDATE withdrawals SET status='payment_processing' WHERE id=?").run(w.id);
            domain.db.prepare('INSERT INTO payout_transactions(withdrawal_id,provider_payout_id,status,detail) VALUES(?,?,?,?)')
              .run(w.id, payout?.id ? String(payout.id) : null, String(payout?.status || 'processing'), 'Aguardando confirmação do provedor');
            return json(res, 200, { withdrawal: domain.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(w.id), payout });
          } catch (e) {
            domain.db.prepare('INSERT INTO payout_transactions(withdrawal_id,status,detail) VALUES(?,?,?)')
              .run(w.id, 'awaiting_manual_or_payouts', e.message);
            domain.audit('withdrawal.approve_pay_blocked', 'withdrawal', w.id, e.message);
            const u2 = domain.userById(w.user_id); if (u2) bot.notify(u2.telegram_id, `🏦 Saque #${w.id} aprovado, aguardando pagamento manual.`).catch(() => {});
            return json(res, 200, { withdrawal: w, payout: { status: 'not_started', limitation: e.message } });
          }
        }
        return json(res, 404, { error: 'Rota não encontrada' });
      }
      const files = { '/': 'index.html', '/admin': 'index.html', '/admin.css': 'admin.css', '/admin.js': 'admin.js' };
      if (req.method === 'GET' && files[url.pathname]) {
        const file = path.join(__dirname, '..', 'public', files[url.pathname]);
        const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }); return res.end(fs.readFileSync(file));
      }
      return json(res, 404, { error: 'Não encontrado' });
    } catch (e) {
      console.error(e);
      return json(res, 400, { error: e.message });
    }
  });
  return { server, db, domain, mp, bot };
}

if (require.main === module) {
  const { server, bot } = createApp();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`[http] http://localhost:${port}  painel: /admin  health: /health`));
  bot.startPolling().catch(e => console.error('[telegram]', e));
}
module.exports = { createApp };
