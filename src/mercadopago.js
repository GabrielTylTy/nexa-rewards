'use strict';
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

/** Recebimentos Pix e payouts separados. Sem credencial/habilitação, nada é simulado. */
class MercadoPagoService {
  constructor(env = process.env, fetchFn = globalThis.fetch) {
    this.accessToken = env.MP_ACCESS_TOKEN || '';
    this.surrogateHelper = env.MP_SURROGATE_HELPER || '';
    this.webhookSecret = env.MP_WEBHOOK_SECRET || '';
    this.environment = env.MP_ENVIRONMENT || 'test';
    this.payoutsEnabled = String(env.MP_PAYOUTS_ENABLED || 'false') === 'true';
    // Assinatura Ed25519 exigida em produção pela Payouts API: chave privada
    // PEM (aceita \n escapado de env). A pública é enviada ao Mercado Pago.
    this.payoutPrivateKey = String(env.MP_PAYOUT_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    this.payoutNotificationUrl = env.MP_PAYOUT_NOTIFICATION_URL || '';
    this.fetch = fetchFn;
    this.base = 'https://api.mercadopago.com';
  }
  get configured() { return Boolean(this.accessToken || this.surrogateHelper); }
  async request(pathname, options = {}) {
    if (!this.configured) throw Object.assign(new Error('Mercado Pago não configurado'), { code: 'MP_NOT_CONFIGURED' });
    if (this.surrogateHelper) {
      const stdout = await new Promise((resolve, reject) => {
        execFile('python3', [this.surrogateHelper, pathname, options.method || 'GET', options.body || 'null', JSON.stringify(options.headers || {})], { timeout: 40000, maxBuffer: 1048576 }, (err, out, stderr) => err ? reject(new Error(String(stderr || err.message).slice(0,1000))) : resolve(out));
      });
      return JSON.parse(stdout);
    }
    const res = await this.fetch(this.base + pathname, {
      signal: AbortSignal.timeout(15000),
      ...options,
      headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json', ...(options.headers || {}) }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.message || `Mercado Pago HTTP ${res.status}`), { status: res.status, data });
    return data;
  }
  async createPixPayment({ depositId = null, amountCents, payerEmail, description, externalReference = null, idempotencyKey = null }) {
    const ref = externalReference || `deposit:${depositId}`;
    const body = {
      transaction_amount: amountCents / 100,
      description: description || `Depósito NEXA Rewards #${depositId}`,
      payment_method_id: 'pix',
      external_reference: ref,
      payer: { email: payerEmail || 'comprador@example.com' }
    };
    const data = await this.request('/v1/payments', {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'X-Idempotency-Key': idempotencyKey || ref.replace(':', '-') }
    });
    const td = data.point_of_interaction?.transaction_data || {};
    return { id: String(data.id), status: data.status, qr_code: td.qr_code || null,
      qr_code_base64: td.qr_code_base64 || null, ticket_url: td.ticket_url || null, raw: data };
  }
  async getPayment(id) { return this.request(`/v1/payments/${encodeURIComponent(id)}`); }

  /** Valida x-signature do Mercado Pago: manifest id:...;request-id:...;ts:...; */
  validateWebhookSignature({ signature, requestId, dataId }) {
    if (!this.webhookSecret || !signature || !dataId) return false;
    const parts = Object.fromEntries(String(signature).split(',').map(p => {
      const [k, ...v] = p.trim().split('='); return [k, v.join('=')];
    }));
    if (!parts.ts || !parts.v1) return false;
    const manifest = `id:${String(dataId).toLowerCase()};request-id:${requestId || ''};ts:${parts.ts};`;
    const expected = crypto.createHmac('sha256', this.webhookSecret).update(manifest).digest('hex');
    const a = Buffer.from(expected), b = Buffer.from(parts.v1);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * Payout Pix via Payouts API oficial: POST /v1/payouts (lote de 1 transação).
   * Só tenta com MP_PAYOUTS_ENABLED=true. Erro de permissão/habilitação vira
   * mensagem clara e o chamador mantém o saque aprovado p/ pagamento manual.
   * Idempotency-Key determinística por saque: retry nunca paga duas vezes.
   */
  async createPayout(withdrawal = null) {
    if (!this.payoutsEnabled || !this.configured) {
      throw Object.assign(new Error('Payouts do Mercado Pago não habilitados/configurados; saque permanece para pagamento manual após aprovação.'), { code: 'PAYOUTS_NOT_ENABLED' });
    }
    const w = withdrawal || {};
    const cpf = String(w.pix_key || '').replace(/\D/g, '');
    const netCents = Number(w.net_amount_cents ?? w.amount_cents);
    if (!w.id || String(w.pix_key_type || 'cpf').toLowerCase() !== 'cpf' || cpf.length !== 11 || !Number.isInteger(netCents) || netCents <= 0) {
      throw Object.assign(new Error('Saque sem chave Pix CPF válida ou valor líquido; permanece para pagamento manual.'), { code: 'PAYOUT_INVALID_WITHDRAWAL' });
    }
    const isProd = this.environment === 'production';
    if (isProd && !this.payoutPrivateKey) {
      throw Object.assign(new Error('Payout em produção exige assinatura Ed25519 (MP_PAYOUT_PRIVATE_KEY) registrada no Mercado Pago; saque permanece para pagamento manual.'), { code: 'PAYOUT_SIGNATURE_NOT_CONFIGURED' });
    }
    const ref = `nexa-withdrawal-${w.id}`;
    const body = {
      external_reference: ref,
      description: 'Saque NEXA Rewards',
      ...(this.payoutNotificationUrl ? { config: { notification_url: this.payoutNotificationUrl } } : {}),
      transactions: [{
        description: 'Saque NEXA Rewards',
        type: 'pix',
        pix: { type: 'CPF', chave: cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4') },
        amount: { currency: 'BRL', value: netCents / 100 },
        external_reference: ref
      }]
    };
    const bodyJson = JSON.stringify(body);
    const headers = {
      'X-Idempotency-Key': `nexa-payout-withdrawal-${w.id}`,
      'X-test-token': isProd ? 'false' : 'true',
      'X-enforce-signature': this.payoutPrivateKey ? 'true' : 'false'
    };
    if (this.payoutPrivateKey) {
      try {
        headers['X-signature'] = crypto.sign(null, Buffer.from(bodyJson), crypto.createPrivateKey(this.payoutPrivateKey)).toString('base64');
      } catch {
        throw Object.assign(new Error('MP_PAYOUT_PRIVATE_KEY inválida para assinatura do payout; saque permanece para pagamento manual.'), { code: 'PAYOUT_SIGNATURE_INVALID' });
      }
    }
    let data;
    try {
      data = await this.request('/v1/payouts', { method: 'POST', body: bodyJson, headers });
    } catch (e) {
      if ([401, 403].includes(e.status)) {
        throw Object.assign(new Error(`Mercado Pago recusou o payout (HTTP ${e.status}: conta/aplicação sem permissão de Payouts). Saque permanece aprovado para pagamento manual.`),
          { code: 'PAYOUT_PERMISSION_DENIED', status: e.status });
      }
      throw Object.assign(new Error(`Payout não iniciado (${e.message}); saque permanece aprovado para pagamento manual.`),
        { code: 'PAYOUT_REQUEST_FAILED', status: e.status || null });
    }
    const tx = Array.isArray(data.transactions) ? data.transactions[0] : null;
    let status = String(tx?.status || data.status || 'created');
    // 202 = aceito p/ processamento, não pago. Confere o lote uma vez:
    // success confirma; error devolve p/ manual; senão fica processing.
    if (data.id && !['approved', 'paid', 'completed', 'success'].includes(status)) {
      try {
        const batch = await this.request(`/v1/payouts/${encodeURIComponent(data.id)}`,
          { headers: { 'X-test-token': isProd ? 'false' : 'true' } });
        const s = batch.summary || {};
        if (Number(s.success?.items) > 0) status = 'completed';
        else if (Number(s.error?.items) > 0 || Number(s.canceled?.items) > 0) status = 'error';
        else status = String(batch.status || status);
      } catch { /* mantém status do POST */ }
    }
    return { id: data.id ? String(data.id) : null, transaction_id: tx?.id ? String(tx.id) : null, status, raw: data };
  }
}

/** Processa webhook de forma idempotente; só credita após consultar o pagamento. */
async function processMercadoPagoWebhook({ domain, mp, headers, body, query = {} }) {
  const dataId = String(body?.data?.id || query['data.id'] || query.id || '');
  const type = body?.type || body?.topic || query.type || query.topic || '';
  if (type && !String(type).includes('payment')) return { status: 'ignored', reason: 'not_payment' };
  if (!dataId) return { status: 'ignored', reason: 'missing_data_id' };
  const valid = mp.validateWebhookSignature({
    signature: headers['x-signature'], requestId: headers['x-request-id'], dataId
  });
  if (!valid) return { status: 'invalid_signature' };
  // Anti-replay: assinatura velha demais/futura não processa (confirmação é
  // idempotente, mas replay não pode ficar válido para sempre).
  const ts = Number(String(headers['x-signature']).match(/ts=([^,]+)/)?.[1]);
  const tsMs = ts > 1e12 ? ts : ts * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 7 * 24 * 3600e3) return { status: 'stale_signature' };
  const eventKey = `mercadopago:payment:${dataId}:${body?.action || type || 'notification'}`;
  // Payload minimizado: não guarda corpo inteiro do webhook (PII) no banco.
  const inserted = domain.db.prepare(`INSERT OR IGNORE INTO payment_events(provider,event_key,provider_payment_id,payload_json)
    VALUES('mercadopago',?,?,?)`).run(eventKey, dataId, JSON.stringify({ type: String(type), action: body?.action || null }));
  // Mesmo se o evento repetir, confirmDeposit é idempotente. Consultamos para não confiar só no payload.
  const payment = await mp.getPayment(dataId);
  let result = { status: payment.status };
  if (payment.status === 'approved') {
    const amount = Math.round(Number(payment.transaction_amount) * 100);
    const meta = { externalReference: payment.external_reference, currency: payment.currency_id, paymentMethodId: payment.payment_method_id };
    result = domain.confirmDepositByProviderPayment(dataId, amount, meta);
    if (result.status === 'deposit_not_found') {
      // Pagamento órfão (processo caiu entre criar no MP e vincular): recupera
      // pelo external_reference deposit:<id> se valor/referência baterem.
      const m = String(payment.external_reference || '').match(/^deposit:(\d+)$/);
      const dep = m && domain.db.prepare('SELECT * FROM deposits WHERE id=?').get(Number(m[1]));
      if (dep && !dep.provider_payment_id && dep.amount_cents === amount) {
        domain.attachDepositProvider(dep.id, dataId, null, null, null);
        result = domain.confirmDepositByProviderPayment(dataId, amount, meta);
      }
    }
  }
  domain.db.prepare("UPDATE payment_events SET processed_at=datetime('now') WHERE event_key=?").run(eventKey);
  return { ...result, duplicate_event: inserted.changes === 0, payment_status: payment.status };
}
module.exports = { MercadoPagoService, processMercadoPagoWebhook };
