'use strict';
const { brl } = require('./domain');
const { execFile } = require('node:child_process');

const TERMS = `Regras claras: a recompensa por indicação válida depende de orçamento de campanha reservado e das validações antifraude. Não há ganho garantido. Depósito fica em saldo separado e não financia recompensas. Todo saque passa por aprovação manual do administrador, sem taxa para liberar saque. Qualquer informação ou dúvida, só falar com o suporte.`;

class TelegramBot {
  constructor({ domain, mp, env = process.env, fetchFn = globalThis.fetch }) {
    this.domain = domain; this.mp = mp; this.env = env; this.fetch = fetchFn;
    this.token = env.TELEGRAM_BOT_TOKEN || '';
    this.surrogateHelper = env.TELEGRAM_SURROGATE_HELPER || '';
    this.username = (env.TELEGRAM_BOT_USERNAME || 'SeuBot').replace(/^@/, '');
    this.offset = 0; this.running = false; this.states = new Map();
  }
  get configured() { return Boolean(this.token || this.surrogateHelper); }
  async api(method, payload = {}) {
    if (!this.configured) throw new Error('Telegram não configurado');
    if (this.surrogateHelper) {
      const stdout = await new Promise((resolve, reject) => {
        execFile('python3', [this.surrogateHelper, method, JSON.stringify(payload)], { timeout: 40000, maxBuffer: 1048576 }, (err, out, stderr) => err ? reject(new Error(String(stderr || err.message).slice(0,500))) : resolve(out));
      });
      const data = JSON.parse(stdout);
      if (!data.ok) throw new Error(data.description || 'Telegram API erro');
      return data.result;
    }
    const res = await this.fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(data.description || `Telegram HTTP ${res.status}`);
    return data.result;
  }
  menu() {
    return { inline_keyboard: [
      [{ text: '💼 Minha carteira', callback_data: 'wallet' }, { text: '🎁 Indique e ganhe', callback_data: 'invite' }],
      [{ text: '🔗 Meu link', callback_data: 'link' }, { text: '💰 Meus ganhos', callback_data: 'earnings' }],
      [{ text: '🏦 Solicitar saque', callback_data: 'withdraw' }, { text: '🧾 Histórico', callback_data: 'history' }],
      [{ text: '🏆 Ranking', callback_data: 'ranking' }, { text: '🎯 Missões', callback_data: 'missions' }],
      [{ text: '⭐ Meu nível', callback_data: 'level' }, { text: '✅ Verificar conta', callback_data: 'verify' }],
      [{ text: '👥 Entrar no grupo', url: this.groupLink() }, { text: '✅ Confirmar grupo', callback_data: 'check_group' }],
      [{ text: '💳 Depósito', callback_data: 'deposit' }],
      [{ text: '🆘 Suporte', callback_data: 'support' }]
    ]};
  }
  async send(chatId, text, extra = {}) {
    return this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  }
  supportText() {
    const support = this.domain.setting('support_username') || this.env.SUPPORT_USERNAME || '@suporte';
    return `🆘 <b>Suporte</b>\nQualquer informação ou dúvida, só falar com o suporte: ${support}\n\n${TERMS}`;
  }
  profileText(userId) {
    const p = this.domain.profile(userId), w = p.wallet;
    return `💼 <b>Minha carteira</b>\nNível: <b>${p.level.current}</b> (${brl(p.level.reward_cents)}/indicação válida)\nDisponível p/ saque: <b>${brl(w.available_cents)}</b>\nPendente: ${brl(w.pending_cents)}\nEm análise/bloqueado: ${brl(w.blocked_cents)}\nPromocional (não sacável): ${brl(w.promo_cents || 0)}\nCashback (não sacável): ${brl(w.cashback_cents || 0)}\nCrédito loja: ${brl(w.store_credit_cents || 0)}\nDepósitos (saldo separado): ${brl(w.deposit_cents)}\n\nIndicações: ${p.referrals.total || 0} (${p.referrals.valid || 0} válidas)\nTotal em recompensas: ${brl(w.total_rewards_cents)}\nTotal sacado: ${brl(w.total_withdrawn_cents)}`;
  }
  groupLink() { return this.domain.setting('group_link') || this.env.TELEGRAM_GROUP_LINK || 'https://t.me/+d72JYSgXOWpiNGZh'; }
  async isGroupMember(user) {
    const group = this.domain.setting('group_id') || this.env.TELEGRAM_GROUP_ID;
    if (!group) return false;
    const member = await this.api('getChatMember', { chat_id: group, user_id: Number(user.telegram_id) });
    return ['creator','administrator','member','restricted'].includes(member.status);
  }
  inviteLink(user) { return `https://t.me/${this.username}?start=${user.referral_code}`; }

  async handleUpdate(update) {
    if (update.my_chat_member?.chat && ['group','supergroup'].includes(update.my_chat_member.chat.type)) {
      this.domain.updateSettings({ group_id: String(update.my_chat_member.chat.id), group_link: this.groupLink() });
      return;
    }
    if (update.callback_query) return this.handleCallback(update.callback_query);
    const msg = update.message;
    if (!msg?.from || !msg.chat) return;
    if (['group','supergroup'].includes(msg.chat.type)) {
      this.domain.updateSettings({ group_id: String(msg.chat.id), group_link: this.groupLink() });
      if (!String(msg.text || '').startsWith('/start')) return;
    }
    const text = String(msg.text || '').trim();
    const startCode = text.startsWith('/start') ? text.split(/\s+/)[1] : null;
    const { user, created } = this.domain.registerUser({
      telegramId: msg.from.id, username: msg.from.username, firstName: msg.from.first_name, lastName: msg.from.last_name, languageCode: msg.from.language_code, referralCode: startCode
    });
    const state = this.states.get(String(msg.from.id));
    if (state && !text.startsWith('/')) return this.handleState(msg, user, state, text);
    if (text.startsWith('/start') || text === '/menu') {
      await this.send(msg.chat.id, `Olá, ${msg.from.first_name || 'bem-vindo(a)'}! 👋\n<b>NEXA Rewards</b>: convide pessoas e entre no grupo oficial e acompanhe tudo por aqui.\n\n${TERMS}`, { reply_markup: this.menu() });
      if (created && user.referred_by) await this.checkChannel(msg.chat.id, user);
      return;
    }
    if (text === '/suporte') return this.send(msg.chat.id, this.supportText(), { reply_markup: this.menu() });
    if (text === '/carteira') return this.send(msg.chat.id, this.profileText(user.id), { reply_markup: this.menu() });
    return this.send(msg.chat.id, 'Escolha uma opção no menu. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() });
  }
  async handleState(msg, user, state, text) {
    const key = String(msg.from.id);
    try {
      if (state.step === 'verify_cpf') {
        this.states.set(key, { step: 'verify_pix', cpf: text });
        return this.send(msg.chat.id, 'Agora envie sua chave Pix (e-mail, telefone, CPF ou aleatória).');
      }
      if (state.step === 'verify_pix') {
        const r = this.domain.verifyIdentity(user.id, state.cpf, text);
        this.states.delete(key);
        return this.send(msg.chat.id, `✅ Conta verificada. CPF final ${r.cpf_last4}, Pix do tipo ${r.pix_key_type}.`, { reply_markup: this.menu() });
      }
      if (state.step === 'withdraw_amount') {
        if (!(await this.isGroupMember(user).catch(() => false))) throw new Error('Para sacar, entre no grupo oficial e toque em Confirmar grupo.');
        const amount = Math.round(Number(text.replace(/\./g, '').replace(',', '.')) * 100);
        const w = this.domain.requestWithdrawal(user.id, amount);
        this.states.delete(key);
        return this.send(msg.chat.id, `🏦 Saque #${w.id} de ${brl(w.amount_cents)} solicitado.\nEle será analisado e aprovado manualmente pelo administrador, sem taxa para liberar. Qualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.menu() });
      }
      if (state.step === 'coupon_code') {
        this.states.delete(key);
        return this.checkout(chatId => this.send(msg.chat.id, chatId.text, chatId.extra), user, text.trim() === '-' ? null : text.trim());
      }
      if (state.step === 'deposit_amount') {
        const amount = Math.round(Number(text.replace(/\./g, '').replace(',', '.')) * 100);
        const deposit = this.domain.createDeposit(user.id, amount);
        this.states.delete(key);
        if (!this.mp.configured) {
          return this.send(msg.chat.id, `Depósito #${deposit.id} registrado, mas o Mercado Pago ainda não está configurado. Nenhuma cobrança foi gerada e nenhum pagamento foi simulado. Qualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.menu() });
        }
        const payment = await this.mp.createPixPayment({ depositId: deposit.id, amountCents: amount });
        this.domain.attachDepositProvider(deposit.id, payment.id, payment.qr_code, payment.qr_code_base64, payment.ticket_url);
        return this.send(msg.chat.id, `💳 Pix de ${brl(amount)} gerado.\n\n<b>Copia e cola:</b>\n<code>${payment.qr_code || ''}</code>\n\nA confirmação é automática pelo Mercado Pago.`, { reply_markup: this.menu() });
      }
    } catch (e) {
      this.states.delete(key);
      return this.send(msg.chat.id, `⚠️ ${e.message}\nQualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.menu() });
    }
  }
  async checkChannel(chatId, user) {
    const channel = this.domain.setting('channel_id') || this.env.TELEGRAM_CHANNEL_ID;
    if (!channel) return this.send(chatId, 'O canal oficial ainda não foi configurado pelo administrador. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() });
    try {
      const member = await this.api('getChatMember', { chat_id: channel, user_id: Number(user.telegram_id) });
      const isMember = ['creator','administrator','member'].includes(member.status);
      const result = this.domain.validateChannelMembership(user.id, isMember);
      const messages = {
        validated: '✅ Entrada no canal confirmada e indicação validada.',
        pending_budget: '✅ Entrada no canal confirmada. A recompensa aguarda orçamento de campanha reservado; ela não é paga com depósitos de usuários.',
        not_member: `Você ainda não entrou no canal oficial (${channel}). Entre e toque em “Confirmar canal”.`,
        no_referral: '✅ Canal conferido. Você não entrou por link de indicação.',
        already_validated: '✅ Sua indicação já estava validada.',
        invalid: '⚠️ Esta indicação não pôde ser validada pelas regras antifraude. Qualquer informação ou dúvida, só falar com o suporte.'
      };
      return this.send(chatId, messages[result.status] || 'Canal conferido.', { reply_markup: this.menu() });
    } catch (e) {
      return this.send(chatId, `Não consegui conferir o canal agora (${e.message}). O bot precisa ser administrador do canal. Qualquer informação ou dúvida, só falar com o suporte.`, { reply_markup: this.menu() });
    }
  }

  async checkout(sendFn, user, couponCode = null) {
    const order = this.domain.checkout(user.id, { couponCode });
    if (!this.mp.configured) {
      return sendFn({ text: `📦 Pedido #${order.id} criado: <b>${brl(order.total_cents)}</b> aguardando pagamento.\nMercado Pago ainda não configurado — nenhuma cobrança foi gerada nem simulada. Qualquer informação ou dúvida, só falar com o suporte.`, extra: { reply_markup: this.menu() } });
    }
    const payment = await this.mp.createPixPayment({ orderId: order.id, amountCents: order.total_cents });
    this.domain.attachOrderProvider(order.id, payment.id, payment.qr_code, payment.qr_code_base64, payment.ticket_url);
    return sendFn({ text: `📦 Pedido #${order.id}: <b>${brl(order.total_cents)}</b>\n\n<b>Pix copia e cola:</b>\n<code>${payment.qr_code || ''}</code>\n\nConfirmação automática pelo Mercado Pago.`, extra: { reply_markup: this.menu() } });
  }
  storeKeyboard(products) {
    const rows = products.slice(0, 20).map(p => [{ text: `${p.featured ? '⭐ ' : ''}${p.name} — ${brl(p.price_cents)}${p.kind === 'physical' ? ` (estoque ${p.stock})` : ' (digital)'}`, callback_data: `addcart:${p.id}` }]);
    rows.push([{ text: '🛒 Ver carrinho / finalizar', callback_data: 'cart' }]);
    rows.push([{ text: '⬅️ Menu', callback_data: 'menu' }]);
    return { inline_keyboard: rows };
  }
  async handleCallback(cb) {
    const from = cb.from, chatId = cb.message.chat.id;
    const { user } = this.domain.registerUser({ telegramId: from.id, username: from.username, firstName: from.first_name, lastName: from.last_name, languageCode: from.language_code });
    await this.api('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    const action = cb.data;
    if (action === 'wallet' || action === 'earnings') return this.send(chatId, this.profileText(user.id), { reply_markup: this.menu() });
    if (action === 'invite' || action === 'link') {
      const reward = brl(this.domain.levelRewardCents(user.id));
      return this.send(chatId, `🎁 <b>Indique e ganhe</b>\nRecompensa atual por indicação válida: <b>${reward}</b>, somente com orçamento de campanha reservado e após validação no canal/antifraude. Sem ganho garantido.\n\nSeu link:\n${this.inviteLink(user)}`, { reply_markup: this.menu() });
    }
    if (action === 'history') {
      const rows = this.domain.history(user.id, 15);
      const text = rows.length ? rows.map(t => `${t.created_at} • ${t.description || t.type}: ${brl(t.amount_cents)}`).join('\n') : 'Nenhuma movimentação ainda.';
      return this.send(chatId, `🧾 <b>Histórico financeiro</b>\n${text}`, { reply_markup: this.menu() });
    }
    if (action === 'ranking') {
      return this.send(chatId, '🏆 <b>Ranking</b> — escolha o período:', { reply_markup: { inline_keyboard: [
        [{ text: 'Diário', callback_data: 'ranking:day' }, { text: 'Semanal', callback_data: 'ranking:week' }],
        [{ text: 'Mensal', callback_data: 'ranking:month' }, { text: 'Geral', callback_data: 'ranking:all' }]] } });
    }
    if (action === 'verify') {
      this.states.set(String(from.id), { step: 'verify_cpf' });
      return this.send(chatId, 'Envie seu CPF (somente para verificação antifraude e saque).');
    }
    if (action === 'check_group') {
      const ok = await this.isGroupMember(user).catch(() => false);
      return this.send(chatId, ok ? '✅ Grupo confirmado. Você já pode solicitar saque quando tiver saldo.' : 'Você ainda não está no grupo oficial ou o bot ainda não foi adicionado como administrador. Entre pelo botão Entrar no grupo e confirme de novo.', { reply_markup: this.menu() });
    }
    if (action === 'withdraw') {
      const ok = await this.isGroupMember(user).catch(() => false);
      if (!ok) return this.send(chatId, 'Para sacar, é obrigatório estar no grupo oficial. Toque em Entrar no grupo, entre e depois em Confirmar grupo.', { reply_markup: this.menu() });
      this.states.set(String(from.id), { step: 'withdraw_amount' });
      return this.send(chatId, 'Digite o valor do saque em reais. Limite: R$ 2,50 por saque, com liberação manual do administrador.');
    }
    if (action === 'deposit') {
      this.states.set(String(from.id), { step: 'deposit_amount' });
      return this.send(chatId, '💳 <b>Depósito</b>\nDigite o valor em reais para gerar o QR Code Pix.');
    }
    if (action === 'check_channel') return this.checkChannel(chatId, user);

    if (action === 'menu') return this.send(chatId, 'Menu principal. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() });
    if (action === 'level') {
      const info = this.domain.levelInfo(user.id);
      this.domain.checkLevelEligibility(user.id);
      const fresh = this.domain.levelInfo(user.id);
      return this.send(chatId, `⭐ <b>Meu nível: ${fresh.current}</b>\nRecompensa: ${brl(fresh.reward_cents)} por indicação válida\nIndicações válidas: ${fresh.valid_referrals}\n${fresh.next ? `Próximo nível: ${fresh.next.name} (${brl(fresh.next.reward_cents)}) — faltam ${fresh.next.remaining} indicações válidas.` : 'Você está no nível máximo.'}\n${fresh.pending_request ? `\n⏳ Evolução para ${fresh.pending_request.to_level} aguardando aprovação manual do administrador.` : '\nA evolução de nível nunca é automática: exige aprovação manual.'}`, { reply_markup: this.menu() });
    }
    if (action === 'missions') {
      const rows = this.domain.listMissions(user.id).filter(m => m.active);
      if (!rows.length) return this.send(chatId, '🎯 Nenhuma missão ativa no momento.', { reply_markup: this.menu() });
      const kb = rows.slice(0, 20).map(m => [{ text: `${m.completed ? '✅' : '🎯'} ${m.title} (${m.progress}/${m.goal_target})${m.reward_cents ? ' • ' + brl(m.reward_cents) + ' promo' : ''}`, callback_data: `claim:${m.id}` }]);
      kb.push([{ text: '⬅️ Menu', callback_data: 'menu' }]);
      return this.send(chatId, '🎯 <b>Central de missões</b>\nToque numa missão concluída para resgatar o crédito promocional (não sacável).', { reply_markup: { inline_keyboard: kb } });
    }
    if (action.startsWith('claim:')) {
      try { const r = this.domain.claimMission(user.id, Number(action.split(':')[1]));
        return this.send(chatId, r.status === 'completed' ? '✅ Missão resgatada!' : 'Essa missão já foi resgatada.', { reply_markup: this.menu() });
      } catch (e) { return this.send(chatId, `⚠️ ${e.message}`, { reply_markup: this.menu() }); }
    }
    if (['store','orders','cart','checkout'].includes(action) || action.startsWith('add:')) return this.send(chatId, 'Opção indisponível.', { reply_markup: this.menu() });
    if (false && action === 'store') {
      const products = this.domain.listProducts();
      if (!products.length) return this.send(chatId, '🛍️ A loja ainda não tem produtos ativos.', { reply_markup: this.menu() });
      const text = products.slice(0, 20).map(p => `• <b>${p.name}</b>${p.category_name ? ` (${p.category_name})` : ''} — ${brl(p.price_cents)}${p.description ? `\n  ${p.description}` : ''}`).join('\n');
      return this.send(chatId, `🛍️ <b>Loja virtual</b>\n${text}\n\nToque num produto para adicionar ao carrinho.`, { reply_markup: this.storeKeyboard(products) });
    }
    if (action.startsWith('addcart:')) {
      try { const cart = this.domain.addToCart(user.id, Number(action.split(':')[1]), 1);
        return this.send(chatId, `🛒 Adicionado! Carrinho: ${cart.items.length} item(ns), subtotal ${brl(cart.subtotal_cents)}.`, { reply_markup: { inline_keyboard: [[{ text: '🛒 Ver carrinho / finalizar', callback_data: 'cart' }], [{ text: '🛍️ Continuar comprando', callback_data: 'store' }]] } });
      } catch (e) { return this.send(chatId, `⚠️ ${e.message}`, { reply_markup: this.menu() }); }
    }
    if (action === 'cart') {
      const cart = this.domain.cart(user.id);
      if (!cart.items.length) return this.send(chatId, '🛒 Carrinho vazio.', { reply_markup: this.menu() });
      const text = cart.items.map(i => `• ${i.name} x${i.quantity} — ${brl(i.price_cents * i.quantity)}`).join('\n');
      return this.send(chatId, `🛒 <b>Carrinho</b>\n${text}\nSubtotal: <b>${brl(cart.subtotal_cents)}</b>`, { reply_markup: { inline_keyboard: [
        [{ text: '✅ Finalizar com Pix', callback_data: 'checkout' }],
        [{ text: '🎟️ Usar cupom', callback_data: 'coupon' }],
        [{ text: '🛍️ Continuar comprando', callback_data: 'store' }]] } });
    }
    if (action === 'coupon') {
      this.states.set(String(from.id), { step: 'coupon_code' });
      return this.send(chatId, 'Digite o código do cupom (ou - para finalizar sem cupom).');
    }
    if (action === 'checkout') {
      try { return await this.checkout(({ text, extra }) => this.send(chatId, text, extra), user, null); }
      catch (e) { return this.send(chatId, `⚠️ ${e.message}`, { reply_markup: this.menu() }); }
    }
    if (action === 'orders') {
      const rows = this.domain.userOrders(user.id);
      const text = rows.length ? rows.map(o => `#${o.id} • ${o.status} • ${brl(o.total_cents)} • ${o.created_at}${o.tracking_code ? ` • rastreio ${o.tracking_code}` : ''}`).join('\n') : 'Nenhum pedido ainda.';
      return this.send(chatId, `📦 <b>Meus pedidos</b>\n${text}`, { reply_markup: this.menu() });
    }
    if (action.startsWith('ranking:')) {
      const period = action.split(':')[1];
      const rows = this.domain.ranking(period, 10);
      const labels = { day: 'diário', week: 'semanal', month: 'mensal', all: 'geral' };
      const text = rows.map((r, i) => `${i + 1}. ${r.username ? '@' + r.username : r.first_name || 'Usuário'} (${r.level || 'Bronze'}) — ${r.valid_referrals} válidas`).join('\n');
      return this.send(chatId, `🏆 <b>Ranking ${labels[period] || period}</b>\n${text || 'Ainda sem indicações válidas.'}`, { reply_markup: this.menu() });
    }
    if (action === 'support') return this.send(chatId, this.supportText(), { reply_markup: this.menu() });
    return this.send(chatId, 'Opção não reconhecida. Qualquer informação ou dúvida, só falar com o suporte.', { reply_markup: this.menu() });
  }
  async notify(telegramId, text) { if (this.configured) return this.send(telegramId, text); }
  async startPolling() {
    if (!this.configured) { console.log('[telegram] token ausente; bot desativado'); return; }
    this.running = true;
    console.log('[telegram] polling iniciado');
    while (this.running) {
      try {
        const updates = await this.api('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message','callback_query','my_chat_member'] });
        for (const u of updates) { this.offset = u.update_id + 1; await this.handleUpdate(u); }
      } catch (e) {
        console.error('[telegram]', e.message);
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
  stop() { this.running = false; }
}
module.exports = { TelegramBot, TERMS };
