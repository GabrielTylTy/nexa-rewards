'use strict';
const crypto = require('node:crypto');
const { tx } = require('./db');

const DEFAULTS = {
  reward_cents: '50', campaign_budget_cents: '0',
  min_withdraw_cents: '250', max_withdraw_cents: '250',
  initial_withdrawal_referrals: '5', withdraw_fee_bps: '2500', retention_hours: '24',
  max_credit_entry_cents: '2500',
  channel_id: '', support_username: '', group_id: '', group_link: '', group_name: 'Grupo oficial'
};
const LEVELS = [
  { name: 'Bronze', referral_cap: 10, min: 1, reward_cents: 50 },
  { name: 'Prata', referral_cap: 25, min: 11, reward_cents: 100 },
  { name: 'Ouro', referral_cap: 45, min: 31, reward_cents: 150 },
  { name: 'Diamante', referral_cap: 75, min: 61, reward_cents: 200 },
  { name: 'Elite', referral_cap: 120, min: 101, reward_cents: 250 }
];
const WITHDRAW_BAND_CENTS = 250;
const DEFAULT_MISSIONS = [
  ['Bronze','Faça seu primeiro depósito','Deposite R$ 10,00 via Pix confirmado para concluir esta missão e liberar a próxima.','deposit',1000],
  ['Bronze','Complete seu perfil','Valide CPF e chave Pix no bot.','profile',1],
  ['Bronze','Entre no grupo oficial','Entre no grupo oficial pelo link do bot e confirme a participação para ganhar R$ 0,10.','group',1,10],
  ['Bronze','Primeiro convite','Abra/compartilhe seu link exclusivo de indicação.','share_link',1],
  ['Prata','Depósito Prata','Tenha R$ 15,00 em depósitos Pix confirmados acumulados para concluir esta missão.','deposit',1500],
  ['Prata','Convide novos participantes','Alcance 5 indicações válidas acumuladas.','referrals',5],
  ['Prata','Presença diária','Acesse o bot em 5 dias diferentes.','active_days',5],
  ['Prata','Missão de comunidade','Participe de uma campanha oficial da comunidade.','campaign_manual',1],
  ['Ouro','Depósito Ouro','Tenha R$ 20,00 em depósitos Pix confirmados acumulados para concluir esta missão.','deposit',2000],
  ['Ouro','Expanda sua rede','Alcance 15 indicações válidas acumuladas.','referrals',15],
  ['Ouro','Consistência','Acesse o bot em 10 dias diferentes.','active_days',10],
  ['Ouro','Desafio especial','Conclua uma campanha oficial.','campaign_manual',1],
  ['Diamante','Depósito Diamante','Tenha R$ 30,00 em depósitos Pix confirmados acumulados para concluir esta missão.','deposit',3000],
  ['Diamante','Comunidade ativa','Alcance 30 indicações válidas acumuladas.','referrals',30],
  ['Diamante','Participação contínua','Acesse o bot em 15 dias diferentes.','active_days',15],
  ['Diamante','Desafio Diamante','Conclua uma missão especial.','campaign_manual',1],
  ['Elite','Depósito Elite','Tenha R$ 45,00 em depósitos Pix confirmados acumulados para concluir esta missão.','deposit',4500],
  ['Elite','Rede consolidada','Alcance 50 indicações válidas acumuladas.','referrals',50],
  ['Elite','Fidelidade','Acesse o bot em 30 dias diferentes.','active_days',30],
  ['Elite','Desafio Elite','Conclua uma campanha especial.','campaign_manual',1]
].map(([level,title,description,goal_type,goal_target,reward_cents=0],i)=>({level,title,description,goal_type,goal_target,reward_cents,seed_key:`default:${level.toLowerCase()}:${i%4+1}`}));
const brl = cents => (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const nowIso = () => new Date().toISOString();
const hash = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const escHtml = v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const clampLimit = (n, dflt = 30) => Math.min(100, Math.max(1, Math.trunc(Number(n)) || dflt));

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
    this.db = db; this.env = env;
    for (const [k, v] of Object.entries(DEFAULTS)) this.setSettingIfAbsent(k, env[k.toUpperCase()] ?? v);
    if (env.TELEGRAM_CHANNEL_ID) this.setSettingIfAbsent('channel_id', env.TELEGRAM_CHANNEL_ID);
    if (env.SUPPORT_USERNAME) this.setSettingIfAbsent('support_username', env.SUPPORT_USERNAME);
    if (env.TELEGRAM_GROUP_ID) this.setSettingIfAbsent('group_id', env.TELEGRAM_GROUP_ID);
    if (env.TELEGRAM_GROUP_LINK) this.setSettingIfAbsent('group_link', env.TELEGRAM_GROUP_LINK);
    if (env.TELEGRAM_GROUP_NAME) this.setSettingIfAbsent('group_name', env.TELEGRAM_GROUP_NAME);
    this._settingsCache=null; this._settingsAt=0; this._touched=new Map();
    this.seedDefaultMissions();
  }
  setSettingIfAbsent(k, v) { this.db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(k, String(v)); }
  setting(k) { if (!this._noCache) { if (!this._settingsCache || Date.now()-this._settingsAt>10000) { this._settingsCache=this.settings(); this._settingsAt=Date.now(); } return this._settingsCache[k] ?? DEFAULTS[k] ?? ''; } return this.db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? DEFAULTS[k] ?? ''; }
  settingInt(k) { return Number.parseInt(this.setting(k), 10) || 0; }
  settings() { return Object.fromEntries(this.db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, r.value])); }
  updateSettings(patch) {
    const allowed = ['reward_cents','campaign_budget_cents','min_withdraw_cents','max_withdraw_cents','initial_withdrawal_referrals','withdraw_fee_bps','retention_hours','max_credit_entry_cents','channel_id','group_id','group_link','group_name','support_username'];
    this._noCache=true; try { return tx(this.db, () => {
      for (const k of allowed) if (patch[k] !== undefined) {
        let v = String(patch[k]).trim();
        if (k.endsWith('_cents') || k === 'retention_hours' || k === 'initial_withdrawal_referrals' || k === 'withdraw_fee_bps') {
          if (!/^\d+$/.test(v)) throw new Error(`Valor inválido: ${k}`);
        }
        this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
      }
      const fee = Number(this.setting('withdraw_fee_bps'));
      if (fee > 10000) throw new Error('Taxa de saque inválida (máx. 10000 bps)');
      for (const k of ['reward_cents','campaign_budget_cents','min_withdraw_cents','max_withdraw_cents','max_credit_entry_cents'])
        if (this.settingInt(k) > 10000000) throw new Error(`Valor inválido: ${k} acima do teto de segurança`);
      if (this.settingInt('reward_cents') > (this.settingInt('max_credit_entry_cents') || 2500))
        throw new Error('Recompensa por indicação acima do teto de lançamento individual');
      if (this.settingInt('retention_hours') > 8760) throw new Error('Retenção inválida (máx. 8760h)');
      if (this.settingInt('initial_withdrawal_referrals') > 1000) throw new Error('Indicações iniciais inválidas');
      for (const k of ['channel_id','group_id']) { const v = this.setting(k);
        if (v && !/^(-\d{5,20}|@?[A-Za-z0-9_]{5,32})$/.test(v)) throw new Error(`${k} inválido`); }
      if (this.setting('group_name').length > 80) throw new Error('Nome do grupo muito longo');
      const gl = this.setting('group_link');
      if (gl && !/^https:\/\/t\.me\//.test(gl)) throw new Error('Link do grupo inválido: use https://t.me/...');
      const su = this.setting('support_username');
      if (su && !/^@?[A-Za-z0-9_]{5,32}$/.test(su)) throw new Error('Usuário de suporte inválido');
      if (this.settingInt('min_withdraw_cents') > this.settingInt('max_withdraw_cents') && this.settingInt('max_withdraw_cents') > 0) throw new Error('Saque mínimo maior que o teto por solicitação');
      this.audit('settings.update', 'settings', null, JSON.stringify(patch));
      const released = this.processPendingBudget();
      return { settings: this.settings(), released };
    }); } finally { this._noCache=false; this._settingsCache=null; }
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
  touchActivity(userId) { const day=new Date().toISOString().slice(0,10); if (this._touched?.get(userId)===day) return; this.db.prepare("INSERT OR IGNORE INTO user_activity_days(user_id,day) VALUES(?,date('now'))").run(userId); this._touched?.set(userId,day); if (this._touched?.size>5000) this._touched.clear(); }
  recordEvent(userId, type) { this.touchActivity(userId); this.db.prepare('INSERT INTO user_events(user_id,type) VALUES(?,?)').run(userId, String(type).slice(0,80)); }
  recordGroupCheck(userId, { groupId = null, status = null, isMember = null, error = null } = {}) {
    const info = this.db.prepare('INSERT INTO group_membership_checks(user_id,group_id,status,is_member,error) VALUES(?,?,?,?,?)')
      .run(userId || null, groupId ? String(groupId) : null, status, isMember == null ? null : (isMember ? 1 : 0), error ? String(error).slice(0,500) : null);
    if (userId) this.db.prepare("UPDATE users SET group_member_status=?,group_last_checked_at=datetime('now') WHERE id=?")
      .run(error ? 'error' : (status === 'restricted' && isMember ? 'member' : status), userId);
    return this.db.prepare('SELECT * FROM group_membership_checks WHERE id=?').get(Number(info.lastInsertRowid));
  }
  groupStatus() {
    const last = this.db.prepare('SELECT * FROM group_membership_checks ORDER BY id DESC LIMIT 1').get() || null;
    const counts = this.db.prepare(`SELECT
      SUM(CASE WHEN group_member_status IN ('creator','administrator','member') THEN 1 ELSE 0 END) members,
      SUM(CASE WHEN group_member_status IN ('left','kicked') THEN 1 ELSE 0 END) non_members,
      SUM(CASE WHEN group_member_status IS NULL OR group_member_status='error' THEN 1 ELSE 0 END) unknown
      FROM users WHERE telegram_id NOT LIKE 'admin-ref-%'`).get();
    const groupId = this.setting('group_id') || '';
    return { group_id: groupId || null, group_link: this.setting('group_link') || '', group_name: this.setting('group_name') || 'Grupo oficial',
      integration_status: groupId ? 'configured' : 'missing_group_id', last_checked_at: last?.checked_at || null,
      last_status: last?.status || null, last_error: last?.error || null,
      members: counts.members || 0, non_members: counts.non_members || 0, unknown: counts.unknown || 0,
      recent_checks: this.db.prepare(`SELECT g.*,u.username,u.telegram_id FROM group_membership_checks g LEFT JOIN users u ON u.id=g.user_id ORDER BY g.id DESC LIMIT 50`).all() };
  }

  registerUser({ telegramId, username = null, firstName = null, lastName = null, languageCode = null, photoUrl = null, referralCode = null, origin = null }) {
    if (!/^(\d{1,20}|admin-ref-[A-Za-z0-9-]{1,60})$/.test(String(telegramId))) throw new Error('telegram_id inválido');
    username = username ? String(username).slice(0, 64) : null;
    firstName = firstName ? String(firstName).slice(0, 80) : null;
    lastName = lastName ? String(lastName).slice(0, 80) : null;
    languageCode = languageCode ? String(languageCode).slice(0, 16) : null;
    photoUrl = photoUrl && /^https:\/\//.test(String(photoUrl)) ? String(photoUrl).slice(0, 500) : null;
    referralCode = referralCode ? String(referralCode).slice(0, 64) : null;
    origin = origin ? String(origin).slice(0, 40) : null;
    return tx(this.db, () => {
      let user = this.userByTelegram(telegramId);
      if (user) {
        const same=(a,b)=>b==null||a===b;
        const recent=user.last_activity_at && (Date.now()-Date.parse(user.last_activity_at.replace(' ','T')+'Z')<3600e3);
        if (!(recent && same(user.username,username) && same(user.first_name,firstName) && same(user.last_name,lastName) && same(user.language_code,languageCode) && same(user.photo_url,photoUrl))) {
          this.db.prepare("UPDATE users SET username=COALESCE(?,username),first_name=COALESCE(?,first_name),last_name=COALESCE(?,last_name),language_code=COALESCE(?,language_code),photo_url=COALESCE(?,photo_url),last_activity_at=datetime('now'),updated_at=datetime('now') WHERE id=?")
            .run(username, firstName, lastName, languageCode, photoUrl, user.id);
          user=this.userById(user.id);
        }
        this.touchActivity(user.id);
        return { user, created: false, referral: null };
      }
      let referrer = null;
      if (referralCode) referrer = this.db.prepare("SELECT * FROM users WHERE referral_code=? AND telegram_id NOT LIKE 'admin-ref-%'").get(String(referralCode).trim());
      const code = 'U' + crypto.randomBytes(5).toString('hex').toUpperCase();
      const info = this.db.prepare('INSERT INTO users(telegram_id,username,first_name,last_name,language_code,photo_url,referral_code,referred_by,origin,last_activity_at) VALUES(?,?,?,?,?,?,?,?,?,datetime(\'now\'))')
        .run(String(telegramId), username, firstName, lastName, languageCode, photoUrl, code, referrer?.id ?? null, origin || (referralCode ? 'referral_link' : 'direct'));
      const id = Number(info.lastInsertRowid);
      this.db.prepare('INSERT INTO wallets(user_id) VALUES(?)').run(id);
      this.touchActivity(id);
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
      return { user: this.userById(id), created: true, referral };
    });
  }
  bumpRisk(userId, points) { this.db.prepare('UPDATE users SET risk_score=MIN(100,risk_score+?) WHERE id=?').run(points, userId); }

  campaignCommittedCents() {
    const ref = this.db.prepare("SELECT COALESCE(SUM(reward_cents),0) s FROM referrals WHERE status='validated'").get().s;
    const mission = this.db.prepare("SELECT COALESCE(SUM(amount_cents),0) s FROM wallet_transactions WHERE type='mission_reward' AND bucket='available'").get().s;
    return ref + mission;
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
  creditReferralIfBudget(referralId) { return tx(this.db, () => this.creditReferralInner(referralId)); }
  creditReferralInner(referralId) {
    const referral = this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId);
    if (!referral || referral.status === 'validated') return { status: referral?.status || 'not_found', referral };
    const referrer = this.userById(referral.referrer_id), referred = this.userById(referral.referred_id);
    if (!referrer || referrer.status !== 'active' || !referred || referred.status !== 'active') {
      this.db.prepare("UPDATE referrals SET status='pending_budget',invalid_reason='conta suspensa/bloqueada' WHERE id=?").run(referralId);
      return { status: 'pending_suspended', referral: this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId) };
    }
    if (this.validReferralCount(referral.referrer_id) >= this.referralCap(referral.referrer_id)) { this.db.prepare("UPDATE referrals SET status='pending_budget',invalid_reason='limite de indicações do nível' WHERE id=?").run(referralId); this.checkLevelEligibility(referral.referrer_id); return { status:'pending_level_cap', referral:this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId) }; }
    const reward = this.levelRewardCents(referral.referrer_id);
    if (reward <= 0 || this.campaignAvailableCents() < reward) {
      this.db.prepare("UPDATE referrals SET status='pending_budget',invalid_reason=NULL WHERE id=?").run(referralId);
      return { status: 'pending_budget', referral: this.db.prepare('SELECT * FROM referrals WHERE id=?').get(referralId) };
    }
    const retention = this.userById(referral.referrer_id)?.level === 'Elite' ? 0 : this.settingInt('retention_hours');
    const availableAt = new Date(Date.now() + retention * 3600e3).toISOString();
    const bucket = retention > 0 ? 'pending' : 'available';
    this.db.prepare("UPDATE referrals SET status='validated',reward_cents=?,invalid_reason=NULL,validated_at=datetime('now') WHERE id=?").run(reward, referralId);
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
        const w = this.wallet(t.user_id);
        if (!w || w.pending_cents < t.amount_cents) { this.db.prepare("UPDATE wallet_transactions SET bucket='released' WHERE id=?").run(t.id); continue; }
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

  verifyIdentity(userId, cpf, pixKey, identity = {}) {
    const existing = this.userById(userId);
    if (!existing) throw new Error('Usuário não encontrado');
    if (existing.verified_at) {
      tx(this.db, () => {
        this.db.prepare("UPDATE withdrawals SET status='rejected',admin_note='Cancelado: segunda verificação',decided_at=datetime('now') WHERE user_id=? AND status IN ('pending_manual','in_analysis','approved_pending_payout','payment_processing','payment_failed')").run(userId);
        this.db.prepare("UPDATE wallet_transactions SET bucket='released' WHERE user_id=? AND type='referral_reward' AND bucket='pending'").run(userId);
        this.db.prepare("UPDATE wallets SET available_cents=0,pending_cents=0,blocked_cents=0,promo_cents=0,deposit_cents=0 WHERE user_id=?").run(userId);
        this.db.prepare("UPDATE users SET status='suspended' WHERE id=?").run(userId);
        this.alert(userId,'second_verification','high','Segunda verificação: saldo zerado e conta bloqueada até liberação do admin');
      });
      throw new Error('Verificação já realizada uma vez. Sua credencial anterior foi mantida, saldo zerado e conta bloqueada até o admin permitir.');
    }
    const fullName = String(identity.fullName || identity.identity_full_name || '').trim().replace(/\s+/g, ' ').slice(0, 120) || null;
    if (fullName && fullName.split(' ').length < 2) throw new Error('Informe o nome completo igual ao CPF.');
    let birthDate = null;
    const rawBirth = String(identity.birthDate || identity.identity_birth_date || '').trim();
    if (rawBirth) {
      const m = rawBirth.match(/^(\d{2})\/(\d{2})\/(\d{4})$/) || rawBirth.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) throw new Error('Data de nascimento inválida. Use DD/MM/AAAA.');
      const [y, mo, d] = rawBirth.includes('/') ? [+m[3], +m[2], +m[1]] : [+m[1], +m[2], +m[3]];
      const dt = new Date(y, mo - 1, d);
      if (y < 1900 || dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt > new Date())
        throw new Error('Data de nascimento inválida. Use DD/MM/AAAA.');
      birthDate = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    if (!validateCpf(cpf)) throw new Error('CPF inválido');
    const digitsOnly = String(cpf).replace(/\D/g, '');
    if (String(pixKey).replace(/\D/g, '') !== digitsOnly) throw new Error('Saque exclusivo para a chave Pix CPF cadastrada no bot. Outra chave ou outro CPF será recusado.');
    // CPF com HMAC (segredo do ambiente): hash puro de CPF é reversível por
    // força bruta se o banco vazar. Legado (sha256 puro) continua detectado
    // na checagem de duplicidade.
    const cpfSecret = this.env.CPF_HASH_SECRET || this.env.SESSION_SECRET || '';
    const cpfHash = cpfSecret ? crypto.createHmac('sha256', cpfSecret).update(digitsOnly).digest('hex') : hash(digitsOnly);
    return tx(this.db, () => {
      const dupCpf = this.db.prepare('SELECT id FROM users WHERE cpf_hash IN (?,?) AND id<>?').get(cpfHash, hash(digitsOnly), userId);
      if (dupCpf) { this.alert(userId, 'duplicate_cpf', 'high', 'CPF já usado em outra conta'); this.bumpRisk(userId, 40); throw new Error('CPF já cadastrado em outra conta. Fale com o suporte.'); }
      this.db.prepare(`UPDATE users SET cpf_hash=?,cpf_last4=?,pix_key=?,pix_key_type='cpf',verified_at=datetime('now'),
        identity_full_name=?,identity_birth_date=?,receita_check_status='pendente',receita_checked_at=NULL,receita_check_note=NULL WHERE id=?`)
        .run(cpfHash, digitsOnly.slice(-4), digitsOnly, fullName, birthDate, userId);
      return { verified: true, cpf_last4: digitsOnly.slice(-4), pix_key_type: 'cpf', identity_full_name: fullName,
        identity_birth_date: birthDate, receita_check_status: 'pendente', warnings: [] };
    });
  }

  // Conferência manual do admin (nome/nascimento/CPF vs Receita) antes de aprovar/pagar saque.
  setReceitaCheck(userId, status, note = '') {
    if (!['pendente','conferido','divergente'].includes(status)) throw new Error('Status de conferência inválido');
    const user = this.userById(userId);
    if (!user) throw new Error('Usuário não encontrado');
    if (!user.verified_at) throw new Error('Usuário ainda não fez a verificação de CPF no bot');
    const cleanNote = String(note || '').trim().slice(0, 500) || null;
    this.db.prepare(`UPDATE users SET receita_check_status=?,receita_checked_at=${status === 'pendente' ? 'NULL' : "datetime('now')"},receita_check_note=? WHERE id=?`)
      .run(status, cleanNote, userId);
    if (status === 'divergente' && user.receita_check_status !== 'divergente')
      this.alert(userId, 'identity_divergent', 'high', 'Dados de cadastro divergentes na conferência manual da Receita; saque bloqueado');
    this.audit(`user.receita_check.${status}`, 'user', userId, cleanNote || '');
    // Avisos de identificação/Receita somem após 5 segundos, como os de saque.
    if (status === 'conferido') this.notify(userId, 'identity_checked', '✅ Identidade conferida pelo administrador. Seus saques já podem ser aprovados.', { deleteAfterMs: 5000 });
    if (status === 'divergente') this.notify(userId, 'identity_divergent', '⚠️ Seus dados de cadastro divergiram na conferência e o saque está bloqueado até regularizar. Fale com o suporte.', { deleteAfterMs: 5000 });
    const u = this.userById(userId);
    return { id: u.id, identity_full_name: u.identity_full_name, identity_birth_date: u.identity_birth_date,
      cpf_last4: u.cpf_last4, receita_check_status: u.receita_check_status,
      receita_checked_at: u.receita_checked_at, receita_check_note: u.receita_check_note };
  }
  assertReceitaChecked(userId) {
    const user = this.userById(userId);
    if (!user) throw new Error('Usuário não encontrado');
    if (user.receita_check_status === 'conferido') return user;
    if (user.receita_check_status === 'divergente')
      throw new Error('Identidade divergente na conferência da Receita: saque bloqueado até regularizar os dados.');
    throw new Error('Conferência manual da Receita pendente: confira nome, nascimento e CPF no painel e marque como conferido antes de aprovar/pagar o saque.');
  }

  withdrawalAllowance(userId) {
    const user = this.userById(userId);
    const idx = Math.max(0, LEVELS.findIndex(l => l.name === (user?.level || 'Bronze')));
    const bands = idx + 1, limit = bands * WITHDRAW_BAND_CENTS;
    const row = this.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) paid_cents,
      COALESCE(SUM(CASE WHEN status IN ('pending_manual','in_analysis','approved_pending_payout','payment_processing','payment_failed') THEN amount_cents ELSE 0 END),0) pending_cents
      FROM withdrawals WHERE user_id=?`).get(userId);
    const used = row.paid_cents + row.pending_cents;
    return { level: LEVELS[idx].name, bands, band_cents: WITHDRAW_BAND_CENTS, limit_cents: limit,
      paid_cents: row.paid_cents, pending_cents: row.pending_cents, used_cents: used,
      remaining_cents: Math.max(0, limit - used), fee_bps: this.settingInt('withdraw_fee_bps'),
      next_level: LEVELS[idx + 1]?.name || null };
  }
  requestWithdrawal(userId, amountCents) {
    this.releaseMaturedRewards();
    const amount = Number(amountCents);
    if (!Number.isInteger(amount) || amount <= 0) throw new Error('Valor inválido');
    if (amount < this.settingInt('min_withdraw_cents')) throw new Error(`Saque mínimo de ${brl(this.settingInt('min_withdraw_cents'))}`);
    return tx(this.db, () => {
      const user = this.userById(userId), wallet = this.wallet(userId);
      if (!user || user.status !== 'active') throw new Error('Conta não está ativa');
      if (!user.verified_at || !user.pix_key || user.pix_key_type !== 'cpf') throw new Error('Verifique CPF e chave Pix antes de sacar. Saque exclusivo para a chave Pix CPF cadastrada.');
      const priorWithdrawals = this.db.prepare("SELECT COUNT(*) c FROM withdrawals WHERE user_id=? AND status<>'rejected'").get(userId).c;
      const validReferrals = this.db.prepare("SELECT COUNT(*) c FROM referrals WHERE referrer_id=? AND status='validated'").get(userId).c;
      const initialReferrals = this.settingInt('initial_withdrawal_referrals');
      const maxWithdraw = this.settingInt('max_withdraw_cents');
      if (maxWithdraw > 0 && amount > maxWithdraw) throw new Error(`Teto de saque de ${brl(maxWithdraw)} por solicitação`);
      const allowance = this.withdrawalAllowance(userId);
      if (amount > allowance.remaining_cents) throw new Error(
        `Limite de saque do nível ${allowance.level} atingido: ${allowance.bands} faixa(s) de ${brl(allowance.band_cents)} = ${brl(allowance.limit_cents)}; já usado (pago+pendente) ${brl(allowance.used_cents)}; restante ${brl(allowance.remaining_cents)}${allowance.next_level ? `. Nova faixa só após aprovação manual para ${allowance.next_level}` : ''}. Seu saldo não foi apagado.`);
      if (priorWithdrawals === 0) {
        if (validReferrals < initialReferrals) throw new Error(`Primeiro saque liberado após ${initialReferrals} indicações válidas`);
        const initialCap = WITHDRAW_BAND_CENTS;
        if (amount > initialCap) throw new Error(`Primeiro saque limitado a ${initialReferrals} indicações (${brl(initialCap)})`);
      }
      if (wallet.available_cents < amount) throw new Error('Saldo disponível insuficiente');
      const pending = this.db.prepare("SELECT id FROM withdrawals WHERE user_id=? AND status IN ('pending_manual','in_analysis','approved_pending_payout','payment_processing')").get(userId);
      if (pending) throw new Error('Já existe um saque pendente');
      this.db.prepare('UPDATE wallets SET available_cents=available_cents-?,blocked_cents=blocked_cents+? WHERE user_id=?').run(amount, amount, userId);
      const fee = Math.round(amount * this.settingInt('withdraw_fee_bps') / 10000); const net = amount - fee;
      const info = this.db.prepare(`INSERT INTO withdrawals(user_id,amount_cents,fee_cents,net_amount_cents,cpf_last4,pix_key,pix_key_type,risk_score)
        VALUES(?,?,?,?,?,?,?,?)`).run(userId, amount, fee, net, user.cpf_last4, user.pix_key, user.pix_key_type, user.risk_score);
      const id = Number(info.lastInsertRowid);
      this.ledger(userId, 'withdrawal_hold', 'blocked', -amount, 'withdrawal', id, `withdrawal-hold:${id}`, 'Saque solicitado — aguardando aprovação manual');
      // Aviso de saque aguardando aprovação manual: some após 5 segundos.
      this.notify(userId, 'withdrawal_requested', `Saque #${id} de ${brl(amount)} (taxa ${brl(fee)}, líquido ${brl(net)}) aguardando análise manual.`, { deleteAfterMs: 5000 });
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
        if (this.userById(w.user_id)?.status !== 'active') throw new Error('Conta suspensa/bloqueada: saque não pode ser aprovado');
        this.assertReceitaChecked(w.user_id);
        this.db.prepare("UPDATE withdrawals SET status='approved_pending_payout',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.db.prepare("INSERT INTO payout_transactions(withdrawal_id,status,detail) VALUES(?,'awaiting_manual_or_payouts','Aprovado manualmente; pagamento ainda não confirmado')").run(id);
      } else if (decision === 'mark_paid') {
        if (!['approved_pending_payout','payment_processing','payment_failed'].includes(w.status)) throw new Error('Aprove o saque antes de marcar como pago');
        if (!String(note || '').trim()) throw new Error('Marcar pago exige a referência/comprovante do pagamento manual');
        if (this.userById(w.user_id)?.status !== 'active') throw new Error('Conta suspensa/bloqueada: saque não pode ser pago');
        this.assertReceitaChecked(w.user_id);
        this.db.prepare('UPDATE wallets SET blocked_cents=CASE WHEN blocked_cents>=? THEN blocked_cents-? ELSE 0 END,total_withdrawn_cents=total_withdrawn_cents+? WHERE user_id=?').run(w.amount_cents, w.amount_cents, w.amount_cents, w.user_id);
        this.db.prepare("UPDATE withdrawals SET status='paid',admin_note=?,payout_reference=?,paid_at=datetime('now') WHERE id=?").run(note, note || null, id);
        this.ledger(w.user_id, 'withdrawal_paid', 'blocked', -w.amount_cents, 'withdrawal', id, `withdrawal-paid:${id}`, 'Saque pago após aprovação manual');
      } else throw new Error('Decisão inválida');
      this.audit(`withdrawal.${decision}`, 'withdrawal', id, note);
      return this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
    });
  }
  /** Saques aguardando confirmação do provedor (polling Efí). */
  processingWithdrawals() {
    return this.db.prepare("SELECT * FROM withdrawals WHERE status='payment_processing' ORDER BY id LIMIT 50").all();
  }
  /**
   * Banco creditou (Efí REALIZADO): marca pago uma única vez e avisa o
   * usuário no Telegram. Idempotente — polling repetido não debita de novo
   * nem repete o aviso. Sem trava de Receita/conta ativa: o dinheiro já
   * saiu, travar aqui só prenderia o saldo bloqueado e arriscaria repagar.
   */
  confirmPayoutPaid(id, reference = '') {
    const ref = String(reference || '').trim() || `payout:${id}`;
    const result = tx(this.db, () => {
      const w = this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
      if (!w) throw new Error('Saque não encontrado');
      if (w.status === 'paid') return { status: 'already_paid', withdrawal: w };
      if (!['payment_processing', 'approved_pending_payout', 'payment_failed'].includes(w.status))
        return { status: 'not_processing', withdrawal: w };
      const upd = this.db.prepare("UPDATE withdrawals SET status='paid',payout_reference=?,paid_at=datetime('now') WHERE id=? AND status=?")
        .run(ref, id, w.status);
      if (!upd.changes) return { status: 'already_paid', withdrawal: this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id) };
      // Clamp: se o bloqueado foi zerado (ex.: 2ª verificação) e o banco
      // mesmo assim creditou, marcar pago não pode quebrar no CHECK >=0.
      this.db.prepare('UPDATE wallets SET blocked_cents=CASE WHEN blocked_cents>=? THEN blocked_cents-? ELSE 0 END,total_withdrawn_cents=total_withdrawn_cents+? WHERE user_id=?')
        .run(w.amount_cents, w.amount_cents, w.amount_cents, w.user_id);
      this.ledger(w.user_id, 'withdrawal_paid', 'blocked', -w.amount_cents, 'withdrawal', id, `withdrawal-paid:${id}`, 'Saque creditado pelo banco (Pix confirmado)');
      this.db.prepare('INSERT INTO payout_transactions(withdrawal_id,provider_payout_id,status,detail) VALUES(?,?,?,?)')
        .run(id, ref, 'completed', 'Pix creditado e confirmado pelo provedor');
      this.audit('withdrawal.payout_confirmed', 'withdrawal', id, ref);
      return { status: 'paid', withdrawal: this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id) };
    });
    if (result.status === 'paid') {
      const w = result.withdrawal;
      const net = w.net_amount_cents ?? w.amount_cents;
      this.notify(w.user_id, 'withdrawal_paid',
        `✅ <b>Saque creditado!</b>\nValor líquido: <b>${brl(net)}</b> caiu na sua chave Pix CPF final ${w.cpf_last4 || '----'}.\nSaque #${w.id} concluído. Qualquer informação ou dúvida, só falar com o suporte.`);
    }
    return result;
  }
  /** Provedor recusou/devolveu: volta p/ aprovado aguardando pagamento manual. */
  failProcessingPayout(id, detail = '') {
    return tx(this.db, () => {
      const w = this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id);
      if (!w || w.status !== 'payment_processing') return { status: 'not_processing', withdrawal: w || null };
      this.db.prepare("UPDATE withdrawals SET status='approved_pending_payout' WHERE id=? AND status='payment_processing'").run(id);
      this.db.prepare('INSERT INTO payout_transactions(withdrawal_id,status,detail) VALUES(?,?,?)')
        .run(id, 'error', String(detail || 'Payout recusado/devolvido pelo provedor; aguardando pagamento manual').slice(0, 500));
      this.audit('withdrawal.payout_failed', 'withdrawal', id, String(detail || '').slice(0, 500));
      return { status: 'approved_pending_payout', withdrawal: this.db.prepare('SELECT * FROM withdrawals WHERE id=?').get(id) };
    });
  }

  createDeposit(userId, amountCents) {
    const amount = Number(amountCents);
    const user = this.userById(userId);
    if (!user) throw new Error('Usuário não encontrado');
    if (user.status !== 'active') throw new Error('Conta bloqueada pelo administrador.');
    if (!Number.isInteger(amount) || amount < 1000) throw new Error('Depósito mínimo de R$ 10,00');
    if (amount > 10000000) throw new Error('Depósito máximo de R$ 100.000,00 por operação');
    const recent = this.db.prepare("SELECT COUNT(*) c FROM deposits WHERE user_id=? AND created_at>=datetime('now','-1 hour')").get(userId).c;
    if (recent >= 10) throw new Error('Muitos depósitos gerados na última hora; aguarde para gerar outro Pix');
    const info = this.db.prepare('INSERT INTO deposits(user_id,amount_cents) VALUES(?,?)').run(userId, amount);
    return this.db.prepare('SELECT * FROM deposits WHERE id=?').get(Number(info.lastInsertRowid));
  }
  allPendingDeposits() { return this.db.prepare("SELECT * FROM deposits WHERE status='pending' AND provider_payment_id IS NOT NULL AND created_at>=datetime('now','-2 days') ORDER BY id DESC LIMIT 50").all(); }
  pendingDeposits(userId) { return this.db.prepare("SELECT * FROM deposits WHERE user_id=? AND status='pending' AND provider_payment_id IS NOT NULL ORDER BY id DESC LIMIT 10").all(userId); }
  attachDepositProvider(id, providerPaymentId, qrCode, qrBase64, ticketUrl, provider = null) {
    const d = this.db.prepare('SELECT * FROM deposits WHERE id=?').get(id);
    if (!d) throw new Error('Depósito não encontrado');
    if (d.status === 'paid') throw new Error('Depósito já pago; não pode ser reaberto');
    if (d.provider_payment_id && d.provider_payment_id !== String(providerPaymentId)) throw new Error('Depósito já vinculado a outro pagamento');
    this.db.prepare("UPDATE deposits SET status='pending',provider=COALESCE(?,provider),provider_payment_id=?,qr_code=?,qr_code_base64=?,ticket_url=? WHERE id=?")
      .run(provider || null, String(providerPaymentId), qrCode || null, qrBase64 || null, ticketUrl || null, id);
    return this.db.prepare('SELECT * FROM deposits WHERE id=?').get(id);
  }
  failDeposit(id) { this.db.prepare("UPDATE deposits SET status='provider_error' WHERE id=? AND status<>'paid'").run(id); }
  hasRecentPaidDeposit(userId) { return Boolean(this.db.prepare("SELECT id FROM deposits WHERE user_id=? AND status='paid' AND paid_at>=datetime('now','-1 day')").get(userId)); }
  hasPendingDeposit(userId) { return Boolean(this.db.prepare("SELECT id FROM deposits WHERE user_id=? AND status='pending' AND provider_payment_id IS NOT NULL").get(userId)); }
  confirmDepositByProviderPayment(providerPaymentId, paidAmountCents, meta = {}) {
    return tx(this.db, () => {
      const d = this.db.prepare('SELECT * FROM deposits WHERE provider_payment_id=?').get(String(providerPaymentId));
      if (!d) return { status: 'deposit_not_found' };
      // Não confia só no id: referência/moeda/método têm de bater com o depósito.
      if (meta.externalReference && String(meta.externalReference) !== `deposit:${d.id}`) {
        this.alert(d.user_id, 'deposit_reference_mismatch', 'high', `Deposit ${d.id}`); return { status: 'reference_mismatch', deposit: d }; }
      if (meta.currency && String(meta.currency).toUpperCase() !== 'BRL') return { status: 'currency_mismatch', deposit: d };
      if (meta.paymentMethodId && String(meta.paymentMethodId) !== 'pix') return { status: 'method_mismatch', deposit: d };
      if (d.status === 'paid') return { status: 'already_paid', deposit: d };
      if (Number(paidAmountCents) !== d.amount_cents) {
        if (d.status !== 'amount_mismatch') { this.db.prepare("UPDATE deposits SET status='amount_mismatch' WHERE id=?").run(d.id); this.alert(d.user_id, 'deposit_amount_mismatch', 'high', `Deposit ${d.id}`); }
        return { status: 'amount_mismatch', deposit: this.db.prepare('SELECT * FROM deposits WHERE id=?').get(d.id) };
      }
      this.db.prepare("UPDATE deposits SET status='paid',paid_at=datetime('now') WHERE id=?").run(d.id);
      this.db.prepare('UPDATE wallets SET deposit_cents=deposit_cents+?,total_deposits_cents=total_deposits_cents+? WHERE user_id=?')
        .run(d.amount_cents, d.amount_cents, d.user_id);
      this.ledger(d.user_id, 'deposit', 'deposit', d.amount_cents, 'deposit', d.id, `deposit:${d.id}`, 'Depósito Pix confirmado (saldo separado, não financia recompensas)');
      this.notify(d.user_id, 'deposit_paid', `✅ <b>Depósito creditado!</b>\nValor: <b>${brl(d.amount_cents)}</b>\nSeu saldo de depósitos e suas missões já foram atualizados automaticamente.`);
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
    return { user: { ...user, cpf_hash: undefined }, wallet, referrals: refs, level: this.levelInfo(userId), withdrawal_allowance: this.withdrawalAllowance(userId),
      campaign_available_cents: this.campaignAvailableCents(), settings: this.settings() };
  }
  referralHistory(userId, limit = 20) {
    return this.db.prepare(`SELECT r.*,u.username referred_username,u.first_name referred_first_name,u.created_at referred_created_at
      FROM referrals r JOIN users u ON u.id=r.referred_id WHERE r.referrer_id=? ORDER BY r.id DESC LIMIT ?`).all(userId, clampLimit(limit, 20));
  }
  history(userId, limit = 30) {
    return this.db.prepare('SELECT * FROM wallet_transactions WHERE user_id=? ORDER BY id DESC LIMIT ?').all(userId, clampLimit(limit));
  }
  ranking(period = 'all', limit = 10) {
    const where = { day: "AND r.validated_at>=datetime('now','-1 day')", week: "AND r.validated_at>=datetime('now','-7 days')",
      month: "AND r.validated_at>=datetime('now','-30 days')", all: '' }[period] || '';
    return this.db.prepare(`SELECT u.id,u.username,u.first_name,u.level,COUNT(r.id) valid_referrals,
      COALESCE(SUM(r.reward_cents),0) rewards_cents FROM users u
      LEFT JOIN referrals r ON r.referrer_id=u.id AND r.status='validated' ${where}
      WHERE u.telegram_id NOT LIKE 'admin-ref-%' GROUP BY u.id ORDER BY valid_referrals DESC,rewards_cents DESC LIMIT ?`).all(clampLimit(limit, 10));
  }
  dashboard() {
    const one = sql => this.db.prepare(sql).get();
    return {
      users: one("SELECT COUNT(*) c FROM users WHERE telegram_id NOT LIKE 'admin-ref-%'").c,
      active_users: one("SELECT COUNT(*) c FROM users WHERE status='active' AND telegram_id NOT LIKE 'admin-ref-%'").c,
      referrals: one('SELECT COUNT(*) c FROM referrals').c,
      valid_referrals: one("SELECT COUNT(*) c FROM referrals WHERE status='validated'").c,
      pending_budget: one("SELECT COUNT(*) c FROM referrals WHERE status='pending_budget'").c,
      rewards_cents: one('SELECT COALESCE(SUM(total_rewards_cents),0) s FROM wallets').s,
      deposits_cents: one("SELECT COALESCE(SUM(amount_cents),0) s FROM deposits WHERE status='paid'").s,
      withdrawals_pending: one("SELECT COUNT(*) c FROM withdrawals WHERE status='pending_manual'").c,
      withdrawals_approved: one("SELECT COUNT(*) c FROM withdrawals WHERE status='approved_pending_payout'").c,
      withdrawals_paid_cents: one("SELECT COALESCE(SUM(amount_cents),0) s FROM withdrawals WHERE status='paid'").s,
      fraud_open: one("SELECT COUNT(*) c FROM fraud_alerts WHERE status='open'").c,
      receita_check_pending: one("SELECT COUNT(*) c FROM users WHERE verified_at IS NOT NULL AND receita_check_status='pendente'").c,
      receita_check_divergent: one("SELECT COUNT(*) c FROM users WHERE verified_at IS NOT NULL AND receita_check_status='divergente'").c,
      campaign_budget_cents: this.settingInt('campaign_budget_cents'),
      campaign_committed_cents: this.campaignCommittedCents(),
      campaign_available_cents: this.campaignAvailableCents(),
      level_requests_pending: one("SELECT COUNT(*) c FROM level_requests WHERE status IN ('pending','review')").c,
      missions_active: one('SELECT COUNT(*) c FROM missions WHERE active=1').c,
      group: (() => { const g = this.groupStatus(); return { integration_status: g.integration_status, group_name: g.group_name,
        group_id_configured: Boolean(g.group_id), members: g.members, non_members: g.non_members, unknown: g.unknown, last_checked_at: g.last_checked_at }; })(),
      campaigns_active: one('SELECT COUNT(*) c FROM campaigns WHERE active=1').c,
      settings: this.settings()
    };
  }
  adjustBalance(userId, amountCents, idempotencyKey = null) {
    const amt = Math.trunc(Number(amountCents));
    if (!amt || !Number.isFinite(amt)) throw new Error('Valor inválido');
    if (Math.abs(amt) > 100000) throw new Error('Ajuste manual limitado a R$ 1.000,00 por operação');
    if (!this.userById(userId)) throw new Error('Usuário não encontrado');
    const idem = idempotencyKey ? `admin-idem:${userId}:${String(idempotencyKey).slice(0, 80)}` : null;
    return tx(this.db, () => {
      if (idem && this.db.prepare('SELECT id FROM wallet_transactions WHERE idempotency_key=?').get(idem)) return this.wallet(userId);
      const w = this.wallet(userId);
      if (!w) throw new Error('Usuário não encontrado');
      if (w.available_cents + amt < 0) throw new Error('Saldo insuficiente');
      this.db.prepare('UPDATE wallets SET available_cents=available_cents+? WHERE user_id=?').run(amt, userId);
      this.ledger(userId, 'admin_adjustment', 'available', amt, 'admin', null, idem || `admin:${userId}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`, 'Ajuste manual do admin');
      this.audit('admin.balance_adjust', 'user', userId, String(amt));
      this.notify(userId, 'balance_adjusted', `Saldo atualizado pelo admin: ${brl(this.wallet(userId).available_cents)} disponível.`);
      return this.wallet(userId);
    });
  }
  adminAddReferral(userId, idempotencyKey = null) {
    const user = this.userById(userId);
    if (!user) throw new Error('Usuário não encontrado');
    if (user.status !== 'active') throw new Error('Conta não está ativa');
    return tx(this.db, () => {
      const ghostId = idempotencyKey
        ? `admin-ref-${crypto.createHash('sha256').update(`${userId}:${String(idempotencyKey).slice(0, 80)}`).digest('hex').slice(0, 24)}`
        : `admin-ref-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const existingGhost = this.userByTelegram(ghostId);
      if (existingGhost) { const prev = this.db.prepare('SELECT * FROM referrals WHERE referred_id=?').get(existingGhost.id);
        if (prev) return { status: prev.status, referral: prev, duplicate: true }; }
      const ghost = this.registerUser({ telegramId: ghostId, firstName: 'Indicação admin', origin: 'admin_referral' }).user;
      const r = this.db.prepare("INSERT INTO referrals(referrer_id,referred_id,status,channel_joined_at) VALUES(?,?,'pending_channel',datetime('now'))").run(userId, ghost.id);
      const res = this.creditReferralIfBudget(Number(r.lastInsertRowid));
      this.audit('admin.referral_added', 'user', userId, res.status);
      return res;
    });
  }
  adminUsers(q = '') {
    const like = `%${String(q).replace(/[!%_]/g, c => '!' + c)}%`;
    return this.db.prepare(`SELECT u.id,u.telegram_id,u.username,u.first_name,u.last_name,u.language_code,u.level,u.referral_code,u.status,u.cpf_last4,u.risk_score,u.verified_at,u.created_at,u.last_activity_at,u.group_member_status,u.group_last_checked_at,u.identity_full_name,u.identity_birth_date,u.receita_check_status,u.receita_checked_at,u.receita_check_note,
      w.available_cents,w.pending_cents,w.blocked_cents,w.promo_cents,w.deposit_cents,w.total_deposits_cents,w.total_rewards_cents,w.total_withdrawn_cents
      FROM users u JOIN wallets w ON w.user_id=u.id
      WHERE u.telegram_id NOT LIKE 'admin-ref-%' AND (u.username LIKE ? ESCAPE '!' OR u.first_name LIKE ? ESCAPE '!' OR u.telegram_id LIKE ? ESCAPE '!' OR u.cpf_last4 LIKE ? ESCAPE '!' OR u.identity_full_name LIKE ? ESCAPE '!')
      ORDER BY u.id DESC LIMIT 200`).all(like, like, like, like, like);
  }
  adminWithdrawals() {
    const rows = this.db.prepare(`SELECT w.*,u.username,u.first_name,u.telegram_id,u.level,u.risk_score AS user_risk,u.group_member_status,u.group_last_checked_at,u.verified_at,u.identity_full_name,u.identity_birth_date,u.receita_check_status,u.receita_checked_at,u.receita_check_note,
      (SELECT COUNT(*) FROM referrals r WHERE r.referrer_id=u.id AND r.status='validated') valid_referrals
      FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 200`).all();
    return rows; // sem N+1: allowance por linha custava 1 query/saque no Postgres
  }
  adminReferrals() {
    return this.db.prepare(`SELECT r.*,a.username referrer_username,b.username referred_username
      FROM referrals r JOIN users a ON a.id=r.referrer_id JOIN users b ON b.id=r.referred_id
      ORDER BY r.id DESC LIMIT 200`).all();
  }
  setUserStatus(userId, status, note = '') {
    if (!['active','suspended','blocked'].includes(status)) throw new Error('Status inválido');
    if (!this.userById(userId)) throw new Error('Usuário não encontrado');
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
  referralCap(userId) { const u=this.userById(userId); return (LEVELS.find(l=>l.name===(u?.level||'Bronze'))||LEVELS[0]).referral_cap; }
  validReferralCount(userId) {
    return this.db.prepare("SELECT COUNT(*) c FROM referrals WHERE referrer_id=? AND status='validated'").get(userId).c;
  }
  levelInfo(userId) {
    const user = this.userById(userId);
    const current = LEVELS.find(l => l.name === (user?.level || 'Bronze')) || LEVELS[0];
    const idx = LEVELS.indexOf(current);
    const next = LEVELS[idx + 1] || null;
    const valid = this.validReferralCount(userId);
    const capPending = this.db.prepare("SELECT COUNT(*) c FROM referrals WHERE referrer_id=? AND status='pending_budget' AND invalid_reason='limite de indicações do nível'").get(userId).c;
    const eligible = valid + capPending;
    const pending = this.db.prepare("SELECT * FROM level_requests WHERE user_id=? AND status IN ('pending','review') ORDER BY id DESC").get(userId) || null;
    return { current: current.name, reward_cents: this.levelRewardCents(userId), valid_referrals: valid, eligible_referrals: eligible, referral_cap: current.referral_cap, referrals_remaining: Math.max(0,current.referral_cap-valid),
      next: next ? { name: next.name, min: next.min, reward_cents: next.reward_cents, remaining: Math.max(0, next.min - eligible) } : null,
      pending_request: pending, levels: LEVELS, withdrawal_allowance: this.withdrawalAllowance(userId) };
  }
  // Botão "Subir de nível": cria a solicitação p/ o painel só quando os
  // requisitos estão cumpridos; nunca duplica solicitação pendente.
  requestLevelUpgrade(userId) {
    const user = this.userById(userId);
    if (!user) throw new Error('Usuário não encontrado');
    if (user.status !== 'active') throw new Error('Conta bloqueada pelo administrador');
    let info = this.levelInfo(userId);
    if (!info.next) return { status: 'max_level', request: null, info };
    if (info.pending_request) return { status: 'pending', request: info.pending_request, info };
    if (info.eligible_referrals < info.next.min)
      return { status: 'not_eligible', request: null, info, remaining: info.next.min - info.eligible_referrals };
    const request = this.checkLevelEligibility(userId);
    info = this.levelInfo(userId);
    return { status: request ? 'created' : 'pending', request: request || info.pending_request, info };
  }
  checkLevelEligibility(userId) {
    const info = this.levelInfo(userId);
    if (!info.next || info.eligible_referrals < info.next.min || info.pending_request) return null;
    const r = this.db.prepare('INSERT INTO level_requests(user_id,from_level,to_level,valid_referrals) VALUES(?,?,?,?)')
      .run(userId, info.current, info.next.name, info.eligible_referrals);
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
        const currentLevel = this.userById(req.user_id)?.level || 'Bronze';
        if (currentLevel !== req.from_level) throw new Error(`Nível atual (${currentLevel}) não corresponde à solicitação (${req.from_level} → ${req.to_level}); solicitação desatualizada`);
        this.db.prepare("UPDATE level_requests SET status='approved',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.db.prepare('UPDATE users SET level=? WHERE id=?').run(req.to_level, req.user_id);
        for (const r of this.db.prepare("SELECT id FROM referrals WHERE referrer_id=? AND status='pending_budget' AND invalid_reason='limite de indicações do nível' ORDER BY id").all(req.user_id)) this.creditReferralIfBudget(r.id);
        this.notify(req.user_id, 'level_approved', `Parabéns! Seu nível ${req.to_level} foi aprovado manualmente e liberou mais uma faixa de saque de ${brl(WITHDRAW_BAND_CENTS)}.`);
      } else if (decision === 'reject') {
        if (!note) throw new Error('Rejeitar evolução exige justificativa');
        this.db.prepare("UPDATE level_requests SET status='rejected',admin_note=?,decided_at=datetime('now') WHERE id=?").run(note, id);
        this.notify(req.user_id, 'level_rejected', `Sua evolução para ${req.to_level} não foi aprovada: ${escHtml(String(note).slice(0, 300))}`);
      } else if (decision === 'review') {
        this.db.prepare("UPDATE level_requests SET status='review',admin_note=? WHERE id=?").run(note, id);
        this.notify(req.user_id, 'level_review', `Sua evolução para ${req.to_level} está em revisão pelo administrador.${note ? ' ' + escHtml(String(note).slice(0, 300)) : ''}`);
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
    const target = this.userById(userId);
    if (!target) throw new Error('Usuário não encontrado');
    if (target.status !== 'active') throw new Error('Conta suspensa/bloqueada');
    return tx(this.db, () => {
      const key = idempotencyKey || `promo:${userId}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
      if (this.db.prepare('SELECT id FROM wallet_transactions WHERE idempotency_key=?').get(key)) return { status: 'duplicate' };
      if (type !== 'promo') throw new Error('Tipo de crédito promocional inválido'); const bucket = 'promo';
      this.db.prepare(`UPDATE wallets SET ${bucket}_cents=${bucket}_cents+?, total_promo_cents=total_promo_cents+? WHERE user_id=?`).run(amount, amount, userId);
      this.ledger(userId, type, bucket, amount, 'promo', null, key, description);
      this.notify(userId, type, `${escHtml(String(description).slice(0, 200))}: ${brl(amount)} em saldo promocional (não sacável).`);
      return { status: 'credited', amount_cents: amount, bucket };
    });
  }

  // ---------- Notificações ----------
  notify(userId, type, text, opts = {}) {
    try {
      const info = this.db.prepare('INSERT INTO notifications(user_id,type,text) VALUES(?,?,?)').run(userId, type, text);
      const row = this.db.prepare('SELECT * FROM notifications WHERE id=?').get(Number(info.lastInsertRowid));
      if (this.notifier && userId) {
        const user = this.userById(userId);
        if (user) Promise.resolve().then(() => this.notifier(user.telegram_id, text, opts))
          .then(() => this.db.prepare("UPDATE notifications SET status='sent',sent_at=datetime('now') WHERE id=?").run(row.id))
          .catch(e => this.db.prepare("UPDATE notifications SET status='failed',detail=? WHERE id=?").run(String(e.message || e).slice(0, 500), row.id))
          .catch(() => {}); // falha ao gravar status não vira unhandled rejection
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
      user: { ...user, cpf_hash: undefined }, wallet: this.wallet(userId), level: this.levelInfo(userId), withdrawal_allowance: this.withdrawalAllowance(userId), group_checks: q('SELECT * FROM group_membership_checks WHERE user_id=? ORDER BY id DESC LIMIT 20', userId),
      referrals: q(`SELECT r.*,b.username referred_username FROM referrals r JOIN users b ON b.id=r.referred_id WHERE r.referrer_id=? ORDER BY r.id DESC LIMIT 100`, userId),
      referred_by_user: user.referred_by ? { ...this.userById(user.referred_by), cpf_hash: undefined } : null,
      transactions: this.history(userId, 100),
      deposits: q('SELECT id,user_id,amount_cents,status,provider,provider_payment_id,ticket_url,created_at,paid_at FROM deposits WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      withdrawals: q('SELECT * FROM withdrawals WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      missions: q(`SELECT mc.*,m.title FROM mission_completions mc JOIN missions m ON m.id=mc.mission_id WHERE mc.user_id=? ORDER BY mc.id DESC`, userId),
      fraud_alerts: q('SELECT * FROM fraud_alerts WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      notifications: q('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 50', userId),
      level_requests: q('SELECT * FROM level_requests WHERE user_id=? ORDER BY id DESC', userId)
    };
  }

  // ---------- Missões e campanhas ----------
  // Sem loja/e-commerce: tabelas históricas permanecem no SQLite só para preservar
  // dados antigos, sem métodos, rotas ou menus de venda.
  seedDefaultMissions() {
    const stmt = this.db.prepare(`INSERT OR IGNORE INTO missions
      (title,description,reward_cents,period,goal_type,goal_target,level,seed_key,active)
      VALUES(?,?,?,'special',?,?,?,?,1)`);
    for (const m of DEFAULT_MISSIONS) stmt.run(m.title, m.description, m.reward_cents, m.goal_type, m.goal_target, m.level, m.seed_key);
    this.db.prepare("UPDATE missions SET title=?,description=?,goal_type=?,goal_target=? WHERE seed_key='default:bronze:1'").run('Faça seu primeiro depósito','Deposite R$ 10,00 via Pix confirmado para concluir esta missão e liberar a próxima.','deposit',1000);
    this.db.prepare("UPDATE missions SET title=?,description=?,goal_type='deposit',goal_target=? WHERE seed_key='default:prata:1'").run('Depósito Prata','Tenha R$ 15,00 em depósitos Pix confirmados acumulados para concluir esta missão.',1500);
    this.db.prepare("UPDATE missions SET title=?,description=?,goal_type='deposit',goal_target=? WHERE seed_key='default:ouro:1'").run('Depósito Ouro','Tenha R$ 20,00 em depósitos Pix confirmados acumulados para concluir esta missão.',2000);
    this.db.prepare("UPDATE missions SET title=?,description=?,goal_type='deposit',goal_target=? WHERE seed_key='default:diamante:1'").run('Depósito Diamante','Tenha R$ 30,00 em depósitos Pix confirmados acumulados para concluir esta missão.',3000);
    this.db.prepare("UPDATE missions SET title=?,description=?,goal_type='deposit',goal_target=? WHERE seed_key='default:elite:1'").run('Depósito Elite','Tenha R$ 45,00 em depósitos Pix confirmados acumulados para concluir esta missão.',4500);
    this.db.prepare("UPDATE missions SET title=?,description=?,reward_cents=?,goal_type=?,goal_target=? WHERE seed_key='default:bronze:3'").run('Entre no grupo oficial','Entre no grupo oficial pelo link do bot e confirme a participação para ganhar R$ 0,10.',10,'group',1);
    for (const [k,t,d] of [['default:prata:4','Missão de comunidade','Participe de uma campanha oficial da comunidade.'],['default:ouro:4','Desafio especial','Conclua uma campanha oficial.'],['default:diamante:4','Desafio Diamante','Conclua uma missão especial.'],['default:elite:4','Desafio Elite','Conclua uma campanha especial.']]) this.db.prepare('UPDATE missions SET title=?,description=? WHERE seed_key=?').run(t,d,k);
    return this.db.prepare('SELECT COUNT(*) c FROM missions WHERE seed_key IS NOT NULL').get().c;
  }
  upsertMission(m) {
    if (!m.title || String(m.title).length > 120) throw new Error('Título da missão obrigatório (máx. 120 caracteres)');
    if (m.description && String(m.description).length > 500) throw new Error('Descrição da missão muito longa');
    if (m.image_url && !/^https:\/\/[^\s]+$/.test(String(m.image_url))) throw new Error('URL de imagem inválida (https)');
    if (m.period && !['daily','weekly','monthly','special'].includes(m.period)) throw new Error('Período da missão inválido');
    const reward = Number(m.reward_cents) || 0;
    if (!Number.isInteger(reward) || reward < 0) throw new Error('Recompensa da missão inválida');
    if (m.goal_target !== undefined && (!Number.isInteger(Number(m.goal_target)) || Number(m.goal_target) < 1)) throw new Error('Meta da missão inválida');
    for (const k of ['starts_at','ends_at']) if (m[k] && Number.isNaN(Date.parse(m[k]))) throw new Error('Data da missão inválida');
    if (reward > 0) this.assertCreditCap(reward);
    const level = LEVELS.some(l => l.name === m.level) ? m.level : 'Bronze';
    const goalTypes = ['referrals','deposit','profile','explore','share_link','active_days','campaign_manual','group'];
    const goalType = goalTypes.includes(m.goal_type) ? m.goal_type : 'referrals';
    const vals = [m.title, m.description || null, reward, m.period || 'special', goalType,
      Math.max(1, Number(m.goal_target) || 1), m.starts_at || null, m.ends_at || null, m.image_url || null,
      m.active === 0 || m.active === false ? 0 : 1, level];
    let id = m.id;
    if (id) this.db.prepare('UPDATE missions SET title=?,description=?,reward_cents=?,period=?,goal_type=?,goal_target=?,starts_at=?,ends_at=?,image_url=?,active=?,level=? WHERE id=?').run(...vals, id);
    else id = Number(this.db.prepare('INSERT INTO missions(title,description,reward_cents,period,goal_type,goal_target,starts_at,ends_at,image_url,active,level) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    this.audit('mission.upsert', 'mission', id, `${level}: ${m.title}`);
    return this.db.prepare('SELECT * FROM missions WHERE id=?').get(id);
  }
  listMissions(userId = null) {
    const order = LEVELS.map((l,i)=>`WHEN '${l.name}' THEN ${i}`).join(' ');
    const rows = this.db.prepare(`SELECT * FROM missions ORDER BY active DESC,CASE level ${order} ELSE 99 END,id`).all();
    if (!userId) return rows;
    const userLevelIdx = Math.max(0, LEVELS.findIndex(l => l.name === (this.userById(userId)?.level || 'Bronze')));
    // Batch: 1 query de concluídas + agregados 1x (antes: ~2 queries/missão,
    // cada uma um round-trip bloqueante ao Postgres).
    const done = new Set(this.db.prepare('SELECT mission_id FROM mission_completions WHERE user_id=?').all(userId).map(r => r.mission_id));
    const ctx = this.missionContext(userId, done);
    return rows.map(m => ({ ...m, progress: this.missionProgress(userId, m, ctx),
      unlocked: LEVELS.findIndex(l => l.name === m.level) <= userLevelIdx,
      completed: done.has(m.id) }));
  }
  missionContext(userId, done = null) {
    const one = sql => this.db.prepare(sql).get(userId).c;
    const user = this.userById(userId);
    return { done,
      depositSum: this.db.prepare("SELECT COALESCE(SUM(amount_cents),0) c FROM deposits WHERE user_id=? AND status='paid'").get(userId).c,
      depositCount: one("SELECT COUNT(*) c FROM deposits WHERE user_id=? AND status='paid'"),
      verified: user?.verified_at ? 1 : 0,
      group: ['member','administrator','creator'].includes(user?.group_member_status) ? 1 : 0,
      explore: one(`SELECT COUNT(DISTINCT type) c FROM user_events WHERE user_id=?
        AND type IN ('profile','referrals','wallet','level','missions','ranking','history','group')`),
      shareLink: one("SELECT COUNT(*) c FROM user_events WHERE user_id=? AND type IN ('share_link','referrals')"),
      activeDays: one('SELECT COUNT(*) c FROM user_activity_days WHERE user_id=?'),
      validReferrals: this.validReferralCount(userId) };
  }
  missionProgress(userId, mission, ctx = null) {
    const c = ctx || this.missionContext(userId);
    switch (mission.goal_type) {
      case 'deposit': return mission.goal_target > 1 ? c.depositSum : c.depositCount;
      case 'profile': return c.verified;
      case 'group': return c.group;
      case 'explore': return c.explore;
      case 'share_link': return c.shareLink;
      case 'active_days': return c.activeDays;
      case 'campaign_manual': return (c.done ? c.done.has(mission.id)
        : Boolean(this.db.prepare('SELECT id FROM mission_completions WHERE mission_id=? AND user_id=?').get(mission.id, userId))) ? mission.goal_target : 0;
      case 'referrals': default: return c.validReferrals;
    }
  }
  claimMission(userId, missionId) {
    return tx(this.db, () => {
      const m = this.db.prepare('SELECT * FROM missions WHERE id=? AND active=1').get(missionId);
      if (!m) throw new Error('Missão não encontrada ou inativa');
      if (this.userById(userId)?.status !== 'active') throw new Error('Conta suspensa/bloqueada');
      const userIdx = Math.max(0, LEVELS.findIndex(l => l.name === (this.userById(userId)?.level || 'Bronze')));
      if (LEVELS.findIndex(l => l.name === m.level) > userIdx) throw new Error(`Missão do nível ${m.level}; seu nível atual ainda não a libera`);
      const now = new Date().toISOString();
      if (m.starts_at && now < m.starts_at) throw new Error('Missão ainda não começou');
      if (m.ends_at && now > m.ends_at) throw new Error('Missão encerrada');
      if (m.goal_type === 'campaign_manual' &&
          !this.db.prepare('SELECT id FROM mission_completions WHERE mission_id=? AND user_id=?').get(missionId, userId))
        throw new Error('Missão de campanha aguardando confirmação');
      if (m.level === 'Bronze' && m.seed_key && m.seed_key !== 'default:bronze:1') { const dep = this.db.prepare("SELECT id FROM missions WHERE seed_key='default:bronze:1'").get(); if (dep && !this.db.prepare('SELECT id FROM mission_completions WHERE mission_id=? AND user_id=?').get(dep.id, userId)) throw new Error('Conclua primeiro a missão de depósito de R$ 10,00 para liberar a próxima missão'); }
      if (this.missionProgress(userId, m) < m.goal_target) throw new Error('Meta da missão ainda não atingida');
      if (m.reward_cents > 0) this.assertCreditCap(m.reward_cents);
      if (m.goal_type === 'group' && m.reward_cents > 0 && this.campaignAvailableCents() < m.reward_cents)
        throw new Error('Recompensa aguardando orçamento de campanha reservado pelo administrador');
      const info = this.db.prepare('INSERT OR IGNORE INTO mission_completions(mission_id,user_id,reward_cents) VALUES(?,?,?)').run(missionId, userId, m.reward_cents);
      if (!info.changes) return { status: 'already_completed' };
      if (m.reward_cents > 0) {
        if (m.goal_type === 'group') { this.db.prepare('UPDATE wallets SET available_cents=available_cents+?,total_rewards_cents=total_rewards_cents+? WHERE user_id=?').run(m.reward_cents, m.reward_cents, userId); this.ledger(userId, 'mission_reward', 'available', m.reward_cents, 'mission', missionId, `mission:${missionId}:${userId}`, `Missão concluída: ${m.title}`); } else { this.db.prepare('UPDATE wallets SET promo_cents=promo_cents+?,total_promo_cents=total_promo_cents+? WHERE user_id=?').run(m.reward_cents, m.reward_cents, userId); this.ledger(userId, 'mission_reward', 'promo', m.reward_cents, 'mission', missionId, `mission:${missionId}:${userId}`, `Missão concluída: ${m.title} (saldo promocional)`); }
      }
      this.notify(userId, 'mission_completed', `Missão concluída: ${escHtml(m.title)}${m.reward_cents ? ` • ${brl(m.reward_cents)} ${m.goal_type === 'group' ? 'disponível' : 'promocional'}` : ''}.`);
      return { status: 'completed', mission: m };
    });
  }
  completeMissionManually(userId, missionId, note = '') {
    return tx(this.db, () => {
      const m = this.db.prepare('SELECT * FROM missions WHERE id=?').get(missionId);
      if (!m) throw new Error('Missão não encontrada');
      if (!m.active) throw new Error('Missão inativa');
      const target = this.userById(userId);
      if (!target) throw new Error('Usuário não encontrado');
      if (target.status !== 'active') throw new Error('Conta suspensa/bloqueada');
      if (m.goal_type === 'group' && m.reward_cents > 0 && this.campaignAvailableCents() < m.reward_cents)
        throw new Error('Recompensa aguardando orçamento de campanha reservado pelo administrador');
      const info = this.db.prepare('INSERT OR IGNORE INTO mission_completions(mission_id,user_id,reward_cents) VALUES(?,?,?)').run(missionId, userId, m.reward_cents);
      if (info.changes && m.reward_cents > 0) {
        this.assertCreditCap(m.reward_cents);
        if (m.goal_type === 'group') { this.db.prepare('UPDATE wallets SET available_cents=available_cents+?,total_rewards_cents=total_rewards_cents+? WHERE user_id=?').run(m.reward_cents, m.reward_cents, userId); this.ledger(userId, 'mission_reward', 'available', m.reward_cents, 'mission', missionId, `mission:${missionId}:${userId}`, `Missão validada pelo administrador: ${m.title}`); }
        else { this.db.prepare('UPDATE wallets SET promo_cents=promo_cents+?,total_promo_cents=total_promo_cents+? WHERE user_id=?').run(m.reward_cents, m.reward_cents, userId); this.ledger(userId, 'mission_reward', 'promo', m.reward_cents, 'mission', missionId, `mission:${missionId}:${userId}`, `Missão validada pelo administrador: ${m.title}`); }
      }
      this.audit('mission.manual_complete', 'mission', missionId, `user=${userId} ${note}`);
      if (info.changes) this.notify(userId, 'mission_completed', `Missão concluída: ${escHtml(m.title)}.`);
      return { status: info.changes ? 'completed' : 'already_completed', mission: m };
    });
  }
  upsertCampaign(c) {
    if (!c.title || String(c.title).length > 120) throw new Error('Título da campanha obrigatório (máx. 120 caracteres)');
    if (c.description && String(c.description).length > 500) throw new Error('Descrição da campanha muito longa');
    if (c.budget_cents !== undefined && (!Number.isInteger(Number(c.budget_cents)) || Number(c.budget_cents) < 0 || Number(c.budget_cents) > 10000000)) throw new Error('Orçamento da campanha inválido');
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
module.exports = { Domain, validateCpf, detectPixKey, brl, LEVELS, DEFAULT_MISSIONS, WITHDRAW_BAND_CENTS };
