'use strict';
const https = require('node:https');

/**
 * Depósito e saque Pix pela Efí.
 * Depósito: cobrança Pix PUT /v2/cob/{txid} (txid determinístico por
 * depósito = idempotente) + QR em GET /v2/loc/{id}/qrcode; confirmação só
 * após consultar GET /v2/cob/{txid} e ver CONCLUIDA (webhook/polling/Já
 * paguei apenas disparam a consulta, nunca creditam pelo payload).
 * Envio Pix Efí (saque automático após aprovação manual no painel).
 * OAuth client_credentials + mTLS (certificado PEM em base64 via env) em
 * todas as requisições, inclusive na de token. PUT /v2/gn/pix/{idEnvio} é
 * idempotente: idEnvio determinístico por saque, retry nunca paga 2x.
 * Só tenta com EFI_PAYOUTS_ENABLED=true; sem isso/erro, saque fica manual.
 */
class EfiService {
  constructor(env = process.env, transport = null) {
    this.clientId = env.EFI_CLIENT_ID || '';
    this.clientSecret = env.EFI_CLIENT_SECRET || '';
    this.certPemB64 = env.EFI_CERT_PEM || '';
    this.payerKey = String(env.EFI_PAYER_PIX_KEY || '').trim();
    this.environment = env.EFI_ENVIRONMENT || 'production';
    this.payoutsEnabled = String(env.EFI_PAYOUTS_ENABLED || 'false') === 'true';
    // Depósito ligado por padrão quando configurado; EFI_DEPOSITS_ENABLED=false desliga.
    this.depositsEnabled = String(env.EFI_DEPOSITS_ENABLED || 'true') !== 'false';
    this.depositExpirySeconds = Math.min(86400, Math.max(300, Number(env.EFI_DEPOSIT_EXPIRY_SECONDS) || 3600));
    this.base = this.environment === 'homologation' || this.environment === 'sandbox'
      ? 'https://pix-h.api.efipay.com.br' : 'https://pix.api.efipay.com.br';
    this.webhookUrl = env.EFI_WEBHOOK_URL || 'https://nexa-rewards.onrender.com/webhooks/efi';
    this.transport = transport; // injetável p/ testes: (url, opts) => {status, data}
    this._agent = null;
    this._token = null; // {value, expiresAt}
    this._webhookPromise = null; // registro do webhook: uma vez por processo
  }
  get configured() { return Boolean(this.clientId && this.clientSecret && this.certPemB64 && this.payerKey); }

  agent() {
    if (this._agent) return this._agent;
    let pem;
    try { pem = Buffer.from(this.certPemB64, 'base64').toString('utf8'); } catch { pem = ''; }
    const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
    const key = (pem.match(/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC )?PRIVATE KEY-----/) || [])[0];
    if (!certs.length || !key) {
      throw Object.assign(new Error('EFI_CERT_PEM inválido (esperado PEM com certificado + chave privada, em base64); saque permanece para pagamento manual.'),
        { code: 'EFI_CERT_INVALID' });
    }
    this._agent = new https.Agent({ cert: certs.join('\n'), key, keepAlive: true, timeout: 15000 });
    return this._agent;
  }

  async request(pathname, { method = 'GET', headers = {}, body = null } = {}) {
    const url = this.base + pathname;
    if (this.transport) return this.transport(url, { method, headers, body, agent: this.agent() });
    return new Promise((resolve, reject) => {
      const req = https.request(url, { method, agent: this.agent(), timeout: 15000,
        headers: { 'Content-Type': 'application/json', ...headers } }, res => {
        let raw = '';
        res.on('data', c => { raw += c; if (raw.length > 1048576) req.destroy(new Error('Resposta Efí muito grande')); });
        res.on('end', () => { let data = {}; try { data = raw ? JSON.parse(raw) : {}; } catch {}
          resolve({ status: res.statusCode, data }); });
      });
      req.on('timeout', () => req.destroy(new Error('Timeout na Efí')));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  async accessToken() {
    if (this._token && this._token.expiresAt > Date.now() + 30000) return this._token.value;
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const { status, data } = await this.request('/oauth/token', {
      method: 'POST', headers: { Authorization: `Basic ${basic}` },
      body: JSON.stringify({ grant_type: 'client_credentials' })
    });
    if (status >= 300 || !data.access_token) {
      throw Object.assign(new Error(`Efí recusou a autenticação OAuth (HTTP ${status}); confira EFI_CLIENT_ID/SECRET, certificado e escopo pix.send. Saque permanece aprovado para pagamento manual.`),
        { code: 'EFI_AUTH_FAILED', status });
    }
    this._token = { value: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    return this._token.value;
  }

  /**
   * A Efí recusa envio Pix se a chave pagadora não tiver webhook cadastrado
   * (HTTP 400). Registra PUT /v2/webhook/{chave} uma vez por processo, antes
   * do primeiro envio; falha não marca como registrado (retry tenta de novo).
   * x-skip-mtls-checking: o endpoint no Render não valida certificado cliente.
   */
  async ensureWebhook() {
    if (!this._webhookPromise) {
      this._webhookPromise = (async () => {
        const put = token => this.request(`/v2/webhook/${encodeURIComponent(this.payerKey)}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, 'x-skip-mtls-checking': 'true' },
          body: JSON.stringify({ webhookUrl: this.webhookUrl })
        });
        let res = await put(await this.accessToken());
        if (res.status === 401) { this._token = null; res = await put(await this.accessToken()); }
        if (res.status >= 300) {
          const detail = res.data?.mensagem || res.data?.message || res.data?.nome || '';
          throw Object.assign(new Error(`Efí recusou o cadastro do webhook da chave pagadora (HTTP ${res.status}${detail ? `: ${detail}` : ''}); confira o escopo webhook.write da aplicação. Saque permanece aprovado para pagamento manual.`),
            { code: 'EFI_WEBHOOK_FAILED', status: res.status });
        }
        return true;
      })().catch(e => { this._webhookPromise = null; throw e; });
    }
    return this._webhookPromise;
  }

  /** idEnvio determinístico (idempotência): mesmo saque = mesmo idEnvio. */
  static idEnvio(withdrawalId) { return `nexa${String(withdrawalId).padStart(20, '0')}`; }

  /**
   * Consulta o envio pelo idEnvio (polling de saque payment_processing).
   * REALIZADO -> completed; NAO_REALIZADO/REJEITADO/DEVOLVIDO -> error;
   * EM_PROCESSAMENTO -> processing; 404 -> not_found (envio nunca chegou
   * à Efí: mantém processing p/ admin tentar de novo, nunca marca pago).
   */
  async getPayout(withdrawalId) {
    if (!this.payoutsEnabled || !this.configured) {
      throw Object.assign(new Error('Envio Pix Efí não habilitado/configurado; consulta de saque não realizada.'),
        { code: 'EFI_NOT_ENABLED' });
    }
    const idEnvio = EfiService.idEnvio(withdrawalId);
    const get = token => this.request(`/v2/gn/pix/enviados/id-envio/${idEnvio}`,
      { headers: { Authorization: `Bearer ${token}` } });
    let res = await get(await this.accessToken());
    if (res.status === 401) { this._token = null; res = await get(await this.accessToken()); }
    if (res.status === 404) return { id: idEnvio, id_envio: idEnvio, status: 'not_found', raw: res.data || {} };
    if (res.status >= 300) {
      const detail = res.data?.mensagem || res.data?.message || res.data?.nome || '';
      throw Object.assign(new Error(`Efí recusou a consulta do envio Pix (HTTP ${res.status}${detail ? `: ${detail}` : ''}).`),
        { code: 'EFI_QUERY_FAILED', status: res.status });
    }
    const data = res.data || {};
    return { id: data.e2eId || data.endToEndId || idEnvio, id_envio: idEnvio, status: mapStatus(data.status), raw: data };
  }


  /** txid determinístico (26-35 alfanuméricos): mesmo depósito = mesma cobrança. */
  static txid(depositId) { return `nexadeposito${String(depositId).padStart(20, '0')}`; }

  async authed(method, pathname, body = null) {
    const call = token => this.request(pathname, { method,
      headers: { Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : null });
    let res = await call(await this.accessToken());
    if (res.status === 401) { this._token = null; res = await call(await this.accessToken()); }
    return res;
  }
  assertDeposits() {
    if (!this.depositsEnabled || !this.configured) {
      throw Object.assign(new Error('Depósito Pix Efí não habilitado/configurado (credenciais, certificado e EFI_PAYER_PIX_KEY); nenhuma cobrança foi gerada.'),
        { code: 'EFI_DEPOSITS_NOT_ENABLED' });
    }
  }

  /**
   * Cobrança Pix de depósito: PUT /v2/cob/{txid} na chave recebedora
   * (EFI_PAYER_PIX_KEY) + QR/copia-e-cola em GET /v2/loc/{id}/qrcode.
   * Exige escopos cob.write/cob.read na aplicação Efí.
   */
  async createPixCharge({ depositId, amountCents }) {
    this.assertDeposits();
    const amount = Number(amountCents);
    if (!depositId || !Number.isInteger(amount) || amount < 1000) {
      throw Object.assign(new Error('Depósito mínimo de R$ 10,00'), { code: 'EFI_DEPOSIT_INVALID' });
    }
    const txid = EfiService.txid(depositId);
    // Webhook na chave recebedora p/ notificação de Pix recebido; se falhar,
    // polling/Já paguei confirmam do mesmo jeito — não bloqueia a cobrança.
    try { await this.ensureWebhook(); } catch { /* confirmação por consulta */ }
    let res;
    try {
      res = await this.authed('PUT', `/v2/cob/${txid}`, {
        calendario: { expiracao: this.depositExpirySeconds },
        valor: { original: (amount / 100).toFixed(2) },
        chave: this.payerKey,
        solicitacaoPagador: `Depósito NEXA Rewards #${depositId}`,
        infoAdicionais: [{ nome: 'deposit_id', valor: String(depositId) }]
      });
    } catch (e) {
      if (e.code) throw e;
      throw Object.assign(new Error(`Cobrança Pix Efí não confirmada (${e.message}); nenhum valor foi cobrado.`),
        { code: 'EFI_CHARGE_REQUEST_FAILED' });
    }
    if (res.status >= 300) {
      const detail = res.data?.mensagem || res.data?.message || res.data?.nome || '';
      throw Object.assign(new Error(`Efí recusou a cobrança Pix (HTTP ${res.status}${detail ? `: ${detail}` : ''}); confira os escopos cob.write/cob.read da aplicação. Nenhum valor foi cobrado.`),
        { code: 'EFI_CHARGE_REJECTED', status: res.status });
    }
    const cob = res.data || {};
    let qrCode = cob.pixCopiaECola || null, qrBase64 = null;
    const locId = cob.loc?.id;
    if (locId) {
      try {
        const qr = await this.authed('GET', `/v2/loc/${encodeURIComponent(locId)}/qrcode`);
        if (qr.status < 300) {
          qrCode = qr.data?.qrcode || qrCode;
          qrBase64 = String(qr.data?.imagemQrcode || '').replace(/^data:image\/png;base64,/, '') || null;
        }
      } catch { /* sem imagem: copia-e-cola da cobrança ainda serve */ }
    }
    return { id: txid, txid, status: String(cob.status || 'ATIVA').toLowerCase(),
      qr_code: qrCode, qr_code_base64: qrBase64, ticket_url: null, raw: cob };
  }

  /** Consulta a cobrança: CONCLUIDA -> approved (único status que credita). */
  async getPixCharge(txid) {
    this.assertDeposits();
    if (!/^[A-Za-z0-9]{26,35}$/.test(String(txid || ''))) {
      throw Object.assign(new Error('txid Efí inválido'), { code: 'EFI_TXID_INVALID' });
    }
    const res = await this.authed('GET', `/v2/cob/${txid}`);
    if (res.status === 404) return { id: txid, txid, status: 'not_found', amount_cents: null, raw: res.data || {} };
    if (res.status >= 300) {
      const detail = res.data?.mensagem || res.data?.message || res.data?.nome || '';
      throw Object.assign(new Error(`Efí recusou a consulta da cobrança Pix (HTTP ${res.status}${detail ? `: ${detail}` : ''}).`),
        { code: 'EFI_CHARGE_QUERY_FAILED', status: res.status });
    }
    const cob = res.data || {};
    const pix = Array.isArray(cob.pix) ? cob.pix[0] : null;
    const paid = pix?.valor ?? cob.valor?.original;
    return { id: txid, txid,
      status: String(cob.status || '').toUpperCase() === 'CONCLUIDA' ? 'approved' : String(cob.status || 'ativa').toLowerCase(),
      amount_cents: paid != null ? Math.round(Number(paid) * 100) : null, raw: cob };
  }

  async createPayout(withdrawal = null) {
    if (!this.payoutsEnabled || !this.configured) {
      throw Object.assign(new Error('Envio Pix Efí não habilitado/configurado (EFI_PAYOUTS_ENABLED, credenciais, certificado e EFI_PAYER_PIX_KEY); saque permanece para pagamento manual após aprovação.'),
        { code: 'EFI_NOT_ENABLED' });
    }
    const w = withdrawal || {};
    const cpf = String(w.pix_key || '').replace(/\D/g, '');
    const netCents = Number(w.net_amount_cents ?? w.amount_cents);
    if (!w.id || String(w.pix_key_type || 'cpf').toLowerCase() !== 'cpf' || cpf.length !== 11 || !Number.isInteger(netCents) || netCents <= 0) {
      throw Object.assign(new Error('Saque sem chave Pix CPF válida ou valor líquido; permanece para pagamento manual.'), { code: 'PAYOUT_INVALID_WITHDRAWAL' });
    }
    const idEnvio = EfiService.idEnvio(w.id);
    const body = JSON.stringify({
      valor: (netCents / 100).toFixed(2),
      pagador: { chave: this.payerKey, infoPagador: `Saque NEXA Rewards #${w.id}` },
      favorecido: { chave: cpf }
    });
    let res;
    try {
      await this.ensureWebhook(); // sem webhook na chave, a Efí recusa o envio
      const token = await this.accessToken();
      res = await this.request(`/v2/gn/pix/${idEnvio}`, {
        method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body });
      if (res.status === 401) { this._token = null; // token expirado/revogado: 1 retry com token novo
        const t2 = await this.accessToken();
        res = await this.request(`/v2/gn/pix/${idEnvio}`, { method: 'PUT', headers: { Authorization: `Bearer ${t2}` }, body });
      }
    } catch (e) {
      if (e.code) throw e;
      // Falha de rede/5xx pode ter processado: NÃO gerar novo idEnvio. O saque
      // fica manual e um novo "Aprovar e Pagar" repete o mesmo idEnvio.
      throw Object.assign(new Error(`Envio Pix Efí não confirmado (${e.message}); saque permanece aprovado para pagamento manual e nova tentativa usa o mesmo idEnvio.`),
        { code: 'EFI_REQUEST_FAILED' });
    }
    if (res.status >= 300) {
      const detail = res.data?.mensagem || res.data?.message || res.data?.nome || '';
      throw Object.assign(new Error(`Efí recusou o envio Pix (HTTP ${res.status}${detail ? `: ${detail}` : ''}); saque permanece aprovado para pagamento manual.`),
        { code: 'EFI_PAYOUT_REJECTED', status: res.status });
    }
    let data = res.data || {};
    let status = mapStatus(data.status);
    // EM_PROCESSAMENTO não é pago: consulta uma vez pelo idEnvio.
    if (status === 'processing') {
      try {
        const q = await this.getPayout(w.id);
        if (q.status !== 'not_found') { data = { ...data, ...q.raw }; status = q.status; }
      } catch { /* mantém processing; polling/webhook conferem depois */ }
    }
    return { id: data.e2eId || data.endToEndId || idEnvio, id_envio: idEnvio, status, raw: data };
  }
}
function mapStatus(s) {
  const v = String(s || '').toUpperCase();
  if (v === 'REALIZADO') return 'completed';
  if (['NAO_REALIZADO', 'NÃO_REALIZADO', 'REJEITADO', 'DEVOLVIDO'].includes(v)) return 'error';
  return 'processing'; // EM_PROCESSAMENTO ou desconhecido: nunca marca pago
}
/**
 * Webhook Pix Efí: o payload NÃO credita nada. Para cada txid notificado,
 * consulta a cobrança na API (credenciais nossas) e só credita se estiver
 * CONCLUIDA com valor batendo — confirmDeposit é idempotente.
 */
async function processEfiWebhook({ domain, efi, body }) {
  const items = Array.isArray(body?.pix) ? body.pix : [];
  const results = [];
  for (const item of items.slice(0, 20)) {
    const txid = String(item?.txid || '');
    if (!/^[A-Za-z0-9]{26,35}$/.test(txid)) continue;
    const dep = domain.db.prepare('SELECT * FROM deposits WHERE provider_payment_id=?').get(txid);
    if (!dep || dep.provider !== 'efi') { results.push({ txid, status: 'deposit_not_found' }); continue; }
    try {
      const cob = await efi.getPixCharge(txid);
      if (cob.status !== 'approved') { results.push({ txid, status: cob.status }); continue; }
      const r = domain.confirmDepositByProviderPayment(txid, cob.amount_cents,
        { externalReference: `deposit:${dep.id}`, currency: 'BRL', paymentMethodId: 'pix' });
      results.push({ txid, status: r.status });
    } catch { results.push({ txid, status: 'query_failed' }); } // polling confirma depois
  }
  return { ok: true, results };
}
module.exports = { EfiService, processEfiWebhook };
