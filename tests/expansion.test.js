'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { Domain } = require('../src/domain');
const { createApp } = require('../src/server');

function setup(env = {}) {
  const db = openDatabase(':memory:');
  return { db, domain: new Domain(db, { RETENTION_HOURS: '0', CAMPAIGN_BUDGET_CENTS: '100000', ...env }) };
}
function addReferrals(domain, referrer, n, startId) {
  for (let i = 0; i < n; i++) {
    const u = domain.registerUser({ telegramId: String(startId + i), referralCode: referrer.referral_code }).user;
    domain.validateChannelMembership(u.id, true);
  }
}

test('níveis: evolução nunca automática, só após aprovação manual', () => {
  const { domain } = setup();
  const a = domain.registerUser({ telegramId: '1' }).user;
  addReferrals(domain, a, 11, 100);
  assert.equal(domain.userById(a.id).level, 'Bronze');
  const reqs = domain.adminLevelRequests();
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].to_level, 'Prata');
  assert.equal(reqs[0].status, 'pending');
  // 12ª indicação ainda paga Bronze R$0,50
  const before = domain.wallet(a.id).available_cents;
  addReferrals(domain, a, 1, 200);
  assert.equal(domain.wallet(a.id).available_cents - before, 50);
  domain.decideLevelRequest(reqs[0].id, 'approve');
  assert.equal(domain.userById(a.id).level, 'Prata');
  const before2 = domain.wallet(a.id).available_cents;
  addReferrals(domain, a, 1, 300);
  assert.equal(domain.wallet(a.id).available_cents - before2, 100);
  assert.equal(domain.levelInfo(a.id).next.name, 'Ouro');
});

test('teto de lançamento individual de R$25 em crédito promocional/missão', () => {
  const { domain } = setup();
  const a = domain.registerUser({ telegramId: '1' }).user;
  assert.throws(() => domain.creditPromo(a.id, 2501), /teto/);
  assert.equal(domain.creditPromo(a.id, 2500).status, 'credited');
  assert.equal(domain.wallet(a.id).promo_cents, 2500);
  assert.equal(domain.wallet(a.id).available_cents, 0); // promo não é sacável
  assert.throws(() => domain.upsertMission({ title: 'X', reward_cents: 2600 }), /teto/);
});

test('loja: categoria/produto/carrinho/cupom/pedido/cashback separado/estoque', () => {
  const { domain } = setup({ CASHBACK_PERCENT: '10', CASHBACK_BUDGET_CENTS: '10000' });
  const a = domain.registerUser({ telegramId: '1' }).user;
  const cat = domain.upsertCategory({ name: 'Cursos' });
  const prod = domain.upsertProduct({ name: 'Curso Bot', price_cents: 10000, stock: 5, kind: 'physical', category_id: cat.id });
  domain.upsertCoupon({ code: 'BEMVINDO10', discount_percent: 10, max_uses: 5 });
  domain.addToCart(a.id, prod.id, 2);
  const order = domain.checkout(a.id, { couponCode: 'bemvindo10' });
  assert.equal(order.subtotal_cents, 20000);
  assert.equal(order.discount_cents, 2000);
  assert.equal(order.total_cents, 18000);
  assert.equal(domain.listProducts({ activeOnly: false })[0].stock, 3);
  domain.attachOrderProvider(order.id, 'pay-order-1');
  const paid = domain.confirmOrderByProviderPayment('pay-order-1', 18000);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.order.cashback_cents, 1800);
  assert.equal(domain.wallet(a.id).cashback_cents, 1800);
  assert.equal(domain.wallet(a.id).available_cents, 0); // cashback não sacável
  assert.equal(domain.confirmOrderByProviderPayment('pay-order-1', 18000).status, 'already_processed');
  // cancelamento devolve estoque
  domain.addToCart(a.id, prod.id, 1);
  const o2 = domain.checkout(a.id, {});
  domain.setOrderStatus(o2.id, 'cancelled');
  assert.equal(domain.listProducts({ activeOnly: false })[0].stock, 3);
});

test('missões/campanhas configuráveis e ranking por período', () => {
  const { domain } = setup();
  const a = domain.registerUser({ telegramId: '1', username: 'ana' }).user;
  addReferrals(domain, a, 3, 100);
  const mission = domain.upsertMission({ title: 'Convide 3', reward_cents: 300, goal_type: 'referrals', goal_target: 3, period: 'weekly' });
  assert.equal(domain.claimMission(a.id, mission.id).status, 'completed');
  assert.equal(domain.claimMission(a.id, mission.id).status, 'already_completed');
  assert.equal(domain.wallet(a.id).promo_cents, 300);
  const camp = domain.upsertCampaign({ title: 'Lançamento', budget_cents: 5000 });
  assert.equal(domain.listCampaigns()[0].id, camp.id);
  for (const period of ['day', 'week', 'month', 'all']) {
    assert.equal(domain.ranking(period, 10)[0].valid_referrals, 3);
  }
  assert.ok(domain.adminNotifications().length > 0);
  const prof = domain.adminUserProfile(a.id);
  assert.equal(prof.level.current, 'Bronze');
  assert.equal(prof.missions.length, 1);
});

test('HTTP: login, seções admin e Aprovar e Pagar sem payouts não marca pago', async () => {
  const app = createApp({ DATABASE_PATH: ':memory:', ADMIN_PASSWORD: 'segredo-teste', SESSION_SECRET: 's',
    RETENTION_HOURS: '0', CAMPAIGN_BUDGET_CENTS: '100000' });
  const { domain } = app;
  const a = domain.registerUser({ telegramId: '1', username: 'ana' }).user;
  addReferrals(domain, a, 5, 100);
  domain.verifyIdentity(a.id, '529.982.247-25', 'ana@example.com');
  const w = domain.requestWithdrawal(a.id, 250);
  await new Promise(r => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.payouts_enabled, false);
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'segredo-teste' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const auth = { headers: { 'Content-Type': 'application/json', Cookie: cookie } };
    for (const path of ['dashboard', 'levels', 'users', 'withdrawals', 'referrals', 'categories', 'products', 'orders', 'coupons', 'missions', 'campaigns', 'fraud', 'audit', 'notifications', 'ranking?period=week']) {
      const res = await fetch(`${base}/api/admin/${path}`, auth);
      assert.equal(res.status, 200, path);
    }
    const prof = await (await fetch(`${base}/api/admin/users/${a.id}/profile`, auth)).json();
    assert.equal(prof.user.username, 'ana');
    const r = await (await fetch(`${base}/api/admin/withdrawals/${w.id}/approve-pay`, { method: 'POST', ...auth, body: '{}' })).json();
    assert.equal(r.withdrawal.status, 'approved_pending_payout');
    assert.match(r.payout.limitation, /não habilitados|validação/);
    assert.equal(domain.wallet(a.id).total_withdrawn_cents, 0);
    const html = await (await fetch(`${base}/admin`)).text();
    assert.match(html, /Aprovação de níveis/);
  } finally {
    await new Promise(r => app.server.close(r));
  }
});
