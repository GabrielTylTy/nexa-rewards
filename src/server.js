'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadEnv } = require('./env'); loadEnv();
const { openDatabaseFromEnv } = require('./db');
const { Domain } = require('./domain');
const { MercadoPagoService, processMercadoPagoWebhook } = require('./mercadopago');
const { EfiService, processEfiWebhook } = require('./efi');
const { TelegramBot, TERMS } = require('./telegram');

function createApp(env = process.env) {
  const db = openDatabaseFromEnv(env); // DATABASE_URL=postgres:// -> Neon; senão SQLite
  const domain = new Domain(db, env);
  const mp = new MercadoPagoService(env);
  const efi = new EfiService(env);
  const payoutProvider = () => efi.payoutsEnabled ? efi : mp; // Efí tem prioridade p/ saque automático
  const bot = new TelegramBot({ domain, mp, efi, env });
  domain.notifier = (telegramId, text, opts) => bot.notify(telegramId, text, opts);
  let syncing = false;
  // Depósito novo é Efí (cobrança Pix); pendente antigo do Mercado Pago
  // confirma pela rota legada. Só credita com consulta ao provedor aprovada.
  const syncAllDeposits = async (list) => { if (syncing) return; syncing = true; try { for (const d of (list ?? domain.allPendingDeposits())) { try {
    if (d.provider === 'efi') { if (!efi.configured || !efi.depositsEnabled) continue;
      const cob = await efi.getPixCharge(d.provider_payment_id);
      if (cob.status === 'approved') domain.confirmDepositByProviderPayment(d.provider_payment_id, cob.amount_cents, { externalReference: `deposit:${d.id}`, currency: 'BRL', paymentMethodId: 'pix' });
    } else if (mp.configured) { const pay = await mp.getPayment(d.provider_payment_id);
      if (pay.status === 'approved') domain.confirmDepositByProviderPayment(d.provider_payment_id, Math.round(Number(pay.transaction_amount)*100), { externalReference: pay.external_reference, currency: pay.currency_id, paymentMethodId: pay.payment_method_id }); }
  } catch {} } } finally { syncing = false; } };
  const syncLoop=async()=>{ try { domain.releaseMaturedRewards(); } catch {} const list=(efi.configured||mp.configured)?domain.allPendingDeposits():[]; const had=list.length>0; if(had) await syncAllDeposits(list); setTimeout(syncLoop, had?5000:20000).unref?.(); }; setTimeout(syncLoop,5000).unref?.();
  // Saque Efí em payment_processing: consulta a Efí até REALIZADO, marca
  // pago e avisa o usuário no Telegram (confirmPayoutPaid notifica 1x).
  // Recusado/devolvido volta p/ pagamento manual; erro de rede mantém
  // processing e o próximo ciclo tenta de novo. Sem sobreposição.
  let syncingPayouts = false;
  const syncProcessingWithdrawals = async () => {
    if (!efi.payoutsEnabled || !efi.configured || syncingPayouts) return 0;
    const list = domain.processingWithdrawals();
    if (!list.length) return 0;
    syncingPayouts = true;
    try {
      for (const w of list) {
        try {
          const p = await efi.getPayout(w.id);
          if (p.status === 'completed') domain.confirmPayoutPaid(w.id, String(p.id || p.id_envio || ''));
          else if (p.status === 'error') domain.failProcessingPayout(w.id, 'Payout recusado/devolvido pela Efí; aguardando pagamento manual');
          // processing/not_found: aguarda próximo ciclo (nunca marca pago)
        } catch { /* rede/auth: mantém payment_processing, retry no próximo ciclo */ }
      }
    } finally { syncingPayouts = false; }
    return list.length;
  };
  const payoutLoop = async () => { let had = 0; try { had = await syncProcessingWithdrawals(); } catch {}
    setTimeout(payoutLoop, had ? 5000 : 20000).unref?.(); };
  setTimeout(payoutLoop, 5000).unref?.();
  const secret = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'); // sem segredo fixo conhecido: sessão só vale neste processo
  if (env.SESSION_SECRET && env.SESSION_SECRET.length < 32) console.warn('[segurança] SESSION_SECRET curto (<32 caracteres); gere um segredo longo');
  const adminPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : '';
  if (adminPassword && adminPassword.length < 12) console.warn('[segurança] ADMIN_PASSWORD curta (<12 caracteres); troque por uma senha longa e única');
  // Sessão amarrada à senha vigente: trocar/remover ADMIN_PASSWORD invalida
  // na hora todos os cookies já emitidos (sem isso, sessão antiga de 12h
  // continuava entrando mesmo com a senha trocada/apagada no Render).
  const passwordVersion = adminPassword
    ? crypto.createHmac('sha256', secret).update('admin-password:' + adminPassword).digest('hex').slice(0, 32) : '';
  let healthCache = null;
  const staticCache = new Map(); // painel: arquivo lido 1x, ETag p/ 304
  const revokedSessions = new Set(); // jti revogados no logout (sessão não vale após sair)

  const sign = payload => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return `${body}.${sig}`;
  };
  const verifySession = req => {
    if (!adminPassword) return false; // sem senha configurada, nenhuma sessão vale
    const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('admin_session='));
    if (!cookie) return false;
    const [body, sig] = cookie.slice('admin_session='.length).split('.');
    if (!body || !sig) return false;
    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    try { const p = JSON.parse(Buffer.from(body, 'base64url').toString());
      return p.role === 'admin' && p.pv === passwordVersion && typeof p.jti === 'string' && p.jti.length > 0
        && typeof p.exp === 'number' && p.exp > Date.now() && p.exp <= Date.now() + 13 * 3600e3 && !revokedSessions.has(p.jti);
    } catch { return false; }
  };
  const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
  const json = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS, ...headers }); res.end(JSON.stringify(data));
  };
  const readBody = (req, limit = 262144) => new Promise((resolve, reject) => {
    let raw = ''; let bytes = 0; let done = false;
    req.on('data', c => { bytes += c.length; if (bytes > limit) { if (!done) { done = true;
      const e = new Error('Corpo da requisição muito grande'); e.status = 413; reject(e); } return; } raw += c; });
    req.on('end', () => { if (done) return; done = true; try { const v = raw ? JSON.parse(raw) : {};
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new Error('JSON inválido')); resolve(v); } catch { reject(new Error('JSON inválido')); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
  const loginAttempts = new Map(); // ip -> {fails, blockedUntil}
  const webhookHits = new Map(); // ip -> {count, resetAt}
  const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
  const secureCookie = req => String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  // Anti-CSRF: POST exige JSON (form cross-site não consegue sem preflight)
  // e Origin/Sec-Fetch-Site, quando presentes, têm de ser da mesma origem.
  const csrfBlocked = req => {
    if (!String(req.headers['content-type'] || '').includes('application/json')) return 415;
    const origin = req.headers.origin;
    if (origin) { try { if (new URL(origin).host !== req.headers.host) return 403; } catch { return 403; } }
    if (req.headers['sec-fetch-site'] === 'cross-site') return 403;
    return 0;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/health') {
        // Health público mínimo, mas honesto: ping no banco (cache 5s p/
        // não custar round-trip a cada keep-alive).
        const now = Date.now();
        if (!healthCache || now - healthCache.at > 5000) {
          let dbOk = true; try { db.prepare('SELECT 1 AS ok').get(); } catch { dbOk = false; }
          healthCache = { at: now, dbOk };
        }
        return json(res, healthCache.dbOk ? 200 : 503, { ok: healthCache.dbOk, database: db.kind || 'sqlite', telegram_configured: bot.configured, mercadopago_configured: mp.configured,
          payouts_enabled: mp.payoutsEnabled || efi.payoutsEnabled, efi_payouts_enabled: efi.payoutsEnabled, efi_configured: efi.configured, efi_deposits_enabled: efi.configured && efi.depositsEnabled });
      }
      if (req.method === 'GET' && url.pathname === '/terms') return json(res, 200, { terms: TERMS });
      if (req.method === 'POST' && url.pathname === '/webhooks/mercadopago') {
        const ip = clientIp(req), now = Date.now();
        const hit = webhookHits.get(ip);
        if (!hit || hit.resetAt < now) { if (webhookHits.size > 5000) webhookHits.clear(); webhookHits.set(ip, { count: 1, resetAt: now + 60e3 }); }
        else if (++hit.count > 120) return json(res, 429, { error: 'Muitas requisições' });
        const body = await readBody(req, 65536);
        const result = await processMercadoPagoWebhook({ domain, mp, headers: req.headers, body,
          query: Object.fromEntries(url.searchParams) });
        return json(res, result.status === 'invalid_signature' ? 401 : 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/webhooks/efi') {
        // Notificações Pix da Efí (depósito recebido e exigência p/ envio).
        // Nada é creditado/pago pelo payload: depósito só com cobrança
        // CONCLUIDA consultada na API, saque só com REALIZADO. Sem gravar
        // PII, com limite e rate limit iguais ao do MP.
        const ip = clientIp(req), now = Date.now();
        const hit = webhookHits.get(ip);
        if (!hit || hit.resetAt < now) { if (webhookHits.size > 5000) webhookHits.clear(); webhookHits.set(ip, { count: 1, resetAt: now + 60e3 }); }
        else if (++hit.count > 120) return json(res, 429, { error: 'Muitas requisições' });
        let body = {};
        try { body = await readBody(req, 65536); } catch { body = {}; }
        if (res.writableEnded || res.destroyed) return;
        // Payload não credita: processEfiWebhook consulta a cobrança na API
        // e só credita CONCLUIDA com valor batendo. Polling é o fallback.
        if (efi.configured && efi.depositsEnabled) processEfiWebhook({ domain, efi, body }).catch(() => {});
        syncProcessingWithdrawals().catch(() => {}); // banco creditou: confere e avisa já, sem esperar o polling
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/login') {
        const blocked = csrfBlocked(req);
        if (blocked) return json(res, blocked, { error: blocked === 415 ? 'Content-Type deve ser application/json' : 'Origem não permitida' });
        const ip = clientIp(req); // último IP da cadeia (o proxy acrescenta o real; o primeiro é forjável)
        const att = loginAttempts.get(ip) || { fails: 0, blockedUntil: 0 };
        if (att.blockedUntil > Date.now()) return json(res, 429, { error: 'Muitas tentativas; aguarde alguns minutos' });
        const { password } = await readBody(req, 16384);
        const digest = v => crypto.createHash('sha256').update(v).digest();
        // Só string exata: sem coerção (["senha"], 123, true etc. não entram).
        const ok = Boolean(adminPassword) && typeof password === 'string' && password.length > 0
          && crypto.timingSafeEqual(digest(password), digest(adminPassword));
        if (!ok) {
          att.fails += 1;
          if (att.fails >= 10) { att.blockedUntil = Date.now() + 15 * 60e3; att.fails = 0; }
          if (loginAttempts.size > 5000) for (const [k, v] of loginAttempts) if (v.blockedUntil < Date.now() && !v.fails) loginAttempts.delete(k);
          loginAttempts.set(ip, att);
          await new Promise(r => setTimeout(r, 300)); // atrasa força bruta sem travar o admin legítimo
          return json(res, 401, { error: 'Senha inválida ou ADMIN_PASSWORD não configurada' });
        }
        loginAttempts.delete(ip);
        const token = sign({ role: 'admin', pv: passwordVersion, jti: crypto.randomBytes(16).toString('hex'), exp: Date.now() + 12 * 3600e3 });
        return json(res, 200, { ok: true }, { 'Set-Cookie': `admin_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secureCookie(req)}` });
      }
      if (url.pathname.startsWith('/api/admin/')) {
        if (req.method === 'POST') {
          const blocked = csrfBlocked(req);
          if (blocked) return json(res, blocked, { error: blocked === 415 ? 'Content-Type deve ser application/json' : 'Origem não permitida' });
        }
        if (!verifySession(req)) return json(res, 401, { error: 'Não autorizado' });
        if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
          try { const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('admin_session='));
            const p = JSON.parse(Buffer.from(c.slice('admin_session='.length).split('.')[0], 'base64url').toString());
            if (p.jti) { if (revokedSessions.size > 10000) revokedSessions.clear(); revokedSessions.add(p.jti); } } catch {}
          return json(res, 200, { ok: true }, { 'Set-Cookie': `admin_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie(req)}` });
        }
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
          const labels = { approved_pending_payout: 'aprovado, aguardando pagamento', rejected: 'recusado (saldo devolvido)', paid: 'pago' };
          // Aprovação manual some em 5s (pedido do dono); recusa/pago ficam.
          bot.notify(user.telegram_id, `🏦 Saque #${w.id} ${labels[w.status] || w.status}. Qualquer informação ou dúvida, só falar com o suporte.`,
            w.status === 'approved_pending_payout' ? { deleteAfterMs: 5000 } : {}).catch(() => {});
          return json(res, 200, w);
        }
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/referral$/);
        if (req.method === 'POST' && m) return json(res, 200, domain.adminAddReferral(Number(m[1]), req.headers['idempotency-key']));
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/receita-check$/);
        if (req.method === 'POST' && m) { const b = await readBody(req); return json(res, 200, domain.setReceitaCheck(Number(m[1]), b.status, b.note || '')); }
        m = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/balance$/);
        if (req.method === 'POST' && m) { const b = await readBody(req); return json(res, 200, domain.adjustBalance(Number(m[1]), b.amount_cents, req.headers['idempotency-key'])); }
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
          // Reivindica o saque atomicamente: clique duplo/requisição paralela
          // não inicia payout duas vezes (só quem muda o status prossegue).
          const claim = domain.db.prepare(`UPDATE withdrawals SET status='payment_processing',decided_at=datetime('now') WHERE id=?
            AND (status IN ('approved_pending_payout','payment_failed')
              OR (status='payment_processing' AND (decided_at IS NULL OR decided_at<datetime('now','-2 minutes'))))`).run(w.id);
          if (!claim.changes) return json(res, 409, { error: 'Saque já está sendo processado' });
          try {
            const payout = await payoutProvider().createPayout(w);
            // Só marca pago com confirmação efetiva do provedor (+ aviso no Telegram).
            if (payout && ['approved','paid','completed'].includes(String(payout.status))) {
              w = domain.confirmPayoutPaid(w.id, String(payout.id || 'payout')).withdrawal;
              return json(res, 200, { withdrawal: w, payout });
            }
            if (payout && ['error','rejected','canceled','cancelled','failed'].includes(String(payout.status))) {
              w = domain.failProcessingPayout(w.id, `Payout ${payout.status}${payout.id ? ` (${payout.id})` : ''} recusado pelo provedor; aguardando pagamento manual`).withdrawal;
              return json(res, 200, { withdrawal: w, payout: { ...payout, limitation: 'Payout recusado pelo provedor; saque permanece aprovado para pagamento manual.' } });
            }
            domain.db.prepare('INSERT INTO payout_transactions(withdrawal_id,provider_payout_id,status,detail) VALUES(?,?,?,?)')
              .run(w.id, payout?.id ? String(payout.id) : null, String(payout?.status || 'processing'), 'Aguardando confirmação do provedor');
            const u3 = domain.userById(w.user_id);
            if (u3) bot.notify(u3.telegram_id, `🏦 Saque #${w.id} aprovado e em processamento no banco. Avisamos aqui quando creditar.`, { deleteAfterMs: 5000 }).catch(() => {});
            return json(res, 200, { withdrawal: domain.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(w.id), payout });
          } catch (e) {
            domain.db.prepare("UPDATE withdrawals SET status='approved_pending_payout' WHERE id=? AND status='payment_processing'").run(w.id);
            w = domain.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(w.id);
            domain.db.prepare('INSERT INTO payout_transactions(withdrawal_id,status,detail) VALUES(?,?,?)')
              .run(w.id, 'awaiting_manual_or_payouts', e.message);
            domain.audit('withdrawal.approve_pay_blocked', 'withdrawal', w.id, e.message);
            // Aviso de saque aguardando pagamento manual: some após 5 segundos.
            const u2 = domain.userById(w.user_id); if (u2) bot.notify(u2.telegram_id, `🏦 Saque #${w.id} aprovado, aguardando pagamento manual.`, { deleteAfterMs: 5000 }).catch(() => {});
            return json(res, 200, { withdrawal: w, payout: { status: 'not_started', limitation: e.message } });
          }
        }
        return json(res, 404, { error: 'Rota não encontrada' });
      }
      if (url.pathname === '/favicon.ico') { res.writeHead(204, SEC_HEADERS); return res.end(); }
      const files = { '/': 'index.html', '/admin': 'index.html', '/admin.css': 'admin.css', '/admin.js': 'admin.js' };
      if ((req.method === 'GET' || req.method === 'HEAD') && files[url.pathname]) {
        const name = files[url.pathname];
        if (!staticCache.has(name)) {
          const body = fs.readFileSync(path.join(__dirname, '..', 'public', name));
          staticCache.set(name, { body, etag: '"' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 16) + '"' });
        }
        const { body, etag } = staticCache.get(name);
        const type = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html';
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', ...SEC_HEADERS }); return res.end(); }
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': body.length, 'Cache-Control': 'no-cache', ETag: etag, ...SEC_HEADERS });
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
      return json(res, 404, { error: 'Não encontrado' });
    } catch (e) {
      console.error(e);
      // Não vaza stack/caminho/segredo: só a mensagem de domínio, truncada.
      if (res.writableEnded || res.destroyed) return;
      const msg = String(e.message || 'Erro interno').replace(/(postgres(?:ql)?:\/\/)[^\s]+/gi, '$1[oculto]').slice(0, 300);
      return json(res, e.status || 400, { error: msg });
    }
  });
  server.headersTimeout = 15000; server.requestTimeout = 60000; server.keepAliveTimeout = 5000;
  return { server, db, domain, mp, efi, bot, syncProcessingWithdrawals, syncAllDeposits };
}

if (require.main === module) {
  const { server, bot } = createApp();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`[http] http://localhost:${port}  painel: /admin  health: /health`));
  bot.startPolling().catch(e => console.error('[telegram]', e));
  // Deploy/restart (Render manda SIGTERM): para de aceitar e encerra limpo.
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { bot.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref?.(); });
}
module.exports = { createApp };
