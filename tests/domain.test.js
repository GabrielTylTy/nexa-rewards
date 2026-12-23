'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { openDatabase } = require('../src/db');
const { Domain, validateCpf, detectPixKey } = require('../src/domain');
const { MercadoPagoService, processMercadoPagoWebhook } = require('../src/mercadopago');

function setup(env = {}) {
  const db = openDatabase(':memory:');
  const domain = new Domain(db, { RETENTION_HOURS: '0', MIN_WITHDRAW_CENTS: '250', REWARD_CENTS: '250', INITIAL_WITHDRAWAL_REFERRALS: '1', ...env });
  return { db, domain };
}
function referredPair(domain) {
  const a = domain.registerUser({ telegramId: '1', username: 'ana' }).user;
  const b = domain.registerUser({ telegramId: '2', username: 'bia', referralCode: a.referral_code }).user;
  return { a, b };
}

test('CPF e chave Pix são validados', () => {
  assert.equal(validateCpf('529.982.247-25'), true);
  assert.equal(validateCpf('111.111.111-11'), false);
  assert.equal(detectPixKey('Pessoa@Example.com').type, 'email');
  assert.equal(detectPixKey('chave-invalida'), null);
});

test('sem orçamento reservado, indicação não credita; ao financiar, libera', () => {
  const { domain } = setup();
  const { a, b } = referredPair(domain);
  assert.equal(domain.validateChannelMembership(b.id, true).status, 'pending_budget');
  assert.equal(domain.wallet(a.id).available_cents, 0);
  const r = domain.updateSettings({ campaign_budget_cents: '250' });
  assert.equal(r.released, 1);
  assert.equal(domain.wallet(a.id).available_cents, 250);
  assert.equal(domain.campaignAvailableCents(), 0);
});

test('orçamento limita recompensas e não usa depósitos', () => {
  const { domain } = setup({ CAMPAIGN_BUDGET_CENTS: '250' });
  const { a, b } = referredPair(domain);
  const c = domain.registerUser({ telegramId: '3', referralCode: a.referral_code }).user;
  domain.validateChannelMembership(b.id, true);
  assert.equal(domain.validateChannelMembership(c.id, true).status, 'pending_budget');
  const dep = domain.createDeposit(a.id, 10000);
  domain.attachDepositProvider(dep.id, 'pay-1');
  domain.confirmDepositByProviderPayment('pay-1', 10000);
  assert.equal(domain.wallet(a.id).deposit_cents, 10000);
  assert.equal(domain.wallet(a.id).available_cents, 250);
  assert.equal(domain.profile(a.id).referrals.pending, 1);
});

test('autoindicação/duplicidade não gera segunda recompensa', () => {
  const { domain } = setup({ CAMPAIGN_BUDGET_CENTS: '1000' });
  const { a, b } = referredPair(domain);
  domain.registerUser({ telegramId: '2', referralCode: a.referral_code });
  assert.equal(domain.db.prepare('SELECT COUNT(*) c FROM referrals').get().c, 1);
  domain.validateChannelMembership(b.id, true);
  assert.equal(domain.validateChannelMembership(b.id, true).status, 'already_validated');
  assert.equal(domain.wallet(a.id).total_rewards_cents, 250);
});

test('saque é sempre manual, sem taxa de liberação; recusar devolve, aprovar não paga sozinho', () => {
  const { domain } = setup({ CAMPAIGN_BUDGET_CENTS: '250' });
  const { a, b } = referredPair(domain);
  domain.validateChannelMembership(b.id, true);
  domain.verifyIdentity(a.id, '529.982.247-25', 'ana@example.com');
  const w = domain.requestWithdrawal(a.id, 250);
  assert.equal(w.status, 'pending_manual');
  assert.equal(domain.wallet(a.id).available_cents, 0);
  assert.equal(domain.decideWithdrawal(w.id, 'reject', 'revisar').status, 'rejected');
  assert.equal(domain.wallet(a.id).available_cents, 250);
  const w2 = domain.requestWithdrawal(a.id, 250);
  assert.equal(domain.decideWithdrawal(w2.id, 'approve').status, 'approved_pending_payout');
  assert.equal(domain.wallet(a.id).total_withdrawn_cents, 0);
  assert.equal(domain.decideWithdrawal(w2.id, 'mark_paid', 'pix-manual-123').status, 'paid');
  assert.equal(domain.wallet(a.id).total_withdrawn_cents, 250);
});

test('webhook Mercado Pago valida assinatura, consulta pagamento e é idempotente', async () => {
  const { domain } = setup();
  const user = domain.registerUser({ telegramId: '9' }).user;
  const dep = domain.createDeposit(user.id, 5000);
  domain.attachDepositProvider(dep.id, '12345');
  const secret = 'segredo-teste';
  const mp = new MercadoPagoService({ MP_ACCESS_TOKEN: 'test-token', MP_WEBHOOK_SECRET: secret },
    async () => ({ ok: true, json: async () => ({ id: 12345, status: 'approved', transaction_amount: 50 }) }));
  const ts = '1700000000', requestId = 'req-1';
  const manifest = `id:12345;request-id:${requestId};ts:${ts};`;
  const v1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const args = { domain, mp, headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId },
    body: { type: 'payment', action: 'payment.updated', data: { id: '12345' } } };
  assert.equal((await processMercadoPagoWebhook(args)).status, 'paid');
  assert.equal((await processMercadoPagoWebhook(args)).status, 'already_paid');
  assert.equal(domain.wallet(user.id).deposit_cents, 5000);
  const bad = await processMercadoPagoWebhook({ ...args, headers: { 'x-signature': 'ts=1,v1=bad', 'x-request-id': requestId } });
  assert.equal(bad.status, 'invalid_signature');
});

test('payouts desabilitados não simulam transferência', async () => {
  const mp = new MercadoPagoService({});
  await assert.rejects(() => mp.createPayout(), /não habilitados/);
});


test('regra inicial: R$ 0,50, primeiro saque após 5, taxa 25% e faixa Bronze de R$ 2,50', () => {
  const db = openDatabase(':memory:');
  const domain = new Domain(db, { RETENTION_HOURS: '0', CAMPAIGN_BUDGET_CENTS: '10000' });
  assert.equal(domain.settingInt('reward_cents'), 50);
  assert.equal(domain.settingInt('max_withdraw_cents'), 250);
  const a = domain.registerUser({ telegramId: '100' }).user;
  for (let i = 0; i < 5; i++) {
    const u = domain.registerUser({ telegramId: String(200 + i), referralCode: a.referral_code }).user;
    assert.equal(domain.validateChannelMembership(u.id, true).reward_cents, 50);
  }
  domain.verifyIdentity(a.id, '529.982.247-25', 'ana@example.com');
  assert.equal(domain.wallet(a.id).available_cents, 250);
  assert.throws(() => domain.requestWithdrawal(a.id, 300), /Teto de saque/);
  const w = domain.requestWithdrawal(a.id, 250);
  assert.equal(w.fee_cents, 63); assert.equal(w.net_amount_cents, 187);
  domain.decideWithdrawal(w.id, 'approve');
  domain.decideWithdrawal(w.id, 'mark_paid', 'pix-1');
  assert.equal(domain.withdrawalAllowance(a.id).remaining_cents, 0);
  assert.throws(() => domain.requestWithdrawal(a.id, 250), /Limite de saque do nível Bronze/);
  assert.throws(() => domain.requestWithdrawal(a.id, 2050), /Teto de saque/);
});
