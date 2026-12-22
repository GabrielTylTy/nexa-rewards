# NEXA Rewards — Telegram + Mercado Pago

Plataforma local funcional: bot Telegram (polling), painel admin web, SQLite real, ledger,
indicações com validação de canal, **níveis com aprovação manual**, carteira com saldos separados,
**loja virtual** (categorias/produtos/estoque/carrinho/cupons/pedidos/cashback promocional),
**missões e campanhas configuráveis**, ranking diário/semanal/mensal/geral, notificações,
perfil completo do usuário, antifraude, depósitos Pix via Mercado Pago (quando configurado) e
**saque sempre com aprovação manual**.

## Regras de segurança/legitimidade implementadas

- **Sem taxa para liberar saque** (não existe cobrança de R$ 5 no segundo saque nem em nenhum saque).
- **Saque sempre manual**: solicitar → admin aprova/recusa (rejeitar exige justificativa) → botão **Aprovar e Pagar** só inicia payout se o Mercado Pago Payouts estiver realmente habilitado/configurado; sem isso fica aprovado aguardando pagamento manual e **nunca é marcado pago sem confirmação**.
- **Níveis com aprovação manual**: Bronze (1–10, R$ 0,50) • Prata (11–30, R$ 1,00) • Ouro (31–60, R$ 1,50) • Diamante (61–100, R$ 2,00) • Elite (101+, R$ 2,50). Ao atingir a meta, cria solicitação em “Aprovação de níveis”; o usuário permanece no nível atual até o admin aprovar.
- **Teto de lançamento R$ 25,00**: nenhum crédito promocional/missão/cashback individual acima de `MAX_CREDIT_ENTRY_CENTS=2500` é lançado.
- **Saldos separados**: disponível (sacável), pendente, bloqueado, promocional, cashback, crédito de loja e depósitos. Promocional/cashback **não são sacáveis**.
- **Recompensa de R$ 0,50 só com orçamento de campanha reservado**: sem orçamento, a indicação fica `pending_budget` e não credita. Ao aumentar o orçamento no painel, pendências são liberadas em ordem.
- **Depósito opcional e separado**: saldo de depósito não financia recompensas e não é requisito para saque.
- **Sem promessa de ganho garantido**; termos exibidos no bot e em `/terms`.
- Suporte no bot: **“Qualquer informação ou dúvida, só falar com o suporte.”**

## Rodar localmente

Requer Node.js 22.5+ (usa `node:sqlite`, sem dependências npm).

```bash
cd ~/workspace/indique-e-ganhe-telegram
cp .env.example .env
# edite .env: ADMIN_PASSWORD, SESSION_SECRET e, quando tiver, tokens/canal
npm test
npm start
```

- Painel: `http://localhost:3000/admin`
- Saúde: `http://localhost:3000/health`
- Webhook Mercado Pago: `POST /webhooks/mercadopago` (precisa HTTPS público em produção)

Sem `TELEGRAM_BOT_TOKEN`, o servidor/painel sobem e o bot fica desativado.
Sem `MP_ACCESS_TOKEN`, depósitos são registrados como aguardando configuração — nenhuma cobrança é simulada.

## Configuração para produção

1. **BotFather**: criar bot, guardar token só no `.env`/cofre, definir `TELEGRAM_BOT_USERNAME`.
2. **Canal oficial**: adicionar o bot como administrador do canal e definir `TELEGRAM_CHANNEL_ID` (`@canal` ou `-100...`). A validação usa `getChatMember`.
3. **Suporte**: definir `SUPPORT_USERNAME=@seusuporte`.
4. **Orçamento**: no painel, reservar `campaign_budget_cents` com dinheiro real da campanha antes de divulgar. Ex.: R$ 250,00 = `25000` (até 500 recompensas de R$ 0,50).
5. **Mercado Pago recebimentos**: criar aplicação, preencher `MP_ACCESS_TOKEN`, `MP_PUBLIC_KEY`, `MP_WEBHOOK_SECRET`, testar em ambiente de testes e apontar webhook para `https://SEU-DOMINIO/webhooks/mercadopago`.
6. **Payouts**: ficam desabilitados (`MP_PAYOUTS_ENABLED=false`) até habilitação formal e validação do contrato da conta. Até lá, pague manualmente após aprovar e registre a referência em “Marcar pago manualmente”.
7. **Hospedagem HTTPS**: VPS/serviço Node com HTTPS, processo persistente, backup do SQLite e segredos fora do código. Para escala maior, migrar SQLite → PostgreSQL e polling → webhook do Telegram.
8. **Jurídico/LGPD**: publicar termos, privacidade, regras da campanha, prazo de pagamento manual e canal de contestação antes de operar com público.

## Estrutura

- `src/domain.js` — regras financeiras, indicações, níveis/aprovação manual, orçamento, carteira, saque manual, loja/pedidos/cupons/cashback, missões/campanhas, notificações, perfil completo, antifraude.
- `src/mercadopago.js` — `MercadoPagoService`: Pix recebimentos, consulta, assinatura de webhook idempotente, payouts preparados/desabilitados.
- `src/telegram.js` — bot polling, menus inline (carteira, indique, link, ganhos, saque, histórico, ranking por período, missões, loja/carrinho/checkout Pix, pedidos, nível, verificação, suporte), `getChatMember`.
- `src/server.js` — HTTP, painel admin com login por senha via env + sessão assinada, APIs e webhook.
- `src/db.js` — SQLite com migração aditiva que preserva dados existentes. Tabelas: `users`, `referrals`, `wallets`, `wallet_transactions`, `deposits`, `withdrawals`, `payment_events`, `payout_transactions`, `fraud_alerts`, `admin_audit_logs`, `missions`, `settings`, `level_requests`, `categories`, `products`, `cart_items`, `coupons`, `orders`, `order_items`, `coupon_redemptions`, `cashback_transactions`, `campaigns`, `mission_completions`, `notifications`.
- `public/` — painel admin responsivo.
- `tests/` — testes automatizados.

## Valores padrão

- Recompensa: R$ 0,50 (`REWARD_CENTS=50`)
- Orçamento inicial: R$ 0 (`CAMPAIGN_BUDGET_CENTS=0`) — proposital, para não prometer sem reserva.
- Saque mínimo: R$ 2,50 (`MIN_WITHDRAW_CENTS=250`); primeiro saque após 5 indicações válidas e limitado a R$ 2,50; liberações seguintes manuais, teto de R$ 20,00 por solicitação (`MAX_WITHDRAW_CENTS=2000`)
- Retenção da recompensa: 24h (`RETENTION_HOURS=24`), depois libera de pendente para disponível.
- Teto por lançamento promocional: R$ 25,00 (`MAX_CREDIT_ENTRY_CENTS=2500`).
- Cashback: desligado por padrão (`CASHBACK_PERCENT=0`, `CASHBACK_BUDGET_CENTS=0`); ao ligar, exige orçamento próprio e credita em saldo promocional separado.

Todos podem ser alterados no painel.
