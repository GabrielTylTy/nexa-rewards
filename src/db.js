'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function openDatabase(filename) {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT NOT NULL UNIQUE,
    username TEXT, first_name TEXT,
    referral_code TEXT NOT NULL UNIQUE,
    referred_by INTEGER REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended','blocked')),
    cpf_hash TEXT, cpf_last4 TEXT, pix_key TEXT, pix_key_type TEXT,
    verified_at TEXT, risk_score INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_users_cpf_hash ON users(cpf_hash);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_cpf_hash_unique ON users(cpf_hash) WHERE cpf_hash IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_users_pix_key ON users(pix_key);
  CREATE TABLE IF NOT EXISTS wallets (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    available_cents INTEGER NOT NULL DEFAULT 0 CHECK(available_cents>=0),
    pending_cents INTEGER NOT NULL DEFAULT 0 CHECK(pending_cents>=0),
    blocked_cents INTEGER NOT NULL DEFAULT 0 CHECK(blocked_cents>=0),
    deposit_cents INTEGER NOT NULL DEFAULT 0 CHECK(deposit_cents>=0),
    total_rewards_cents INTEGER NOT NULL DEFAULT 0,
    total_deposits_cents INTEGER NOT NULL DEFAULT 0,
    total_withdrawn_cents INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS referrals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    referrer_id INTEGER NOT NULL REFERENCES users(id),
    referred_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'pending_channel'
      CHECK(status IN ('pending_channel','pending_budget','validated','invalid','reversed')),
    reward_cents INTEGER NOT NULL DEFAULT 0,
    channel_joined_at TEXT, validated_at TEXT, invalid_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_id,status);
  CREATE TABLE IF NOT EXISTS wallet_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    type TEXT NOT NULL, bucket TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    reference_type TEXT, reference_id TEXT,
    idempotency_key TEXT UNIQUE,
    description TEXT, status TEXT NOT NULL DEFAULT 'completed',
    available_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tx_user ON wallet_transactions(user_id,id DESC);
  CREATE TABLE IF NOT EXISTS deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
    status TEXT NOT NULL DEFAULT 'awaiting_configuration',
    provider TEXT NOT NULL DEFAULT 'mercadopago',
    provider_payment_id TEXT UNIQUE, qr_code TEXT, qr_code_base64 TEXT, ticket_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
    cpf_last4 TEXT, pix_key TEXT NOT NULL, pix_key_type TEXT,
    status TEXT NOT NULL DEFAULT 'pending_manual'
      CHECK(status IN ('pending_manual','approved_pending_payout','paid','rejected')),
    risk_score INTEGER NOT NULL DEFAULT 0,
    admin_note TEXT, payout_reference TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), decided_at TEXT, paid_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status,id DESC);
  CREATE TABLE IF NOT EXISTS payment_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL, event_key TEXT NOT NULL UNIQUE,
    provider_payment_id TEXT, payload_json TEXT NOT NULL,
    processed_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS payout_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    withdrawal_id INTEGER NOT NULL REFERENCES withdrawals(id),
    provider TEXT NOT NULL DEFAULT 'mercadopago', provider_payout_id TEXT,
    status TEXT NOT NULL, detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS fraud_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id), type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium', detail TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS missions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
    reward_cents INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `);
  // ---- Expansão plataforma (migração aditiva, preserva dados existentes) ----
  const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name);
  const addCol = (t, name, ddl) => { if (!cols(t).includes(name)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${name} ${ddl}`); };
  addCol('users','last_name','TEXT'); addCol('users','language_code','TEXT');
  addCol('users','photo_url','TEXT'); addCol('users','level',"TEXT NOT NULL DEFAULT 'Bronze'");
  addCol('users','last_activity_at','TEXT'); addCol('users','origin','TEXT');
  addCol('users','admin_note','TEXT');
  addCol('wallets','promo_cents','INTEGER NOT NULL DEFAULT 0');
  addCol('wallets','cashback_cents','INTEGER NOT NULL DEFAULT 0');
  addCol('wallets','store_credit_cents','INTEGER NOT NULL DEFAULT 0');
  addCol('wallets','total_promo_cents','INTEGER NOT NULL DEFAULT 0');
  addCol('withdrawals','holder_name','TEXT');
  addCol('withdrawals','fee_cents','INTEGER NOT NULL DEFAULT 0');
  addCol('withdrawals','net_amount_cents','INTEGER');
  addCol('missions','description','TEXT'); addCol('missions','period',"TEXT NOT NULL DEFAULT 'special'");
  addCol('missions','goal_type',"TEXT NOT NULL DEFAULT 'referrals'");
  addCol('missions','goal_target','INTEGER NOT NULL DEFAULT 1');
  addCol('missions','starts_at','TEXT'); addCol('missions','ends_at','TEXT');
  addCol('missions','image_url','TEXT');
  addCol('missions','level',"TEXT NOT NULL DEFAULT 'Bronze'");
  addCol('missions','seed_key','TEXT');
  addCol('users','group_member_status','TEXT');
  addCol('users','group_last_checked_at','TEXT');
  // Verificação manual de identidade (conferência Receita pelo admin antes do saque)
  addCol('users','identity_full_name','TEXT');
  addCol('users','identity_birth_date','TEXT');
  addCol('users','receita_check_status',"TEXT NOT NULL DEFAULT 'pendente'");
  addCol('users','receita_checked_at','TEXT');
  addCol('users','receita_check_note','TEXT');
  // Amplia status de saque reconstruindo a tabela só se o CHECK antigo existir.
  const wsql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='withdrawals'").get()?.sql || '';
  if (!wsql.includes('payment_processing')) {
    db.exec(`PRAGMA foreign_keys=OFF;
    CREATE TABLE withdrawals_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
      cpf_last4 TEXT, pix_key TEXT NOT NULL, pix_key_type TEXT, holder_name TEXT, fee_cents INTEGER NOT NULL DEFAULT 0, net_amount_cents INTEGER,
      status TEXT NOT NULL DEFAULT 'pending_manual'
        CHECK(status IN ('pending_manual','in_analysis','approved_pending_payout','payment_processing','paid','rejected','payment_failed')),
      risk_score INTEGER NOT NULL DEFAULT 0,
      admin_note TEXT, payout_reference TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), decided_at TEXT, paid_at TEXT
    );
    INSERT INTO withdrawals_new(id,user_id,amount_cents,cpf_last4,pix_key,pix_key_type,holder_name,fee_cents,net_amount_cents,status,risk_score,admin_note,payout_reference,created_at,decided_at,paid_at)
      SELECT id,user_id,amount_cents,cpf_last4,pix_key,pix_key_type,holder_name,fee_cents,net_amount_cents,status,risk_score,admin_note,payout_reference,created_at,decided_at,paid_at FROM withdrawals;
    DROP TABLE withdrawals; ALTER TABLE withdrawals_new RENAME TO withdrawals;
    CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status,id DESC);
    PRAGMA foreign_keys=ON;`);
  }
  db.exec(`
  CREATE TABLE IF NOT EXISTS level_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    from_level TEXT NOT NULL, to_level TEXT NOT NULL,
    valid_referrals INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','review')),
    admin_note TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), decided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_level_requests_status ON level_requests(status,id DESC);
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER REFERENCES categories(id),
    name TEXT NOT NULL, description TEXT, image_url TEXT,
    price_cents INTEGER NOT NULL CHECK(price_cents>=0),
    stock INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'physical' CHECK(kind IN ('physical','digital')),
    digital_content TEXT, featured INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS cart_items (
    user_id INTEGER NOT NULL REFERENCES users(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity>0),
    PRIMARY KEY(user_id,product_id)
  );
  CREATE TABLE IF NOT EXISTS coupons (
    id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE,
    discount_percent INTEGER NOT NULL DEFAULT 0, discount_cents INTEGER NOT NULL DEFAULT 0,
    min_order_cents INTEGER NOT NULL DEFAULT 0, max_uses INTEGER, used_count INTEGER NOT NULL DEFAULT 0,
    starts_at TEXT, ends_at TEXT, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'awaiting_payment'
      CHECK(status IN ('awaiting_payment','paid','preparing','shipped','completed','cancelled','refunded')),
    subtotal_cents INTEGER NOT NULL DEFAULT 0, discount_cents INTEGER NOT NULL DEFAULT 0,
    shipping_cents INTEGER NOT NULL DEFAULT 0, total_cents INTEGER NOT NULL DEFAULT 0,
    coupon_code TEXT, address TEXT, tracking_code TEXT,
    provider TEXT NOT NULL DEFAULT 'mercadopago', provider_payment_id TEXT UNIQUE,
    qr_code TEXT, qr_code_base64 TEXT, ticket_url TEXT,
    cashback_cents INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    product_id INTEGER REFERENCES products(id),
    name TEXT NOT NULL, price_cents INTEGER NOT NULL, quantity INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS coupon_redemptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    coupon_id INTEGER NOT NULL REFERENCES coupons(id),
    user_id INTEGER NOT NULL REFERENCES users(id), order_id INTEGER REFERENCES orders(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS cashback_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id), order_id INTEGER REFERENCES orders(id),
    amount_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'credited',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT,
    kind TEXT NOT NULL DEFAULT 'promo', budget_cents INTEGER NOT NULL DEFAULT 0,
    starts_at TEXT, ends_at TEXT, active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS mission_completions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mission_id INTEGER NOT NULL REFERENCES missions(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    reward_cents INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(mission_id,user_id)
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id), type TEXT NOT NULL, text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed','recorded')),
    detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id,id DESC);
  CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id,id DESC);
  CREATE INDEX IF NOT EXISTS idx_products_active ON products(active,category_id);
  -- Tabelas históricas de loja/pedidos acima são preservadas apenas para não apagar
  -- dados antigos; nenhuma rota/menu atual de e-commerce as utiliza.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_missions_seed_key ON missions(seed_key) WHERE seed_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS user_activity_days (
    user_id INTEGER NOT NULL REFERENCES users(id), day TEXT NOT NULL,
    PRIMARY KEY(user_id,day)
  );
  CREATE TABLE IF NOT EXISTS user_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_user_events_user_type ON user_events(user_id,type,id DESC);
  CREATE TABLE IF NOT EXISTS group_membership_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id), group_id TEXT, status TEXT,
    is_member INTEGER, error TEXT,
    checked_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_group_checks_user ON group_membership_checks(user_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_user ON withdrawals(user_id,status);
CREATE INDEX IF NOT EXISTS idx_deposits_user_status ON deposits(user_id,status);
CREATE INDEX IF NOT EXISTS idx_deposits_status_created ON deposits(status,created_at);
CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals(status);
CREATE INDEX IF NOT EXISTS idx_tx_type_bucket ON wallet_transactions(type,bucket,status);
CREATE INDEX IF NOT EXISTS idx_fraud_status ON fraud_alerts(status,id DESC);
  `);

}

const txDepth = new WeakMap();
function tx(db, fn) {
  // Reentrante: chamadas aninhadas participam da transação externa, sem
  // BEGIN dentro de BEGIN (erro no SQLite e no Postgres).
  if ((txDepth.get(db) || 0) > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  // Postgres: serializa transações financeiras entre instâncias (check-then-
  // update de saldo/saque/recompensa não corre em paralelo). SQLite já
  // serializa com BEGIN IMMEDIATE.
  if (db.kind === 'postgres') db.exec('SELECT pg_advisory_xact_lock(727272)');
  txDepth.set(db, 1);
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  finally { txDepth.delete(db); }
}

// Seleção de persistência: DATABASE_URL=postgres://... (Neon) usa Postgres
// externo persistente; sem ela, SQLite local (comportamento atual).
function openDatabaseFromEnv(env = process.env) {
  const url = String(env.DATABASE_URL || '').trim();
  if (url) {
    if (!/^postgres(ql)?:\/\//i.test(url))
      throw new Error('DATABASE_URL definida mas não é Postgres (postgres:// ou postgresql://)');
    return require('./postgres').openPostgresDatabase(url);
  }
  const filename = env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'indique-e-ganhe.sqlite');
  const db = openDatabase(filename);
  db.kind = 'sqlite';
  return db;
}
module.exports = { openDatabase, openDatabaseFromEnv, tx };
