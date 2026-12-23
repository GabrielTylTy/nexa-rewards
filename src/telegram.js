'use strict';
const { brl } = require('./domain');
const { execFile } = require('node:child_process');

const esc = v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function parseAmountCents(text) {
  let t = String(text || '').trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(t) && !/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(t)) return NaN;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}
const TERMS = `Regras claras: a recompensa por indicação válida depende de orçamento de campanha reservado e das validações antifraude. Não há ganho garantido. Depósito fica em saldo separado e não financia recompensas. Todo saque exige grupo oficial, passa por aprovação manual, tem taxa de 25% informada antes da solicitação e respeita as faixas por nível aprovado (R$ 2,50 por nível, bruto pago+pendente). Saldo não é apagado por limite ou saída do grupo. Qualquer informação ou dúvida, só falar com o suporte.`;

class TelegramBot {
  constructor({ domain, mp, efi = null, env = process.env, fetchFn = globalThis.fetch }) {
    this.domain = domain; this.mp = mp; this.efi = efi; this.env = env; this.fetch = fetchFn;
    this.token = env.TELEGRAM_BOT_TOKEN || '';
    this.surrogateHelper = env.TELEGRAM_SURROGATE_HELPER || '';
    this.username = (env.TELEGRAM_BOT_USERNAME || 'SeuBot').replace(/^@/, '');
    this.offset = 0; this.running = false; this.states = new Map(); this.cooldowns = new Map();
  }
  get configured() { return Boolean(this.token || this.surrogateHelper); }
  async api(method, payload = {}, _retried = false) {
    if (!this.configured) throw new Error('Telegram não configurado');
    if (this.surrogateHelper) {
      const stdout = await new Promise((resolve, reject) => {
        execFile('python3', [this.surrogateHelper, method, JSON.stringify(payload)], { timeout: 40000, maxBuffer: 1048576 }, (err, out, stderr) => err ? reject(new Error(String(stderr || err.message).slice(0,500))) : resolve(out));
      });
      const data = JSON.parse(stdout);
      if (!data.ok) {
        const wait = Number(data.parameters?.retry_after) || 0;
        if (!_retried && wait > 0 && wait <= 10) { await new Promise(r => setTimeout(r, wait * 1000)); return this.api(method, payload, true); }
        throw new Error(data.description || 'Telegram API erro');
      }
      return data.result;
    }
    const res = await this.fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35000)
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const wait = Number(data.parameters?.retry_after) || 0;
      if (!_retried && res.status === 429 && wait > 0 && wait <= 10) { await new Promise(r => setTimeout(r, wait * 1000)); return this.api(method, payload, true); }
      throw new Error(data.description || `Telegram HTTP ${res.status}`);
    }
    return data.result;
  }
  feePercent() { const bps = this.domain.settingInt('withdraw_fee_bps'); return (bps / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + '%'; }
  terms() { return TERMS.replace('taxa de 25%', `taxa de ${this.feePercent()}`); }
  menu() {
    return { inline_keyboard: [
      [{ text: '👤 Meu perfil', callback_data: 'profile' }, { text: '🎁 Minhas indicações', callback_data: 'referrals' }],
      [{ text: '💼 Minha carteira', callback_data: 'wallet' }, { text: '💳 Depósito', callback_data: 'deposit' }],
      [{ text: '🏦 Sacar dinheiro', callback_data: 'withdraw' }, { text: '⭐ Meu nível', callback_data: 'level' }],
      [{ text: '🎯 Missões', callback_data: 'missions' }, { text: '🏆 Ranking', callback_data: 'ranking' }],
      [{ text: '🧾 Histórico financeiro', callback_data: 'history' }, { text: '👥 Grupo oficial', callback_data: 'group' }],
      [{ text: '🆘 Suporte', callback_data: 'support' }]
    ]};
  }
  backKeyboard(extraRows = []) { return { inline_keyboard: [...extraRows, [{ text: '⬅️ Voltar', callback_data: 'menu' }]] }; }
  groupKeyboard() { return this.backKeyboard([
    [{ text: '👥 ENTRAR NO GRUPO', url: this.groupLink() }],
    [{ text: '✅ VERIFICAR PARTICIPAÇÃO', callback_data: 'check_group' }]
  ]); }
  async sendPhotoBase64(chatId, base64, caption, extra = {}) {
    if (!this.token || !base64) return null;
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('photo', new Blob([Buffer.from(base64, 'base64')], { type: 'image/png' }), 'pix.png');
    form.append('caption', caption); form.append('parse_mode', 'HTML');
    if (extra.reply_markup) form.append('reply_markup', JSON.stringify(extra.reply_markup));
    const res = await this.fetch(`https://api.telegram.org/bot${this.token}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(data.description || `Telegram HTTP ${res.status}`);
    return data.result;
  }
  async send(chatId, text, extra = {}) {
    return this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  }
  // Navegação: edita a mesma mensagem (sem recriar menus/congestionar o chat).
  // Só envia mensagem nova se não houver mensagem editável (ex.: foto do QR)
  // ou se a edição falhar. "not modified" = tela já é essa, ignora.
  async editOrSend(chatId, messageId, text, extra = {}) {
    if (messageId) {
      try { return await this.api('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra }); }
      catch (e) { if (/not modified/i.test(e.message)) return null; }
    }
    return this.send(chatId, text, extra);
  }
  screen(cb, text, extra = {}) {
    const m = cb.message;
    return this.editOrSend(m?.chat?.id ?? cb.from.id, m && !m.photo ? m.message_id : null, text, extra);
  }
  // Mensagem temporária: aparece normalmente e é apagada após o prazo
  // (padrão 5s). Falha ao apagar (já removida/sem permissão) é ignorada.
  scheduleDelete(chatId, messageId, deleteAfterMs = 5000) {
    if (!chatId || !messageId || !(deleteAfterMs > 0)) return null;
    const timer = setTimeout(() => {
      Promise.resolve()
        .then(() => this.api('deleteMessage', { chat_id: chatId, message_id: messageId }))
        .catch(() => {});
    }, deleteAfterMs);
    timer.unref?.(); // não segura o processo vivo só para apagar a mensagem
    return timer;
  }
  async sendEphemeral(chatId, text, extra = {}, deleteAfterMs = 5000) {
    const sent = await this.send(chatId, text, extra);
    this.scheduleDelete(chatId, sent?.message_id, deleteAfterMs);
    return sent;
  }
  supportText() {
    const support = this.domain.setting('support_username') || this.env.SUPPORT_USERNAME || '';
    return `🆘 <b>Suporte</b>\nQualquer informação ou dúvida, só falar com o suporte${support ? ': ' + esc(support) : ' pelo administrador'}.\n\n${this.terms()}`;
  }
  profileText(userId) {
    const p = this.domain.profile(userId), u = p.user, a = p.withdrawal_allowance;
    return `👤 <b>Meu perfil</b>
Nome: ${esc(u.first_name || '-')} ${esc(u.last_name || '')}
Usuário: ${u.username ? '@' + esc(u.username) : '-'}
ID Telegram: ${u.telegram_id}
Nível: <b>${p.level.current}</b> (${brl(p.level.reward_cents)}/indicação válida)
Indicações: ${p.referrals.total || 0} (${p.referrals.valid || 0} válidas, ${p.referrals.pending || 0} pendentes)
Saldo disponível: <b>${brl(p.wallet.available_cents)}</b>
Limite de saque liberado: ${brl(a.limit_cents)} (${a.bands} faixa(s)) • restante ${brl(a.remaining_cents)}
Conta verificada: ${u.verified_at ? 'sim' : 'não'}${u.verified_at ? `\nConferência de identidade: ${{ pendente: 'pendente (admin confere antes do saque)', conferido: 'conferida ✅', divergente: 'divergente ⛔ fale com o suporte' }[u.receita_check_status] || 'pendente'}` : ''}
Grupo oficial: ${esc(u.group_member_status || 'ainda não verificado')}
Cadastro: ${u.created_at}`;
  }
  // Depósito novo é Efí; pendente antigo do Mercado Pago ainda confirma
  // pela rota legada p/ ninguém perder Pix já pago na troca.
  async syncDeposits(userId) { for (const d of this.domain.pendingDeposits(userId)) { try {
    if (d.provider === 'efi') { if (!this.efi?.configured || !this.efi.depositsEnabled) continue;
      const cob = await this.efi.getPixCharge(d.provider_payment_id);
      if (cob.status === 'approved') this.domain.confirmDepositByProviderPayment(d.provider_payment_id, cob.amount_cents, { externalReference: `deposit:${d.id}`, currency: 'BRL', paymentMethodId: 'pix' });
    } else if (this.mp?.configured) { const pay = await this.mp.getPayment(d.provider_payment_id);
      if (pay.status === 'approved') this.domain.confirmDepositByProviderPayment(d.provider_payment_id, Math.round(Number(pay.transaction_amount)*100), { externalReference: pay.external_reference, currency: pay.currency_id, paymentMethodId: pay.payment_method_id }); }
  } catch {} } }
  // Anti-spam: ações caras (API Telegram/MP, escrita no banco) têm cooldown
  // por usuário; mapas com TTL não crescem sem limite.
  throttled(userId, action, ms) {
    const now = Date.now(), key = `${userId}:${action}`;
    if (this.cooldowns.size > 5000) for (const [k, v] of this.cooldowns) if (v < now) this.cooldowns.delete(k);
    if ((this.cooldowns.get(key) || 0) > now) return true;
    this.cooldowns.set(key, now + ms); return false;
  }
  setState(key, state) {
    if (this.states.size > 5000) { const now = Date.now();
      for (const [k, v] of this.states) if (!v.expiresAt || v.expiresAt < now) this.states.delete(k); }
    this.states.set(key, { ...state, expiresAt: Date.now() + 15 * 60e3 });
  }
  walletText(userId) {
    const p = this.domain.profile(userId), w = p.wallet, a = p.withdrawal_allowance;
    return `💼 <b>Minha carteira</b>
Disponível p/ saque: <b>${brl(w.available_cents)}</b>
Pendente/retenção: ${brl(w.pending_cents)}
Reservado em saque: ${brl(w.blocked_cents)}
Promocional (não sacável): ${brl(w.promo_cents || 0)}
Depósitos (saldo separado): ${brl(w.deposit_cents)}
Total em recompensas: ${brl(w.total_rewards_cents)}
Total sacado (bruto): ${brl(w.total_withdrawn_cents)}

Faixas de saque: ${a.bands} × ${brl(a.band_cents)} = ${brl(a.limit_cents)}
Usado pago+pendente: ${brl(a.used_cents)} • Restante: <b>${brl(a.remaining_cents)}</b>
Taxa de saque: ${this.feePercent()} (ex.: R$ 2,50 → taxa ${brl(Math.round(250 * this.domain.settingInt('withdraw_fee_bps') / 10000))}, líquido ${brl(250 - Math.round(250 * this.domain.settingInt('withdraw_fee_bps') / 10000))}).`;
  }
  referralsText(user) {
    const p = this.domain.profile(user.id), rows = this.domain.referralHistory(user.id, 10);
    const list = rows.length ? rows.map(r => `• ${r.referred_username ? '@' + esc(r.referred_username) : esc(r.referred_first_name || 'Usuário')} — ${esc(r.status)} — ${brl(r.reward_cents)}`).join('\n') : 'Nenhuma indicação ainda.';
    return `🎁 <b>Minhas indicações</b>
Total: ${p.referrals.total || 0} • Válidas: ${p.referrals.valid || 0} • Pendentes: ${p.referrals.pending || 0}
Recompensa atual: <b>${brl(p.level.reward_cents)}</b> por indicação válida, somente com orçamento reservado e validação antifraude. Sem ganho garantido.

Seu link exclusivo:
${this.inviteLink(user)}

Últimas indicações:
${list}`;
  }
  levelText(userId) {
    const info = this.domain.levelInfo(userId), a = info.withdrawal_allowance;
    return `⭐ <b>Meu nível: ${info.current}</b>
Recompensa: ${brl(info.reward_cents)} por indicação válida
Indicações válidas: ${info.valid_referrals}/${info.referral_cap} neste nível (restam ${info.referrals_remaining})
${info.next ? `Próximo nível: ${info.next.name} (${brl(info.next.reward_cents)}) — faltam ${info.next.remaining} indicações válidas.` : '🏆 Você chegou ao último nível! Não será mais necessário depositar nada. Não há mais missões disponíveis e tudo que você ganhar por indicação vai direto para sua conta.'}
Faixas de saque liberadas: ${a.bands} × ${brl(a.band_cents)} = ${brl(a.limit_cents)} (restante ${brl(a.remaining_cents)})
${info.pending_request ? `⏳ Evolução para ${info.pending_request.to_level} aguardando aprovação manual.` : 'Toque em ⬆️ Subir de nível para solicitar. A evolução nunca é automática: precisa cumprir a meta e aguardar aprovação manual.'}`;
  }
  groupText(user) {
    const g = this.domain.groupStatus();
    return `👥 <b>Grupo oficial</b>
${esc(g.group_name)}
Participar do grupo é obrigatório para solicitar saque. Sair do grupo não apaga saldo nem recompensas; só bloqueia novos pedidos até voltar.
Seu status: ${esc(user.group_member_status || 'ainda não verificado')}${user.group_last_checked_at ? ` (última verificação: ${user.group_last_checked_at})` : ''}
Integração: ${g.integration_status === 'configured' ? 'configurada' : 'ID numérico ainda pendente de configuração pelo administrador'}.`;
  }
  groupLink() { return this.domain.setting('group_link') || this.env.TELEGRAM_GROUP_LINK || 'https://t.me/+d72JYSgXOWpiNGZh'; }
  async isGroupMember(user) {
    const group = this.domain.setting('group_id') || this.env.TELEGRAM_GROUP_ID;
    if (!group) {
      this.domain.recordGroupCheck(user.id, { error: 'group_id_not_configured' });
      return false;
    }
    try {
      const member = await this.api('getChatMember', { chat_id: group, user_id: Number(user.telegram_id) });
      const ok = ['creator','administrator','member'].includes(member.status) ||
        (member.status === 'restricted' && member.is_member === true);
      this.domain.recordGroupCheck(user.id, { groupId: group, status: member.status, isMember: ok });
      return ok;
    } catch (e) {
      this.domain.recordGroupCheck(user.id, { groupId: group, error: e.message });
      throw e;
    }
  }
  captureGroup(chat) {
    if (!chat?.id) return;
    // Captura automática é sequestrável (qualquer um adiciona o bot/encaminha
    // mensagem de outro grupo): só com opt-in explícito do dono no ambiente.
    if (String(this.env.ALLOW_GROUP_CAPTURE || '') !== 'true') return;
    if (this.domain.setting('group_id') || this.env.TELEGRAM_GROUP_ID) return; // nunca sobrescreve o oficial
    const patch = { group_id: String(chat.id), group_link: this.groupLink() };
    if (chat.title) patch.group_name = chat.title;
    this.domain.updateSettings(patch);
  }
  inviteLink(user) { return `https://t.me/${this.username}?start=${user.referral_code}`; }

  async handleUpdate(update) {
    if (update.my_chat_member?.chat && ['group','supergroup','channel'].includes(update.my_chat_member.chat.type)) {
      this.captureGroup(update.my_chat_member.chat);
      return;
    }
    if (update.callback_query) return this.handleCallback(update.callback_query);
    const msg = update.message;
    if (!msg?.from || !msg.chat) return;
    if (['group','supergroup','channel'].includes(msg.chat.type)) { this.captureGroup(msg.chat); return; }
    const forwardedChat = msg.forward_origin?.chat || msg.forward_from_chat;
    if (forwardedChat?.id) this.captureGroup(forwardedChat);
    const text = String(msg.text || '').trim();
    const startCode = text.startsWith('/start') ? text.split(/\s+/)[1] : null;
    const { user, created } = this.domain.registerUser({
      telegramId: msg.from.id, username: msg.from.username, firstName: msg.from.first_name, lastName: msg.from.last_name, languageCode: msg.from.language_code, referralCode: startCode
    });
    if (user.status !== 'active') return this.send(msg.chat.id, '🚫 Conta bloqueada pelo administrador. Fale com o suporte.');
    if (text.startsWith('/')) this.states.delete(String(msg.from.id));
    let state = this.states.get(String(msg.from.id));
    if (state?.expiresAt && state.expiresAt < Date.now()) { this.states.delete(String(msg.from.id)); state = null;
      if (!text.startsWith('/')) return this.send(msg.chat.id, '⏳ O fluxo anterior expirou por inatividade. Toque na opção desejada para recomeçar.', { reply_markup: this.menu() }); }
    if (state && !text.startsWith('/')) return this.handleState(msg, user, state, text);
    if (text.startsWith('/start') || text === '/menu') {
      const menuMsg = await this.send(msg.chat.id, `Olá, ${esc(msg.from.first_name || 'bem-vindo(a)')}! 👋\n<b>NEXA Rewards</b>: convide pessoas e entre no grupo oficial e acompanhe tudo por aqui.\n\n${this.terms()}`, { reply_markup: this.menu() });
      if (user.referred_by) await this.checkGroupForReferral(msg.chat.id, user, menuMsg?.message_id);
      return;
    }
    if (/^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/.test(text.replace(/\s/g, '')) && !user.verified_at)
      return this.send(msg.chat.id, '⚠️ Não envie seu CPF solto no chat. Toque em Verificar conta para fazer a verificação pelo fluxo seguro e apague a mensagem com o CPF.', { reply_markup: this.backKeyboard([[{ text: '✅ Verificar conta (CPF/Pix)', callback_data: 'verify' }]]) });
    if (text === '/suporte') return this.send(msg.chat.id, this.supportText(), { reply_markup: this.backKeyboard() });
    if (text === '/carteira') { await this.syncDeposits(user.id); return this.send(msg.chat.id, this.walletText(user.id), { reply_markup: this.backKeyboard([[{ text: '💳 Depósito', callback_data: 'deposit' }]]) }); }
    // Texto solto repetido não recria menu toda hora (congestiona o chat).
    if (this.throttled(user.id, 'loose_text', 10000)) return;
    return this.send(msg.chat.id, 'Escolha uma opção no menu. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() });
  }
  async handleState(msg, user, state, text) {
    const key = String(msg.from.id);
    const reply = (t, e = {}) => this.editOrSend(msg.chat.id, state.screenMessageId, t, e);
    try {
      if (state.step === 'verify_name') { const name = text.trim().replace(/\s+/g, ' '); if (name.split(' ').length < 2 || name.length > 120) throw new Error('Informe o nome completo igual ao CPF (nome e sobrenome).'); this.setState(key, { step: 'verify_birth', name, screenMessageId: state.screenMessageId }); return reply('Envie sua data de nascimento (DD/MM/AAAA).', { reply_markup: this.backKeyboard() }); }
      if (state.step === 'verify_birth') { { const m = text.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/); const d = m && new Date(+m[3], +m[2]-1, +m[1]); if (!m || d.getDate() !== +m[1] || d.getMonth() !== +m[2]-1 || d > new Date() || +m[3] < 1900) throw new Error('Data inválida. Use DD/MM/AAAA.'); } this.setState(key, { step: 'verify_cpf', name: state.name, birth: text.trim(), screenMessageId: state.screenMessageId }); return reply('Agora envie seu CPF. O saque será exclusivo para a chave Pix desse CPF; outra chave ou outro CPF será recusado.', { reply_markup: this.backKeyboard() }); }
      if (state.step === 'verify_cpf') { const r = this.domain.verifyIdentity(user.id, text, text, { fullName: state.name, birthDate: state.birth }); this.states.delete(key); return reply( `✅ Verificação registrada. CPF final ${r.cpf_last4}. Saques somente para a chave Pix CPF cadastrada. Antes de aprovar o saque, o administrador confere nome, nascimento e CPF; se houver divergência, o saque fica bloqueado até regularizar.`, { reply_markup: this.menu() }); }
      if (state.step === 'verify_pix') {
        const r = this.domain.verifyIdentity(user.id, state.cpf, text, { fullName: state.name, birthDate: state.birth });
        this.states.delete(key);
        return reply( `✅ Conta verificada. CPF final ${r.cpf_last4}, Pix do tipo ${r.pix_key_type}.`, { reply_markup: this.menu() });
      }
      if (state.step === 'withdraw_amount') {
        if (!(await this.isGroupMember(user).catch(() => false))) throw new Error('Para sacar, entre no grupo oficial e toque em Confirmar grupo.');
        const amount = parseAmountCents(text); if (!Number.isInteger(amount) || amount <= 0) throw new Error('Valor inválido. Digite ex.: 2,50');
        const w = this.domain.requestWithdrawal(user.id, amount);
        this.states.delete(key);
        // Aviso de saque aguardando aprovação manual: some após 5 segundos.
        await reply('Menu principal. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() });
        return this.sendEphemeral(msg.chat.id, `🏦 Saque #${w.id} solicitado.\nValor: ${brl(w.amount_cents)}\nTaxa (${this.feePercent()}): ${brl(w.fee_cents || 0)}\nVocê recebe: <b>${brl(w.net_amount_cents ?? w.amount_cents)}</b>\nEle será analisado e aprovado manualmente pelo administrador. Qualquer informação ou dúvida, só falar com o suporte.`, {}, 5000);
      }
      if (state.step === 'deposit_amount') {
        const amount = parseAmountCents(text); if (!Number.isInteger(amount) || amount <= 0) throw new Error('Valor inválido. Digite ex.: 10 ou 10,50');
        const deposit = this.domain.createDeposit(user.id, amount);
        this.states.delete(key);
        if (!this.efi?.configured || !this.efi.depositsEnabled) {
          return reply( `Depósito #${deposit.id} registrado, mas o Pix da Efí ainda não está configurado. Nenhuma cobrança foi gerada e nenhum pagamento foi simulado. Qualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.menu() });
        }
        let payment;
        try { payment = await this.efi.createPixCharge({ depositId: deposit.id, amountCents: amount }); }
        catch (e) { this.domain.failDeposit(deposit.id); throw new Error('Não consegui gerar o Pix agora. Tente novamente em instantes; nenhum valor foi cobrado.'); }
        if (!payment.qr_code) { this.domain.failDeposit(deposit.id); throw new Error('A Efí não retornou o código Pix. Tente novamente; nenhum valor foi cobrado.'); }
        this.domain.attachDepositProvider(deposit.id, payment.id, payment.qr_code, payment.qr_code_base64, payment.ticket_url, 'efi');
        const caption = `💳 Pix de ${brl(amount)} gerado.\n\n<b>Copia e cola:</b>\n<code>${esc(payment.qr_code)}</code>\n\nA confirmação é automática pela Efí. Depois de pagar, toque em Já paguei para atualizar.`;
        const rows = [];
        if (payment.qr_code.length <= 256) rows.push([{ text: '📋 Copiar chave Pix', copy_text: { text: payment.qr_code } }]);
        rows.push([{ text: '✅ Já paguei', callback_data: 'paid_check' }, { text: '💼 Minha carteira', callback_data: 'wallet' }]);
        const kb = { reply_markup: this.backKeyboard(rows) };
        await reply('💳 Pix gerado abaixo. Depois de pagar, toque em Já paguei.', { reply_markup: this.backKeyboard() });
        try { const photo = await this.sendPhotoBase64(msg.chat.id, payment.qr_code_base64, caption, kb); if (photo) return photo; } catch {}
        return reply( caption, kb);
      }
    } catch (e) {
      if (/já realizada|bloqueada/.test(e.message)) this.states.delete(key);
      return reply(`⚠️ ${esc(e.message)}\nQualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.backKeyboard() });
    }
  }
  async checkGroupForReferral(chatId, user, messageId = null) {
    const reply = (t, e = {}) => this.editOrSend(chatId, messageId, t, e);
    try {
      const ok = await this.isGroupMember(user);
      if (!ok) return reply( '🎁 Você entrou por indicação. Para validar, entre no grupo oficial e toque em VERIFICAR PARTICIPAÇÃO.', { reply_markup: this.groupKeyboard() });
      const result = this.domain.validateChannelMembership(user.id, true);
      const messages = { validated:'✅ Grupo confirmado e indicação validada.', pending_budget:'✅ Grupo confirmado. A recompensa aguarda orçamento de campanha reservado pelo administrador.', already_validated:'✅ Sua indicação já estava validada.', no_referral:'✅ Grupo confirmado.', invalid:'⚠️ Indicação não validada pelas regras antifraude.' };
      return reply( messages[result.status] || 'Grupo conferido.', { reply_markup: this.backKeyboard() });
    } catch (e) {
      return reply( '🎁 Você entrou por indicação. Entre no grupo oficial e toque em VERIFICAR PARTICIPAÇÃO para validar.', { reply_markup: this.groupKeyboard() });
    }
  }
  async checkChannel(chatId, user, cb = null) {
    const reply = (t, e = {}) => cb ? this.screen(cb, t, e) : this.send(chatId, t, e);
    const channel = this.domain.setting('channel_id') || this.env.TELEGRAM_CHANNEL_ID;
    if (!channel) return reply( 'O canal oficial ainda não foi configurado pelo administrador. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.backKeyboard() });
    try {
      const member = await this.api('getChatMember', { chat_id: channel, user_id: Number(user.telegram_id) });
      const isMember = ['creator','administrator','member'].includes(member.status);
      const result = this.domain.validateChannelMembership(user.id, isMember);
      const messages = {
        validated: '✅ Entrada no canal confirmada e indicação validada.',
        pending_budget: '✅ Entrada no canal confirmada. A recompensa aguarda orçamento de campanha reservado; ela não é paga com depósitos de usuários.',
        not_member: `Você ainda não entrou no canal oficial (${esc(channel)}). Entre e toque em “Confirmar canal”.`,
        no_referral: '✅ Canal conferido. Você não entrou por link de indicação.',
        already_validated: '✅ Sua indicação já estava validada.',
        invalid: '⚠️ Esta indicação não pôde ser validada pelas regras antifraude. Qualquer informação ou dúvida, só falar com o suporte.'
      };
      return reply( messages[result.status] || 'Canal conferido.', { reply_markup: this.backKeyboard() });
    } catch (e) {
      return reply( `Não consegui conferir o canal agora (${esc(e.message)}). O bot precisa ser administrador do canal. Qualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.backKeyboard() });
    }
  }

  async handleCallback(cb) {
    const from = cb.from, chatId = cb.message?.chat?.id ?? from.id;
    const { user } = this.domain.registerUser({ telegramId: from.id, username: from.username, firstName: from.first_name, lastName: from.last_name, languageCode: from.language_code });
    this.api('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {}); // não bloqueia a ação
    const action = String(cb.data || '');
    if (user.status !== 'active') return this.screen(cb, '🚫 Conta bloqueada pelo administrador. Fale com o suporte.');
    if (['check_group','paid_check','wallet','history','withdraw'].includes(action) && this.throttled(user.id, action, 3000))
      return this.screen(cb, '⏳ Aguarde alguns segundos e tente novamente.', { reply_markup: this.backKeyboard() });
    const eventFor = { profile:'profile', referrals:'referrals', invite:'referrals', link:'share_link', wallet:'wallet', level:'level', missions:'missions', ranking:'ranking', history:'history', group:'group', check_group:'group' };
    if (eventFor[action]) this.domain.recordEvent(user.id, eventFor[action]);

    if (action === 'menu') { this.states.delete(String(from.id)); return this.screen(cb, 'Menu principal. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() }); }
    if (action === 'profile') return this.screen(cb, this.profileText(user.id), { reply_markup: this.backKeyboard([
      [{ text: user.verified_at ? '✅ Conta verificada' : '✅ Verificar conta (CPF/Pix)', callback_data: user.verified_at ? 'profile' : 'verify' }],
      [{ text: '💼 Minha carteira', callback_data: 'wallet' }, { text: '⭐ Meu nível', callback_data: 'level' }]
    ]) });
    if (action === 'referrals' || action === 'invite' || action === 'link')
      return this.screen(cb, this.referralsText(user), { reply_markup: this.backKeyboard() });
    if (action === 'paid_check') { const before=this.domain.wallet(user.id).deposit_cents; await this.syncDeposits(user.id); const after=this.domain.wallet(user.id).deposit_cents; if (after>before || (!this.domain.hasPendingDeposit(user.id) && this.domain.hasRecentPaidDeposit(user.id))) return this.screen(cb, `✅ Depósito confirmado!\n\n${this.walletText(user.id)}`, { reply_markup: this.backKeyboard() }); return this.screen(cb, '⏳ Pagamento ainda não confirmado pela Efí. Nenhum saldo foi creditado. Se já pagou, aguarde alguns segundos e toque em Já paguei novamente.', { reply_markup: this.backKeyboard([[{ text: '✅ Já paguei', callback_data: 'paid_check' }]]) }); }
    if (action === 'wallet' || action === 'earnings') { await this.syncDeposits(user.id); return this.screen(cb, this.walletText(user.id), { reply_markup: this.backKeyboard([
      [{ text: '💳 Depósito', callback_data: 'deposit' }, { text: '🏦 Sacar dinheiro', callback_data: 'withdraw' }],
      [{ text: '🧾 Histórico financeiro', callback_data: 'history' }]
    ]) }); }
    if (action === 'history') { await this.syncDeposits(user.id);
      const rows = this.domain.history(user.id, 15);
      const text = rows.length ? rows.map(t => `${t.created_at} • ${esc(String(t.description || t.type).slice(0, 90))}: ${brl(t.amount_cents)}`).join('\n') : 'Nenhuma movimentação ainda.';
      return this.screen(cb, `🧾 <b>Histórico financeiro</b>\n${text}`, { reply_markup: this.backKeyboard() });
    }
    if (action === 'ranking') {
      return this.screen(cb, '🏆 <b>Ranking</b> — escolha o período:', { reply_markup: this.backKeyboard([
        [{ text: 'Diário', callback_data: 'ranking:day' }, { text: 'Semanal', callback_data: 'ranking:week' }],
        [{ text: 'Mensal', callback_data: 'ranking:month' }, { text: 'Geral', callback_data: 'ranking:all' }]
      ]) });
    }
    if (action.startsWith('ranking:')) {
      const period = action.split(':')[1];
      const rows = this.domain.ranking(period, 10);
      const labels = { day: 'diário', week: 'semanal', month: 'mensal', all: 'geral' };
      const text = rows.filter(r => r.valid_referrals > 0).map((r, i) => `${i + 1}. ${r.username ? '@' + esc(r.username) : esc(r.first_name || 'Usuário')} (${esc(r.level || 'Bronze')}) — ${r.valid_referrals} válidas`).join('\n');
      return this.screen(cb, `🏆 <b>Ranking ${esc(labels[period] || period)}</b>\n${text || 'Ainda sem indicações válidas.'}`, { reply_markup: this.backKeyboard() });
    }
    if (action === 'verify') {
      if (user.verified_at) return this.screen(cb, '✅ Conta já verificada. A verificação é feita uma única vez.', { reply_markup: this.backKeyboard() });
      this.setState(String(from.id), { step: 'verify_name', screenMessageId: cb.message?.message_id });
      return this.screen(cb, 'Verificação: envie seu nome completo igual ao CPF.', { reply_markup: this.backKeyboard() });
    }
    if (action === 'group') return this.screen(cb, this.groupText(this.domain.userById(user.id)), { reply_markup: this.groupKeyboard() });
    if (action === 'check_group') {
      try {
        const ok = await this.isGroupMember(user);
        if (ok) this.domain.validateChannelMembership(user.id, true);
        return this.screen(cb, ok
          ? '✅ Participação confirmada no grupo oficial. Você já pode solicitar saque quando tiver saldo e limite liberado.'
          : '⚠️ Participação ainda não identificada. Entre no grupo oficial e toque em VERIFICAR PARTICIPAÇÃO novamente. Seu saldo continua registrado.',
          { reply_markup: this.groupKeyboard() });
      } catch (e) {
        return this.screen(cb, `⚠️ Não consegui verificar o grupo agora (${esc(e.message)}). Tente novamente em instantes; a participação não foi confirmada.`, { reply_markup: this.groupKeyboard() });
      }
    }
    if (action === 'withdraw') {
      let ok = false;
      try { ok = await this.isGroupMember(user); } catch (e) {
        return this.screen(cb, `⚠️ Não consegui verificar o grupo agora (${esc(e.message)}). O saque não foi liberado nesta tentativa.`, { reply_markup: this.groupKeyboard() });
      }
      if (!ok) return this.screen(cb, '🏦 <b>Sacar dinheiro</b>\nPara sacar, é obrigatório participar do grupo oficial. Entre no grupo e toque em VERIFICAR PARTICIPAÇÃO. Seu saldo não é apagado.', { reply_markup: this.groupKeyboard() });
      const a = this.domain.withdrawalAllowance(user.id);
      if (a.remaining_cents < 250) return this.screen(cb, `🏦 <b>Sacar dinheiro</b>\nLimite do nível ${a.level}: ${brl(a.limit_cents)} (${a.bands} faixa(s)); usado pago+pendente ${brl(a.used_cents)}; restante ${brl(a.remaining_cents)}.${a.next_level ? ` Nova faixa de R$ 2,50 só após aprovação manual para ${a.next_level}.` : ''}\nSeu saldo continua registrado.`, { reply_markup: this.backKeyboard([[{ text: '⭐ Meu nível', callback_data: 'level' }]]) });
      this.setState(String(from.id), { step: 'withdraw_amount', screenMessageId: cb.message?.message_id });
      return this.screen(cb, `🏦 <b>Sacar dinheiro</b>\nDigite o valor em reais.\nLimite por solicitação: R$ 2,50 • Restante nas suas faixas: ${brl(a.remaining_cents)}\nTaxa: ${this.feePercent()} • Exemplo: R$ 2,50 → taxa ${brl(Math.round(250 * this.domain.settingInt('withdraw_fee_bps') / 10000))}, você recebe ${brl(250 - Math.round(250 * this.domain.settingInt('withdraw_fee_bps') / 10000))}.\nPrimeiro saque após 5 indicações válidas. Aprovação sempre manual.`, { reply_markup: this.backKeyboard() });
    }
    if (action === 'deposit') {
      this.setState(String(from.id), { step: 'deposit_amount', screenMessageId: cb.message?.message_id });
      return this.screen(cb, '💳 <b>Depósito</b>\nDigite o valor em reais para gerar o QR Code Pix. Valor mínimo: R$ 10,00. O depósito fica em saldo separado.', { reply_markup: this.backKeyboard() });
    }
    if (action === 'check_channel') return this.checkChannel(chatId, user, cb);
    if (action === 'level' || action === 'request_level') {
      let feedback = '';
      if (action === 'request_level') {
        try {
          const r = this.domain.requestLevelUpgrade(user.id);
          feedback = r.status === 'created'
            ? `✅ <b>Solicitação enviada!</b> Sua subida para ${r.request.to_level} aguarda aprovação manual no painel do administrador. Você será avisado aqui.\n\n`
            : r.status === 'pending'
              ? `⏳ <b>Solicitação já enviada.</b> Sua subida para ${r.request.to_level} está aguardando aprovação manual. Você será avisado aqui.\n\n`
              : r.status === 'max_level'
                ? '🏆 Você já está no último nível.\n\n'
                : `⚠️ <b>Ainda não dá para subir.</b> Faltam ${r.remaining} indicações válidas para o nível ${r.info.next.name} (meta: ${r.info.next.min}). Complete a meta e toque em Subir de nível de novo.\n\n`;
        } catch (e) { feedback = `⚠️ ${esc(e.message)}\n\n`; }
      }
      const info = this.domain.levelInfo(user.id);
      const rows = [];
      if (info.next)
        rows.push([{ text: info.pending_request ? '⏳ Subir de nível — aguardando aprovação' : '⬆️ Subir de nível', callback_data: 'request_level' }]);
      return this.screen(cb, feedback + this.levelText(user.id), { reply_markup: this.backKeyboard(rows) });
    }
    if (action === 'missions') {
      const rows = this.domain.listMissions(user.id).filter(m => m.active);
      if (!rows.length) return this.screen(cb, '🎯 Nenhuma missão ativa no momento.', { reply_markup: this.backKeyboard() });
      const levels = [...new Set(rows.map(m => m.level))];
      const text = levels.map(level => `<b>${level}</b>\n` + rows.filter(m => m.level === level)
        .map(m => `${m.completed ? '✅' : m.unlocked ? '🎯' : '🔒'} ${esc(m.title)} (${Math.min(m.progress, m.goal_target)}/${m.goal_target})${m.reward_cents ? ' • ' + brl(m.reward_cents) + ' promo' : ''}`)
        .join('\n')).join('\n\n');
      const kb = rows.filter(m => m.unlocked && !m.completed).slice(0, 20)
        .map(m => [{ text: `Resgatar: ${m.title}`.slice(0, 60), callback_data: `claim:${m.id}` }]);
      let body = text; // corta por linhas p/ não partir tag HTML no meio
      if (body.length > 3600) { body = ''; for (const line of text.split('\n')) { if (body.length + line.length > 3600) break; body += (body ? '\n' : '') + line; } }
      return this.screen(cb, `🎯 <b>Missões por nível</b>\nComplete as missões do seu nível para avançar.\n\n${body}`, { reply_markup: this.backKeyboard(kb) });
    }
    if (action.startsWith('claim:')) {
      try {
        const r = this.domain.claimMission(user.id, Number(action.split(':')[1]));
        return this.screen(cb, r.status === 'completed' ? '✅ Missão concluída!' : 'Essa missão já foi concluída.', { reply_markup: this.backKeyboard([[{ text: '🎯 Missões', callback_data: 'missions' }]]) });
      } catch (e) { return this.screen(cb, `⚠️ ${esc(e.message)}`, { reply_markup: this.backKeyboard([[{ text: '🎯 Missões', callback_data: 'missions' }]]) }); }
    }
    if (action === 'support') return this.screen(cb, this.supportText(), { reply_markup: this.backKeyboard() });
    return this.screen(cb, 'Opção não reconhecida. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.backKeyboard() });
  }
  async notify(telegramId, text, opts = {}) {
    if (!this.configured) return undefined;
    if (opts.deleteAfterMs > 0) return this.sendEphemeral(telegramId, text, {}, opts.deleteAfterMs);
    return this.send(telegramId, text);
  }
  async startPolling() {
    if (!this.configured) { console.log('[telegram] token ausente; bot desativado'); return; }
    this.running = true;
    console.log('[telegram] polling iniciado');
    while (this.running) {
      try {
        const updates = await this.api('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message','callback_query','my_chat_member'] });
        for (const u of updates) { this.offset = u.update_id + 1; try { await this.handleUpdate(u); } catch (e) { console.error('[telegram] update', u.update_id, e.message); } }
      } catch (e) {
        console.error('[telegram]', e.message);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
  stop() { this.running = false; }
}
module.exports = { TelegramBot, TERMS };
