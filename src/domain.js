'use strict';
const crypto = require('node:crypto');
const { tx } = require('./db');

const DEFAULTS = {
  reward_cents: '50', campaign_budget_cents: '0',
  min_withdraw_cents: '250', max_withdraw_cents: '250',
  initial_withdrawal_referrals: '5', retention_hours: '24',
  max_credit_entry_cents: '2500', cashback_percent: '0', cashback_budget_cents: '0',
  channel_id: '', support_username: ''
};
const LEVELS = [
  { name: 'Bronze', min: 1, reward_cents: 50 },
  { name: 'Prata', min: 11, reward_cents: 100 },
  { name: 'Ouro', min: 31, reward_cents: 150 },
  { name: 'Diamante', min: 61, reward_cents: 200 },
  { name: 'Elite', min: 101, reward_cents: 250 }
];
const brl = cents => (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const nowIso = () => new Date().toISOString();
const hash = v => crypto.createHash('sha256').update(String(v)).digest('hex');

function validateCpf(input) {
  const cpf = String(input || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  for (const pos of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < pos; i++) sum += Number(cpf[i]) * (pos + 1 - i);
    const digit = (sum * 10) % 11 % 10;
    if (digit !== Number(cpf[pos])) return false;
  }
  return true;
}
function detectPixKey(input) {
  const key = String(input || '').trim();
  if (!key || key.length > 140) return null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key)) return { key: key.toLowerCase(), type: 'email' };
  const digits = key.replace(/\D/g, '');
  if (validateCpf(key)) return { key: digits, type: 'cpf' };
  if (/^\+?55\d{10,11}$/.test(key.replace(/[\s()-]/g, ''))) return { key: '+' + digits, type: 'phone' };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) return { key: key.toLowerCase(), type: 'random' };
  return null;
}

class Domain {
  constructor(db, env = process.env) {
    this.db = db;
    for (const [k, v] of Object.entries(DEFAULTS)) this.setSettingIfAbsent(k, env[k.toUpperCase()] ?? v);
    if (env.TELEGRAM_CHANNEL_ID) this.setSettingIfAbsent('channel_id', env.TELEGRAM_CHANNEL_ID);
    if (env.SUPPORT_USERNAME) this.setSettingIfAbsent('support_username', env.SUPPORT_USERNAME);
  }
  setSettingIfAbsent(k, v) { this.db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(k, String(v)); }
  setting(k) { return this.db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? DEFAULTS[k] ?? ''; }
  settingInt(k) { return Number.parseInt(this.setting(k), 10) || 0; }
  settings() { return Object.fromEntries(this.db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, r.value])); }
  updateSettings(patch) {
    const allowed = ['reward_cents','campaign_budget_cents','min_withdraw_cents','max_withdraw_cents','initial_withdrawal_referrals','retention_hours','max_credit_entry_cents','cashback_percent','cashback_budget_cents','channel_id','group_id','group_link','support_username'];
    return tx(this.db, () => {
      for (const k of allowed) if (patch[k] !== undefined) {
        let v = String(patch[k]).trim();
        if (k.endsWith('_cents') || k === 'retention_hours' || k === 'initial_withdrawal_referrals' || k === 'cashback_percent') {
          if (!/^\d+$/.test(v)) throw new Error(`Valor inválido: ${k}`);
        }
        this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
      }
      this.audit('settings.update', 'settings', null, JSON.stringify(patch));
      const released = this.processPendingBudget();
      return { settings: this.settings(), released };
    });
  }
  audit(action, entityType, entityId, detail = '') {
    this.db.prepare('INSERT INTO admin_audit_logs(action,entity_type,entity_id,detail) VALUES(?,?,?,?)')
      .run(action, entityType, entityId == null ? null : String(entityId), String(detail).slice(0, 1000));
  }
  alert(userId, type, severity, detail) {
    this.db.prepare('INSERT INTO fraud_alerts(user_id,type,severity,detail) VALUES(?,?,?,?)').run(userId, type, severity, detail);
  }
  userByTelegram(id) { return this.db.prepare('SELECT * FROM users WHERE telegram_id=?').get(String(id)); }
  userById(id) { return this.db.prepare('SELECT * FROM users WHERE id=?').get(id); }
  wallet(userId) { return this.db.prepare('SELECT * FROM wallets WHERE user_id=?').get(userId); }

  registerUser({ telegramId, username = null, firstName = null, lastName = null, languageCode = null, photoUrl = null, referralCode = null, origin = null }) {
    return tx(this.db, () => {
      let user = this.userByTelegram(telegramId);
      if (user) {
        this.db.prepare("UPDATE users SET username=COALESCE(?,username),first_name=COALESCE(?,first_name),last_name=COALESCE(?,last_name),language_code=COALESCE(?,language_code),photo_url=COALESCE(?,photo_url),last_activity_at=datetime('now'),updated_at=datetime('now') WHERE id=?")
          .run(username, firstName, lastName, languageCode, photoUrl, user.id);
        return { user: this.userById(user.id), created: false, referral: null };
      }
      let referrer = null;
      if (referralCode) referrer = this.db.prepare('SELECT * FROM users WHERE referral_code=?').get(String(referralCode).trim());
      const code = 'U' + crypto.randomBytes(5).toString('hex').toUpperCase();
      const info = this.db.prepare('INSERT INTO users(telegram_id,username,first_name,last_name,language_code,photo_url,referral_code,referred_by,origin,last_activity_at) VALUES(?,?,?,?,?,?,?,?,?,datetime(\'now\'))')
        .run(String(telegramId), username, firstName, lastName, languageCode, photoUrl, code, referrer?.id ?? null, origin || (referralCode ? 'referral_link' : 'direct'));
      const id = Number(info.lastInsertRowid);
      this.db.prepare('INSERT INTO wallets(user_id) VALUES(?)').run(id);
      let referral = null;
      if (referrer) {
        if (referrer.id === id) this.alert(id, 'self_referral', 'high', 'Autoindicação bloqueada');
        else {
          const r = this.db.prepare('INSERT INTO referrals(referrer_id,referred_id) VALUES(?,?)').run(referrer.id, id);
          referral = this.db.prepare('SELECT * FROM referrals WHERE id=?').get(Number(r.lastInsertRowid));
          const recent = this.db.prepare("SELECT COUNT(*) c FROM referrals WHERE referrer_id=? AND created_at>=datetime('now','-1 hour')").get(referrer.id).c;
          if (recent >= 20) { this.alert(referrer.id, 'referral_velocity', 'high', `${recent} indicações em 1h`); this.bumpRisk(referrer.id, 30); }
        }
      }
      this.notify(id, 'welcome', 'Cadastro concluído. Qualquer informação ou dúvida, só falar com o suporte.');
      return { user: this.userById(id), created: true, referral };
    });
  }
  bumpRisk(userId, points) { this.db.prepare('UPDATE users SET risk_score=MIN(100,risk_score+?) WHERE id=?').run(points, userId); }

  campaignCommittedCents() {
    return this.db.prepare("SELECT COALESCE(SUM(reward_cents),0) s FROM referrals WHERE status='validated'").get().s;
  }
  campaignAvailableCents() { return Math.max(0, this.settingInt('campaign_budget_cents') - this.campaignCommittedCents()); }

  validateChannelMembership(referredUserId, isMember) {
    return tx(this.db, () => {
      const referral = this.db.prepare('SELECT * FROM referrals WHERE referred_id=?').get(referredUserId);
      if (!referral) return { status: 'no_referral' };
      if (referral.status === 'validated') return { status: 'already_validated', referral };
      if (referral.status === 'invalid') return { status: 'invalid', referral };
      if (!isMember) return { status: 'not_member', referral };
      const referrer = this.userById(referral.referrer_id);
      const referred = this.userById(referral.referred_id);
      if (!referrer || referrer.status !== 'active' || !referred || referred.status !== 'active') {
        this.db.prepare("UPDATE referrals SET status='invalid',invalid_reason='conta suspensa/bloqueada' WHERE id=?").run(referral.id);
        return { status: 'invalid', reason: 'conta suspensa/bloqueada' };
      }
      if (referrer.cpf_hash && referred.cpf_hash && referrer.cpf_hash === referred.cpf_hash) {
        this.db.prepare("UPDATE referrals SET status='invalid',invalid_reason='mesmo CPF' WHERE id=?").run(referral.id);
        this.alert(referrer.id, 'same_cpf_referral', 'high', `Referral ${referral.id}`);
        return { status: 'invalid', reason: 'mesmo CPF' };
      }
      this.db.prepare("UPDATE referrals SET channel_joined_at=COALESCE(channel_joined_at,datetime('now')) WHERE id=?").run(referral.id);
      return this.creditReferralIfBudget(referral.id);
    });
  }
  creditReferralIfBudget(referralId) {
    const referral = this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId);
    if (!referral || referral.status === 'validated') return { status: referral?.status || 'not_found', referral };
    const reward = this.levelRewardCents(referral.referrer_id);
    if (reward <= 0 || this.campaignAvailableCents() < reward) {
      this.db.prepare("UPDATE referrals SET status='pending_budget' WHERE id=?").run(referralId);
      return { status: 'pending_budget', referral: this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId) };
    }
    const retention = this.settingInt('retention_hours');
    const availableAt = new Date(Date.now() + retention * 3600e3).toISOString();
    const bucket = retention > 0 ? 'pending' : 'available';
    this.db.prepare("UPDATE referrals SET status='validated',reward_cents=?,validated_at=datetime('now') WHERE id=?").run(reward, referralId);
    this.db.prepare(`UPDATE wallets SET ${bucket}_cents=${bucket}_cents+?, total_rewards_cents=total_rewards_cents+? WHERE user_id=?`)
      .run(reward, reward, referral.referrer_id);
    this.ledger(referral.referrer_id, 'referral_reward', bucket, reward, 'referral', referralId,
      `reward:referral:${referralId}`, 'Recompensa por indicação validada', availableAt);
    this.notify(referral.referrer_id, 'referral_reward', `Indicação validada: recompensa de ${brl(reward)} creditada (${bucket === 'pending' ? 'pendente de retenção' : 'disponível'}).`);
    this.checkLevelEligibility(referral.referrer_id);
    return { status: 'validated', reward_cents: reward, bucket, referral: this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId) };
  }
  processPendingBudget() {
    const rows = this.db.prepare("SELECT id FROM referrals WHERE status='pending_budget' ORDER BY id").all();
    let released = 0;
    for (const r of rows) if (this.creditReferralIfBudget(r.id).status === 'validated') released++;
    return released;
  }
  releaseMaturedRewards() {
    return tx(this.db, () => {
      const rows = this.db.prepare(`SELECT * FROM wallet_transactions WHERE type='referral_reward' AND bucket='pending'
        AND status='completed' AND available_at<=?`).all(nowIso());
      for (const t of rows) {
        const relKey = `release:${t.id}`;
        if (this.db.prepare('SELECT id FROM wallet_transactions WHERE idempotency_key=?').get(relKey)) continue;
        this.db.prepare('UPDATE wallets SET pending_cents=pending_cents-?,available_cents=available_cents+? WHERE user_id=?')
          .run(t.amount_cents, t.amount_cents, t.user_id);
        this.ledger(t.user_id, 'reward_release', 'available', t.amount_cents, 'wallet_transaction', t.id, relKey, 'Recompensa liberada após retenção');
        this.db.prepare("UPDATE wallet_transactions SET bucket='released' WHERE id=?").run(t.id);
      }
      return rows.length;
    });
  }
  ledger(userId, type, bucket, amount, refType, refId, idempotencyKey, description, availableAt = null) {
    return this.db.prepare(`INSERT INTO wallet_transactions(user_id,type,bucket,amount_cents,reference_type,reference_id,idempotency_key,description,available_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(userId, type, bucket, amount, refType, refId == null ? null : String(refId), idempotencyKey, description, availableAt);
  }

  verifyIdentity(userId, cpf, pixKey) {
    if (!validateCpf(cpf)) throw new Error('CPF inválido');
    const pix = detectPixKey(pixKey);
    if (!pix) throw new Error('Chave Pix inválida');
    const digits = String(cpf).replace(/\D/g, '');
    return tx(this.db, () => {
      const dupCpf = this.db.prepare('SELECT id FROM users WHERE cpf_hash=? AND id<>?').get(hash(digits), userId);
      const dupPix = this.db.prepare('SELECT id FROM users WHERE pix_key=? AND id<>?').get(pix.key, userId);
      if (dupCpf) { this.alert(userId, 'duplicate_cpf', 'high', 'CPF já usado em outra conta'); this.bumpRisk(userId, 40); }
      if (dupPix) { this.alert(userId, 'duplicate_pix', 'high', 'Chave Pix já usada em outra conta'); this.bumpRisk(userId, 40); }
      this.db.prepare("UPDATE users SET cpf_hash=?,cpf_last4=?,pix_key=?,pix_key_type=?,verified_at=datetime('now') WHERE id=?")
        .run(hash(digits), digits.slice(-4), pix.key, pix.type, userId);
      return { verified: true, cpf_last4: digits.slice(-4), pix_key_type: pix.type, warnings: [dupCpf && 'duplicate_cpf', dupPix && 'duplicate_pix'].filter(Boolean) };
    });
  }

  requestWithdrawal(userId, amountCents) {
    this.releaseMaturedRewards();
    const amount = Number(amountCents);
    if (!Number.isInteger(amount) || amount <= 0) throw new Error('Valor inválido');
    if (amount < this.settingInt('min_withdraw_cents')) throw new Error(`Saque mínimo de ${brl(this.settingInt('min_withdraw_cents'))}`);
    return tx(this.db, () => {
      const user = this.userById(userId), wallet = this.wallet(userId);
      if (!user || user.status !== 'active') throw new Error('Conta não está ativa');
      if (!user.verified_at || !user.pix_key) throw new Error('Verifique CPF e chave Pix antes de sacar');
      const priorWithdrawals = this.db.prepare("SELECT COUNT(*) c FROM withdrawals WHERE user_id=? AND status<>'rejected'").get(userId).c;
      const validReferrals = this.db.prepare("SELECT COUNT(*) c FROM referrals WHERE referrer_id=? AND status='validated'").get(userId).c;
      const initialReferrals = this.settingInt('initial_withdrawal_referrals');
      const maxWithdraw = this.settingInt('max_withdraw_cents');
      if (maxWithdraw > 0 && amount > maxWithdraw) throw new Error(`Teto de saque de ${brl(maxWithdraw)} por solicitação`);
      if (priorWithdrawals === 0) {
        if (validReferrals < initialReferrals) throw new Error(`Primeiro saque liberado após ${initialReferrals} indicações válidas`);
        const initialCap = initialReferrals * this.settingInt('reward_cents');
        if (amount > initialCap) throw new Error(`Primeiro saque limitado a ${initialReferrals} indicações (${brl(initialCap)})`);
      }
      if (wallet.available_cents < amount) throw new Error('Saldo disponível insuficiente');
      const pending = this.db.prepare("SELECT id FROM withdrawals WHERE user_id=? AND status IN ('pending_manual','approved_pending_payout')").get(userId);
      if (pending) throw new Error('Já existe um saque pendente');
      this.db.prepare('UPDATE wallets SET available_cents=available_cents-?,blocked_cents=blocked_cents+? WHERE user_id=?').run(amount, amount, userId);
      const info = this.db.prepare(`INSERT INTO withdrawals(user_id,amount_cents,cpf_last4,pix_key,pix_key_type,risk_score)
        VALUES(?,?,?,?,?,?)`).run(userId, amount, user.cpf_last4, user.pix_key, user.pix_key_type, user.risk_score);
      const id = Number(info.lastInsertRowid);
      this.ledger(userId, 'withdrawal_hold', 'blocked', -amount, 'withdrawal', id, `withdrawal-hold:${id}`, 'Saque solicitado — aguardando aprovação manual');
      this.notify(userId, 'withdrawal_requested', `Saque #${id} de ${brl(amount)} aguardando análise manual.`);
      return this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
    });
  }
  decideWithdrawal(id, decision, note = '') {
    return tx(this.db, () => {
      const w = this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
      if (!w) throw new Error('Saque não encontrado');
      if (decision === 'reject') {
        if (!note) throw new Error('Rejeitar saque exige justificativa');
        if (!['pending_manual','in_analysis'].includes(w.status)) throw new Error('Saque não está pendente');
        this.db.prepare('UPDATE wallets SET blocked_cents=blocked_cents-?,available_cents=available_cents+? WHERE user_id=?').run(w.amount_cents, w.amount_cents, w.user_id);
        this.db.prepare("UPDATE withdrawals SET status='rejected',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.ledger(w.user_id, 'withdrawal_rejected_refund', 'available', w.amount_cents, 'withdrawal', id, `withdrawal-refund:${id}`, 'Saque recusado — saldo devolvido');
      } else if (decision === 'approve') {
        if (!['pending_manual','in_analysis'].includes(w.status)) throw new Error('Saque não está pendente');
        this.db.prepare("UPDATE withdrawals SET status='approved_pending_payout',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.db.prepare("INSERT INTO payout_transactions(withdrawal_id,status,detail) VALUES(?,'awaiting_manual_or_payouts','Aprovado manualmente; pagamento ainda não confirmado')").run(id);
      } else if (decision === 'mark_paid') {
        if (!['approved_pending_payout','payment_processing','payment_failed'].includes(w.status)) throw new Error('Aprove o saque antes de marcar como pago');
        this.db.prepare('UPDATE wallets SET blocked_cents=blocked_cents-?,total_withdrawn_cents=total_withdrawn_cents+? WHERE user_id=?').run(w.amount_cents, w.amount_cents, w.user_id);
        this.db.prepare("UPDATE withdrawals SET status='paid',admin_note=?,payout_reference=?,paid_at=datetime('now') WHERE id=?").run(note, note || null, id);
        this.ledger(w.user_id, 'withdrawal_paid', 'blocked', -w.amount_cents, 'withdrawal', id, `withdrawal-paid:${id}`, 'Saque pago após aprovação manual');
      } else throw new Error('Decisão inválida');
      this.audit(`withdrawal.${decision}`, 'withdrawal', id, note);
      return this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
    });
  }

  createDeposit(userId, amountCents) {
    const amount = Number(amountCents);
    if (!Number.isInteger(amount) || amount < 100) throw new Error('Depósito mínimo de R$ 1,00');
    const info = this.db.prepare('INSERT INTO deposits(user_id,amount_cents) VALUES(?,?)').run(userId, amount);
    return this.db.prepare('SELECT * FROM deposits WHERE id=?').get(Number(info.lastInsertRowid));
  }
  attachDepositProvider(id, providerPaymentId, qrCode, qrBase64, ticketUrl) {
    this.db.prepare("UPDATE deposits SET status='pending',provider_payment_id=?,qr_code=?,qr_code_base64=?,ticket_url=? WHERE id=?")
      .run(String(providerPaymentId), qrCode || null, qrBase64 || null, ticketUrl || null, id);
    return this.db.prepare('SELECT * FROM deposits WHERE id=?').get(id);
  }
  confirmDepositByProviderPayment(providerPaymentId, paidAmountCents) {
    return tx(this.db, () => {
      const d = this.db.prepare('SELECT * FROM deposits WHERE provider_payment_id=?').get(String(providerPaymentId));
      if (!d) return { status: 'deposit_not_found' };
      if (d.status === 'paid') return { status: 'already_paid', deposit: d };
      if (Number(paidAmountCents) !== d.amount_cents) {
        this.alert(d.user_id, 'deposit_amount_mismatch', 'high', `Deposit ${d.id}`);
        return { status: 'amount_mismatch', deposit: d };
      }
      this.db.prepare("UPDATE deposits SET status='paid',paid_at=datetime('now') WHERE id=?").run(d.id);
      this.db.prepare('UPDATE wallets SET deposit_cents=deposit_cents+?,total_deposits_cents=total_deposits_cents+? WHERE user_id=?')
        .run(d.amount_cents, d.amount_cents, d.user_id);
      this.ledger(d.user_id, 'deposit', 'deposit', d.amount_cents, 'deposit', d.id, `deposit:${d.id}`, 'Depósito Pix confirmado (saldo separado, não financia recompensas)');
      return { status: 'paid', deposit: this.db.prepare('SELECT * FROM deposits WHERE id=?').get(d.id) };
    });
  }

  profile(userId) {
    this.releaseMaturedRewards();
    const user = this.userById(userId), wallet = this.wallet(userId);
    const refs = this.db.prepare(`SELECT COUNT(*) total,
      SUM(CASE WHEN status='validated' THEN 1 ELSE 0 END) valid,
      SUM(CASE WHEN status IN ('pending_channel','pending_budget') THEN 1 ELSE 0 END) pending
      FROM referrals WHERE referrer_id=?`).get(userId);
    return { user: { ...user, cpf_hash: undefined }, wallet, referrals: refs, level: this.levelInfo(userId),
      campaign_available_cents: this.campaignAvailableCents(), settings: this.settings() };
  }
  history(userId, limit = 30) {
    return this.db.prepare('SELECT * FROM wallet_transactions WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, limit);
  }
  ranking(period = 'all', limit = 10) {
    const where = { day: "AND r.validated_at>=datetime('now','-1 day')", week: "AND r.validated_at>=datetime('now','-7 days')",
      month: "AND r.validated_at>=datetime('now','-30 days')", all: '' }[period] || '';
    return this.db.prepare(`SELECT u.id,u.username,u.first_name,u.level,COUNT(r.id) valid_referrals,
      COALESCE(SUM(r.reward_cents),0) rewards_cents FROM users u
      LEFT JOIN referrals r ON r.referrer_id=u.id AND r.status='validated' ${where}
      GROUP BY u.id ORDER BY valid_referrals DESC,rewards_cents DESC LIMIT ?`).all(limit);
  }
  dashboard() {
    const one = sql => this.db.prepare(sql).get();
    return {
      users: one('SELECT COUNT(*) c FROM users').c,
      active_users: one("SELECT COUNT(*) c FROM users WHERE status='active'").c,
      referrals: one('SELECT COUNT(*) c FROM referrals').c,
      valid_referrals: one("SELECT COUNT(*) c FROM referrals WHERE status='validated'").c,
      pending_budget: one("SELECT COUNT(*) c FROM referrals WHERE status='pending_budget'").c,
      rewards_cents: one('SELECT COALESCE(SUM(total_rewards_cents),0) s FROM wallets').s,
      deposits_cents: one("SELECT COALESCE(SUM(amount_cents),0) s FROM deposits WHERE status='paid'").s,
      withdrawals_pending: one("SELECT COUNT(*) c FROM withdrawals WHERE status='pending_manual'").c,
      withdrawals_approved: one("SELECT COUNT(*) c FROM withdrawals WHERE status='approved_pending_payout'").c,
      withdrawals_paid_cents: one("SELECT COALESCE(SUM(amount_cents),0) s FROM withdrawals WHERE status='paid'").s,
      fraud_open: one("SELECT COUNT(*) c FROM fraud_alerts WHERE status='open'").c,
      campaign_budget_cents: this.settingInt('campaign_budget_cents'),
      campaign_committed_cents: this.campaignCommittedCents(),
      campaign_available_cents: this.campaignAvailableCents(),
      level_requests_pending: one("SELECT COUNT(*) c FROM level_requests WHERE status IN ('pending','review')").c,
      orders: one('SELECT COUNT(*) c FROM orders').c,
      orders_paid_cents: one("SELECT COALESCE(SUM(total_cents),0) s FROM orders WHERE status IN ('paid','preparing','shipped','completed')").s,
      products_active: one('SELECT COUNT(*) c FROM products WHERE active=1').c,
      missions_active: one('SELECT COUNT(*) c FROM missions WHERE active=1').c,
      campaigns_active: one('SELECT COUNT(*) c FROM campaigns WHERE active=1').c,
      settings: this.settings()
    };
  }
  adminUsers(q = '') {
    const like = `%${q}%`;
    return this.db.prepare(`SELECT u.id,u.telegram_id,u.username,u.first_name,u.referral_code,u.status,u.cpf_last4,u.pix_key,u.risk_score,u.verified_at,u.created_at,
      w.available_cents,w.pending_cents,w.blocked_cents,w.deposit_cents,w.total_rewards_cents,w.total_withdrawn_cents
      FROM users u JOIN wallets w ON w.user_id=u.id
      WHERE u.username LIKE ? OR u.first_name LIKE ? OR u.telegram_id LIKE ? OR u.cpf_last4 LIKE ?
      ORDER BY u.id DESC LIMIT 200`).all(like, like, like, like);
  }
  adminWithdrawals() {
    return this.db.prepare(`SELECT w.*,u.username,u.first_name,u.telegram_id,u.risk_score AS user_risk,
      (SELECT COUNT(*) FROM referrals r WHERE r.referrer_id=u.id AND r.status='validated') valid_referrals
      FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 200`).all();
  }
  adminReferrals() {
    return this.db.prepare(`SELECT r.*,a.username referrer_username,b.username referred_username
      FROM referrals r JOIN users a ON a.id=r.referrer_id JOIN users b ON b.id=r.referred_id
      ORDER BY r.id DESC LIMIT 200`).all();
  }
  setUserStatus(userId, status, note = '') {
    if (!['active','suspended','blocked'].includes(status)) throw new Error('Status inválido');
    this.db.prepare('UPDATE users SET status=? WHERE id=?').run(status, userId);
    this.audit('user.status', 'user', userId, `${status} ${note}`);
    return this.userById(userId);
  }
  // ---------- Níveis (aprovação manual obrigatória) ----------
  levelRewardCents(userId) {
    const user = this.userById(userId);
    const lvl = LEVELS.find(l => l.name === (user?.level || 'Bronze')) || LEVELS[0];
    return lvl.name === 'Bronze' ? (this.settingInt('reward_cents') || lvl.reward_cents) : lvl.reward_cents;
  }
  validReferralCount(userId) {
    return this.db.prepare("SELECT COUNT(*) c FROM referrals WHERE referrer_id=? AND status='validated'").get(userId).c;
  }
  levelInfo(userId) {
    const user = this.userById(userId);
    const current = LEVELS.find(l => l.name === (user?.level || 'Bronze')) || LEVELS[0];
    const idx = LEVELS.indexOf(current);
    const next = LEVELS[idx + 1] || null;
    const valid = this.validReferralCount(userId);
    const pending = this.db.prepare("SELECT * FROM level_requests WHERE user_id=? AND status IN ('pending','review') ORDER BY id DESC").get(userId) || null;
    return { current: current.name, reward_cents: this.levelRewardCents(userId), valid_referrals: valid,
      next: next ? { name: next.name, min: next.min, reward_cents: next.reward_cents, remaining: Math.max(0, next.min - valid) } : null,
      pending_request: pending, levels: LEVELS };
  }
  checkLevelEligibility(userId) {
    const info = this.levelInfo(userId);
    if (!info.next || info.valid_referrals < info.next.min || info.pending_request) return null;
    const r = this.db.prepare('INSERT INTO level_requests(user_id,from_level,to_level,valid_referrals) VALUES(?,?,?,?)')
      .run(userId, info.current, info.next.name, info.valid_referrals);
    const req = this.db.prepare('SELECT * FROM level_requests WHERE id=?').get(Number(r.lastInsertRowid));
    this.notify(userId, 'level_requested', `Você atingiu os requisitos para o nível ${info.next.name}. A evolução aguarda aprovação manual do administrador.`);
    this.audit('level.requested', 'level_request', req.id, `${info.current} -> ${info.next.name}`);
    return req;
  }
  adminLevelRequests() {
    return this.db.prepare(`SELECT lr.*,u.username,u.first_name,u.telegram_id,u.level,u.risk_score,
      (SELECT COUNT(*) FROM fraud_alerts f WHERE f.user_id=u.id AND f.status='open') open_alerts
      FROM level_requests lr JOIN users u ON u.id=lr.user_id ORDER BY lr.id DESC LIMIT 200`).all();
  }
  decideLevelRequest(id, decision, note = '') {
    return tx(this.db, () => {
      const req = this.db.prepare('SELECT * FROM level_requests WHERE id=?').get(id);
      if (!req) throw new Error('Solicitação de nível não encontrada');
      if (!['pending','review'].includes(req.status)) throw new Error('Solicitação já decidida');
      if (decision === 'approve') {
        this.db.prepare("UPDATE level_requests SET status='approved',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.db.prepare('UPDATE users SET level=? WHERE id=?').run(req.to_level, req.user_id);
        this.notify(req.user_id, 'level_approved', `Parabéns! Seu nível ${req.to_level} foi aprovado manualmente.`);
      } else if (decision === 'reject') {
        if (!note) throw new Error('Rejeitar evolução exige justificativa');
        this.db.prepare("UPDATE level_requests SET status='rejected',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.notify(req.user_id, 'level_rejected', `Sua evolução para ${req.to_level} não foi aprovada: ${note}`);
      } else if (decision === 'review') {
        this.db.prepare("UPDATE level_requests SET status='review',admin_note=? WHERE id=?").run(note, id);
      } else throw new Error('Decisão inválida');
      this.audit(`level.${decision}`, 'level_request', id, note);
      return this.db.prepare('SELECT * FROM level_requests WHERE id=?').get(id);
    });
  }

  // ---------- Créditos promocionais / teto R$25 ----------
  assertCreditCap(amountCents) {
    const cap = this.settingInt('max_credit_entry_cents') || 2500;
    if (amountCents > cap) throw new Error(`Lançamento bloqueado: teto de ${brl(cap)} por crédito promocional/recompensa`);
  }
  creditPromo(userId, amountCents, type = 'promo', description = 'Crédito promocional', idempotencyKey = null) {
    const amount = Number(amountCents);
    if (!Number.isInteger(amount) || amount <= 0) throw new Error('Valor inválido');
    this.assertCreditCap(amount);
    return tx(this.db, () => {
      const key = idempotencyKey || `promo:${userId}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
      if (this.db.prepare('SELECT id FROM wallet_transactions WHERE idempotency_key=?').get(key)) return { status: 'duplicate' };
      const bucket = type === 'cashback' ? 'cashback' : type === 'store_credit' ? 'store_credit' : 'promo';
      this.db.prepare(`UPDATE wallets SET ${bucket}_cents=${bucket}_cents+?, total_promo_cents=total_promo_cents+? WHERE user_id=?`).run(amount, amount, userId);
      this.ledger(userId, type, bucket, amount, 'promo', null, key, description);
      this.notify(userId, type, `${description}: ${brl(amount)} em saldo promocional (não sacável).`);
      return { status: 'credited', amount_cents: amount, bucket };
    });
  }

  // ---------- Notificações ----------
  notify(userId, type, text) {
    try {
      const info = this.db.prepare('INSERT INTO notifications(user_id,type,text) VALUES(?,?,?)').run(userId, type, text);
      const row = this.db.prepare('SELECT * FROM notifications WHERE id=?').get(Number(info.lastInsertRowid));
      if (this.notifier && userId) {
        const user = this.userById(userId);
        if (user) Promise.resolve(this.notifier(user.telegram_id, text))
          .then(() => this.db.prepare("UPDATE notifications SET status='sent',sent_at=datetime('now') WHERE id=?").run(row.id))
          .catch(e => this.db.prepare("UPDATE notifications SET status='failed',detail=? WHERE id=?").run(String(e.message || e).slice(0, 500), row.id));
      }
      return row;
    } catch { return null; }
  }
  adminNotifications() { return this.db.prepare('SELECT n.*,u.username FROM notifications n LEFT JOIN users u ON u.id=n.user_id ORDER BY n.id DESC LIMIT 200').all(); }
  adminFraud() { return this.db.prepare('SELECT f.*,u.username,u.telegram_id FROM fraud_alerts f LEFT JOIN users u ON u.id=f.user_id ORDER BY f.id DESC LIMIT 200').all(); }
  adminAudit() { return this.db.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 200').all(); }

  // ---------- Perfil completo ----------
  adminUserProfile(userId) {
    const user = this.userById(userId);
    if (!user) return null;
    const q = (sql, ...a) => this.db.prepare(sql).all(...a);
    return {
      user: { ...user, cpf_hash: undefined }, wallet: this.wallet(userId), level: this.levelInfo(userId),
      referrals: q(`SELECT r.*,b.username referred_username FROM referrals r JOIN users b ON b.id=r.referred_id WHERE r.referrer_id=? ORDER BY r.id DESC LIMIT 100`, userId),
      referred_by_user: user.referred_by ? this.userById(user.referred_by) : null,
      transactions: this.history(userId, 100),
      deposits: q('SELECT * FROM deposits WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      withdrawals: q('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      orders: q('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      missions: q(`SELECT mc.*,m.title FROM mission_completions mc JOIN missions m ON m.id=mc.mission_id WHERE mc.user_id=? ORDER BY mc.id DESC`, userId),
      fraud_alerts: q('SELECT * FROM fraud_alerts WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      notifications: q('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      level_requests: q('SELECT * FROM level_requests WHERE user_id=? ORDER BY id DESC', userId)
    };
  }

  // ---------- Loja ----------
  upsertCategory({ id = null, name, active = 1 }) {
    if (!name) throw new Error('Nome da categoria obrigatório');
    if (id) { this.db.prepare('UPDATE categories SET name=?,active=? WHERE id=?').run(name, active ? 1 : 0, id); }
    else { const r = this.db.prepare('INSERT INTO categories(name,active) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET active=excluded.active').run(name, active ? 1 : 0); id = Number(r.lastInsertRowid) || this.db.prepare('SELECT id FROM categories WHERE name=?').get(name).id; }
    this.audit('category.upsert', 'category', id, name);
    return this.db.prepare('SELECT * FROM categories WHERE id=?').get(id);
  }
  listCategories() { return this.db.prepare('SELECT * FROM categories ORDER BY name').all(); }
  upsertProduct(p) {
    const price = Number(p.price_cents);
    if (!p.name || !Number.isInteger(price) || price < 0) throw new Error('Produto inválido');
    const vals = [p.category_id || null, p.name, p.description || null, p.image_url || null, price,
      Math.max(0, Number(p.stock) || 0), p.kind === 'digital' ? 'digital' : 'physical',
      p.digital_content || null, p.featured ? 1 : 0, p.active === 0 || p.active === false ? 0 : 1];
    let id = p.id;
    if (id) this.db.prepare(`UPDATE products SET category_id=?,name=?,description=?,image_url=?,price_cents=?,stock=?,kind=?,digital_content=?,featured=?,active=? WHERE id=?`).run(...vals, id);
    else id = Number(this.db.prepare(`INSERT INTO products(category_id,name,description,image_url,price_cents,stock,kind,digital_content,featured,active) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(...vals).lastInsertRowid);
    this.audit('product.upsert', 'product', id, p.name);
    return this.db.prepare('SELECT * FROM products WHERE id=?').get(id);
  }
  listProducts({ activeOnly = true, categoryId = null, search = '' } = {}) {
    let sql = `SELECT p.*,c.name category_name,
      (SELECT COALESCE(SUM(oi.quantity),0) FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE oi.product_id=p.id AND o.status IN ('paid','preparing','shipped','completed')) sold
      FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE 1=1`;
    const args = [];
    if (activeOnly) sql += ' AND p.active=1';
    if (categoryId) { sql += ' AND p.category_id=?'; args.push(categoryId); }
    if (search) { sql += ' AND p.name LIKE ?'; args.push(`%${search}%`); }
    return this.db.prepare(sql + ' ORDER BY p.featured DESC,sold DESC,p.id DESC LIMIT 200').all(...args);
  }
  cart(userId) {
    const items = this.db.prepare(`SELECT ci.quantity,p.* FROM cart_items ci JOIN products p ON p.id=ci.product_id WHERE ci.user_id=?`).all(userId);
    const subtotal = items.reduce((s, i) => s + i.price_cents * i.quantity, 0);
    return { items, subtotal_cents: subtotal };
  }
  addToCart(userId, productId, quantity = 1) {
    const product = this.db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(productId);
    if (!product) throw new Error('Produto não encontrado');
    const qty = Math.max(1, Number(quantity) || 1);
    const current = this.db.prepare('SELECT quantity FROM cart_items WHERE user_id=? AND product_id=?').get(userId, productId)?.quantity || 0;
    if (product.kind === 'physical' && current + qty > product.stock) throw new Error('Estoque insuficiente');
    this.db.prepare(`INSERT INTO cart_items(user_id,product_id,quantity) VALUES(?,?,?)
      ON CONFLICT(user_id,product_id) DO UPDATE SET quantity=quantity+excluded.quantity`).run(userId, productId, qty);
    return this.cart(userId);
  }
  removeFromCart(userId, productId) {
    this.db.prepare('DELETE FROM cart_items WHERE user_id=? AND product_id=?').run(userId, productId);
    return this.cart(userId);
  }
  upsertCoupon(c) {
    if (!c.code) throw new Error('Código do cupom obrigatório');
    const vals = [String(c.code).toUpperCase(), Number(c.discount_percent) || 0, Number(c.discount_cents) || 0,
      Number(c.min_order_cents) || 0, c.max_uses || null, c.starts_at || null, c.ends_at || null,
      c.active === 0 || c.active === false ? 0 : 1];
    let id = c.id;
    if (id) this.db.prepare('UPDATE coupons SET code=?,discount_percent=?,discount_cents=?,min_order_cents=?,max_uses=?,starts_at=?,ends_at=?,active=? WHERE id=?').run(...vals, id);
    else id = Number(this.db.prepare('INSERT INTO coupons(code,discount_percent,discount_cents,min_order_cents,max_uses,starts_at,ends_at,active) VALUES(?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    this.audit('coupon.upsert', 'coupon', id, vals[0]);
    return this.db.prepare('SELECT * FROM coupons WHERE id=?').get(id);
  }
  listCoupons() { return this.db.prepare('SELECT * FROM coupons ORDER BY id DESC').all(); }
  validateCoupon(code, subtotalCents) {
    if (!code) return { discount_cents: 0, coupon: null };
    const coupon = this.db.prepare('SELECT * FROM coupons WHERE code=? AND active=1').get(String(code).toUpperCase());
    if (!coupon) throw new Error('Cupom inválido');
    const now = new Date().toISOString();
    if (coupon.starts_at && now < coupon.starts_at) throw new Error('Cupom ainda não vigente');
    if (coupon.ends_at && now > coupon.ends_at) throw new Error('Cupom expirado');
    if (coupon.max_uses && coupon.used_count >= coupon.max_uses) throw new Error('Cupom esgotado');
    if (subtotalCents < coupon.min_order_cents) throw new Error('Pedido abaixo do mínimo do cupom');
    let discount = Math.floor(subtotalCents * (coupon.discount_percent || 0) / 100) + (coupon.discount_cents || 0);
    discount = Math.min(discount, subtotalCents);
    return { discount_cents: discount, coupon };
  }
  checkout(userId, { couponCode = null, shippingCents = 0, address = null } = {}) {
    return tx(this.db, () => {
      const { items, subtotal_cents } = this.cart(userId);
      if (!items.length) throw new Error('Carrinho vazio');
      for (const i of items) if (i.kind === 'physical' && i.quantity > i.stock) throw new Error(`Estoque insuficiente: ${i.name}`);
      const { discount_cents, coupon } = this.validateCoupon(couponCode, subtotal_cents);
      const shipping = Math.max(0, Number(shippingCents) || 0);
      const total = Math.max(0, subtotal_cents - discount_cents + shipping);
      const info = this.db.prepare(`INSERT INTO orders(user_id,subtotal_cents,discount_cents,shipping_cents,total_cents,coupon_code,address)
        VALUES(?,?,?,?,?,?,?)`).run(userId, subtotal_cents, discount_cents, shipping, total, coupon?.code || null, address);
      const orderId = Number(info.lastInsertRowid);
      for (const i of items) {
        this.db.prepare('INSERT INTO order_items(order_id,product_id,name,price_cents,quantity) VALUES(?,?,?,?,?)')
          .run(orderId, i.id, i.name, i.price_cents, i.quantity);
        if (i.kind === 'physical') this.db.prepare('UPDATE products SET stock=stock-? WHERE id=?').run(i.quantity, i.id);
      }
      if (coupon) {
        this.db.prepare('UPDATE coupons SET used_count=used_count+1 WHERE id=?').run(coupon.id);
        this.db.prepare('INSERT INTO coupon_redemptions(coupon_id,user_id,order_id) VALUES(?,?,?)').run(coupon.id, userId, orderId);
      }
      this.db.prepare('DELETE FROM cart_items WHERE user_id=?').run(userId);
      this.notify(userId, 'order_created', `Pedido #${orderId} criado: ${brl(total)} aguardando pagamento Pix.`);
      return this.getOrder(orderId);
    });
  }
  getOrder(id) {
    const order = this.db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    if (!order) return null;
    order.items = this.db.prepare('SELECT * FROM order_items WHERE order_id=?').all(id);
    return order;
  }
  userOrders(userId) { return this.db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 50').all(userId); }
  adminOrders() { return this.db.prepare(`SELECT o.*,u.username,u.first_name,u.telegram_id FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.id DESC LIMIT 200`).all(); }
  attachOrderProvider(id, providerPaymentId, qrCode, qrBase64, ticketUrl) {
    this.db.prepare('UPDATE orders SET provider_payment_id=?,qr_code=?,qr_code_base64=?,ticket_url=? WHERE id=?')
      .run(String(providerPaymentId), qrCode || null, qrBase64 || null, ticketUrl || null, id);
    return this.getOrder(id);
  }
  confirmOrderByProviderPayment(providerPaymentId, paidAmountCents) {
    return tx(this.db, () => {
      const o = this.db.prepare('SELECT * FROM orders WHERE provider_payment_id=?').get(String(providerPaymentId));
      if (!o) return { status: 'order_not_found' };
      if (o.status !== 'awaiting_payment') return { status: 'already_processed', order: this.getOrder(o.id) };
      if (Number(paidAmountCents) !== o.total_cents) { this.alert(o.user_id, 'order_amount_mismatch', 'high', `Order ${o.id}`); return { status: 'amount_mismatch', order: this.getOrder(o.id) }; }
      this.db.prepare("UPDATE orders SET status='paid',paid_at=datetime('now') WHERE id=?").run(o.id);
      this.ledger(o.user_id, 'order_payment', 'store', -o.total_cents, 'order', o.id, `order-pay:${o.id}`, `Pagamento do pedido #${o.id}`);
      // Cashback promocional separado (não sacável), com orçamento e teto de lançamento.
      const pct = this.settingInt('cashback_percent');
      let cashback = pct > 0 ? Math.floor(o.total_cents * pct / 100) : 0;
      const cap = this.settingInt('max_credit_entry_cents') || 2500;
      cashback = Math.min(cashback, cap);
      const budget = this.settingInt('cashback_budget_cents');
      const used = this.db.prepare('SELECT COALESCE(SUM(amount_cents),0) s FROM cashback_transactions').get().s;
      if (cashback > 0 && budget > 0 && used + cashback <= budget) {
        this.db.prepare('UPDATE orders SET cashback_cents=? WHERE id=?').run(cashback, o.id);
        this.db.prepare('INSERT INTO cashback_transactions(user_id,order_id,amount_cents) VALUES(?,?,?)').run(o.user_id, o.id, cashback);
        this.db.prepare('UPDATE wallets SET cashback_cents=cashback_cents+?,total_promo_cents=total_promo_cents+? WHERE user_id=?').run(cashback, cashback, o.user_id);
        this.ledger(o.user_id, 'cashback', 'cashback', cashback, 'order', o.id, `cashback:${o.id}`, `Cashback promocional do pedido #${o.id} (não sacável)`);
      }
      const digital = this.db.prepare(`SELECT p.digital_content,p.name FROM order_items oi JOIN products p ON p.id=oi.product_id WHERE oi.order_id=? AND p.kind='digital'`).all(o.id);
      this.notify(o.user_id, 'order_paid', `Pedido #${o.id} pago!${digital.length ? ' Produto digital liberado no bot/painel.' : ' Estamos preparando seu pedido.'}`);
      return { status: 'paid', order: this.getOrder(o.id), digital };
    });
  }
  setOrderStatus(id, status, trackingCode = null) {
    const allowed = ['paid','preparing','shipped','completed','cancelled','refunded'];
    if (!allowed.includes(status)) throw new Error('Status de pedido inválido');
    return tx(this.db, () => {
      const o = this.db.prepare('SELECT * FROM orders WHERE id=?').get(id);
      if (!o) throw new Error('Pedido não encontrado');
      if (status === 'cancelled' && !['awaiting_payment','paid','preparing'].includes(o.status)) throw new Error('Pedido não pode ser cancelado neste status');
      if (status === 'cancelled') {
        for (const i of this.db.prepare('SELECT * FROM order_items WHERE order_id=?').all(id)) {
          const p = this.db.prepare('SELECT kind FROM products WHERE id=?').get(i.product_id);
          if (p?.kind === 'physical') this.db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(i.quantity, i.product_id);
        }
      }
      this.db.prepare('UPDATE orders SET status=?,tracking_code=COALESCE(?,tracking_code) WHERE id=?').run(status, trackingCode, id);
      this.audit('order.status', 'order', id, status);
      this.notify(o.user_id, 'order_status', `Pedido #${id}: ${status}${trackingCode ? ` • rastreio ${trackingCode}` : ''}.`);
      return this.getOrder(id);
    });
  }

  // ---------- Missões e campanhas ----------
  upsertMission(m) {
    if (!m.title) throw new Error('Título da missão obrigatório');
    const reward = Number(m.reward_cents) || 0;
    if (reward > 0) this.assertCreditCap(reward);
    const vals = [m.title, m.description || null, reward, m.period || 'special', m.goal_type || 'referrals',
      Math.max(1, Number(m.goal_target) || 1), m.starts_at || null, m.ends_at || null, m.image_url || null,
      m.active === 0 || m.active === false ? 0 : 1];
    let id = m.id;
    if (id) this.db.prepare('UPDATE missions SET title=?,description=?,reward_cents=?,period=?,goal_type=?,goal_target=?,starts_at=?,ends_at=?,image_url=?,active=? WHERE id=?').run(...vals, id);
    else id = Number(this.db.prepare('INSERT INTO missions(title,description,reward_cents,period,goal_type,goal_target,starts_at,ends_at,image_url,active) VALUES(?,?,?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    this.audit('mission.upsert', 'mission', id, m.title);
    return this.db.prepare('SELECT * FROM missions WHERE id=?').get(id);
  }
  listMissions(userId = null) {
    const rows = this.db.prepare('SELECT * FROM missions ORDER BY active DESC,id DESC').all();
    if (!userId) return rows;
    return rows.map(m => ({ ...m, progress: this.missionProgress(userId, m),
      completed: Boolean(this.db.prepare('SELECT id FROM mission_completions WHERE mission_id=? AND user_id=?').get(m.id, userId)) }));
  }
  missionProgress(userId, mission) {
    if (mission.goal_type === 'orders') return this.db.prepare("SELECT COUNT(*) c FROM orders WHERE user_id=? AND status IN ('paid','preparing','shipped','completed')").get(userId).c;
    if (mission.goal_type === 'coupons') return this.db.prepare('SELECT COUNT(*) c FROM coupon_redemptions WHERE user_id=?').get(userId).c;
    return this.validReferralCount(userId);
  }
  claimMission(userId, missionId) {
    return tx(this.db, () => {
      const m = this.db.prepare('SELECT * FROM missions WHERE id=? AND active=1').get(missionId);
      if (!m) throw new Error('Missão não encontrada ou inativa');
      const now = new Date().toISOString();
      if (m.starts_at && now < m.starts_at) throw new Error('Missão ainda não começou');
      if (m.ends_at && now > m.ends_at) throw new Error('Missão encerrada');
      if (this.missionProgress(userId, m) < m.goal_target) throw new Error('Meta da missão ainda não atingida');
      const info = this.db.prepare('INSERT OR IGNORE INTO mission_completions(mission_id,user_id,reward_cents) VALUES(?,?,?)').run(missionId, userId, m.reward_cents);
      if (!info.changes) return { status: 'already_completed' };
      if (m.reward_cents > 0) {
        this.assertCreditCap(m.reward_cents);
        this.db.prepare('UPDATE wallets SET promo_cents=promo_cents+?,total_promo_cents=total_promo_cents+? WHERE user_id=?').run(m.reward_cents, m.reward_cents, userId);
        this.ledger(userId, 'mission_reward', 'promo', m.reward_cents, 'mission', missionId, `mission:${missionId}:${userId}`, `Missão concluída: ${m.title} (saldo promocional)`);
      }
      this.notify(userId, 'mission_completed', `Missão concluída: ${m.title}${m.reward_cents ? ` • ${brl(m.reward_cents)} promocional` : ''}.`);
      return { status: 'completed', mission: m };
    });
  }
  upsertCampaign(c) {
    if (!c.title) throw new Error('Título da campanha obrigatório');
    const vals = [c.title, c.description || null, c.kind || 'promo', Number(c.budget_cents) || 0,
      c.starts_at || null, c.ends_at || null, c.active === 0 || c.active === false ? 0 : 1];
    let id = c.id;
    if (id) this.db.prepare('UPDATE campaigns SET title=?,description=?,kind=?,budget_cents=?,starts_at=?,ends_at=?,active=? WHERE id=?').run(...vals, id);
    else id = Number(this.db.prepare('INSERT INTO campaigns(title,description,kind,budget_cents,starts_at,ends_at,active) VALUES(?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    this.audit('campaign.upsert', 'campaign', id, c.title);
    return this.db.prepare('SELECT * FROM campaigns WHERE id=?').get(id);
  }
  listCampaigns() { return this.db.prepare('SELECT * FROM campaigns ORDER BY active DESC,id DESC').all(); }

}
module.exports = { Domain, validateCpf, detectPixKey, brl, LEVELS };
