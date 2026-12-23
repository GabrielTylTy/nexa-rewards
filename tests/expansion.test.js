'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { Domain } = require('../src/domain');
const { createApp } = require('../src/server');
const { TelegramBot } = require('../src/telegram');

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
  // 12ª indicação fica pendente pelo limite Bronze de 10
  const before = domain.wallet(a.id).available_cents;
  addReferrals(domain, a, 1, 200);
  assert.equal(domain.wallet(a.id).available_cents - before, 0);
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

test('sem loja/e-commerce e faixas de saque por nível aprovado', () => {
  const { domain } = setup();
  const a = domain.registerUser({ telegramId: '1', username: 'ana' }).user;
  addReferrals(domain, a, 5, 100);
  domain.verifyIdentity(a.id, '529.982.247-25', 'ana@example.com');
  assert.equal(domain.withdrawalAllowance(a.id).limit_cents, 250);
  const w = domain.requestWithdrawal(a.id, 250);
  assert.equal(w.fee_cents, 63); assert.equal(w.net_amount_cents, 187);
  // pendente já consome a faixa bruta
  assert.equal(domain.withdrawalAllowance(a.id).remaining_cents, 0);
  domain.decideWithdrawal(w.id, 'approve'); domain.decideWithdrawal(w.id, 'mark_paid', 'pix-1');
  assert.throws(() => domain.requestWithdrawal(a.id, 250), /Limite de saque do nível Bronze/);
  // sobe para Prata só com aprovação manual: libera 2ª faixa (total R$ 5,00)
  addReferrals(domain, a, 6, 200);
  const req = domain.adminLevelRequests().find(r => r.to_level === 'Prata');
  domain.decideLevelRequest(req.id, 'approve');
  const allowance = domain.withdrawalAllowance(a.id);
  assert.equal(allowance.bands, 2); assert.equal(allowance.limit_cents, 500); assert.equal(allowance.remaining_cents, 250);
  const w2 = domain.requestWithdrawal(a.id, 250);
  assert.equal(w2.status, 'pending_manual');
  const d = domain.dashboard();
  assert.equal('orders' in d, false); assert.equal('products_active' in d, false);
});

test('seed idempotente das 20 missões por nível, critérios e campanha manual', () => {
  const { db, domain } = setup();
  assert.equal(domain.listMissions().filter(m => m.seed_key).length, 20);
  new Domain(db, { RETENTION_HOURS: '0' }); // reabrir não duplica
  assert.equal(domain.listMissions().filter(m => m.seed_key).length, 20);
  for (const level of ['Bronze','Prata','Ouro','Diamante','Elite'])
    assert.equal(domain.listMissions().filter(m => m.level === level && m.seed_key).length, 4, level);
  const a = domain.registerUser({ telegramId: '1' }).user;
  const byKey = Object.fromEntries(domain.listMissions(a.id).map(m => [m.seed_key, m]));
  assert.equal(byKey['default:bronze:1'].goal_type, 'deposit'); // opcional
  domain.verifyIdentity(a.id, '529.982.247-25', 'ana@example.com');
  assert.throws(() => domain.claimMission(a.id, byKey['default:bronze:2'].id), /depósito de R\$ 10/);
  const dep0 = domain.createDeposit(a.id, 1000); domain.attachDepositProvider(dep0.id, 'dep-mission'); domain.confirmDepositByProviderPayment('dep-mission', 1000);
  assert.equal(domain.claimMission(a.id, byKey['default:bronze:1'].id).status, 'completed');
  assert.equal(domain.claimMission(a.id, byKey['default:bronze:2'].id).status, 'completed');
  domain.recordGroupCheck(a.id, { groupId: '-1001', status: 'member', isMember: true }); domain.recordEvent(a.id, 'referrals');
  assert.equal(domain.claimMission(a.id, byKey['default:bronze:3'].id).status, 'completed');
  assert.equal(domain.claimMission(a.id, byKey['default:bronze:4'].id).status, 'completed');
  assert.throws(() => domain.claimMission(a.id, byKey['default:prata:2'].id), /nível Prata/);
  // campanha manual: usuário não se autovalida; admin valida
  const camp = domain.upsertMission({ title: 'Campanha teste', level: 'Bronze', goal_type: 'campaign_manual', goal_target: 1 });
  assert.throws(() => domain.claimMission(a.id, camp.id), /aguardando confirmação/);
  assert.equal(domain.completeMissionManually(a.id, camp.id).status, 'completed');
});

test('grupo oficial: registro de verificações e status', () => {
  const { domain } = setup();
  const a = domain.registerUser({ telegramId: '1' }).user;
  domain.updateSettings({ group_id: '-100123', group_name: 'Grupo Teste' });
  domain.recordGroupCheck(a.id, { groupId: '-100123', status: 'left', isMember: false });
  let g = domain.groupStatus();
  assert.equal(g.integration_status, 'configured'); assert.equal(g.non_members, 1);
  domain.recordGroupCheck(a.id, { groupId: '-100123', status: 'member', isMember: true });
  g = domain.groupStatus();
  assert.equal(g.members, 1); assert.equal(g.recent_checks.length, 2);
  assert.equal(domain.userById(a.id).group_member_status, 'member');
});

test('menu principal exato, depósito dentro da carteira e sem loja', () => {
  const { domain } = setup();
  const bot = new TelegramBot({ domain, mp: { configured: false }, env: {} });
  const labels = bot.menu().inline_keyboard.flat().map(b => b.text.replace(/^\S+\s/, ''));
  assert.deepEqual(labels, ['Meu perfil','Minhas indicações','Minha carteira','Depósito','Sacar dinheiro','Meu nível','Missões','Ranking','Histórico financeiro','Grupo oficial','Suporte']);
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
    for (const path of ['dashboard', 'levels', 'users', 'withdrawals', 'referrals', 'group', 'missions', 'campaigns', 'fraud', 'audit', 'notifications', 'ranking?period=week']) {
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
    assert.match(html, /Grupo oficial/);
    assert.doesNotMatch(html, /Loja|Pedidos|Produtos|Cupons/);
    for (const path of ['categories','products','orders','coupons']) {
      const res = await fetch(`${base}/api/admin/${path}`, auth);
      assert.equal(res.status, 404, path);
    }
  } finally {
    await new Promise(r => app.server.close(r));
  }
});
