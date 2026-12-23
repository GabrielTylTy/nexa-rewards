# NEXA Rewards — Telegram + Mercado Pago

Plataforma de **indicações, níveis, missões, recompensas e carteira digital** no Telegram.
**Não há loja virtual, e-commerce, catálogo, carrinho, checkout de compras nem sistema de vendas**
(tabelas históricas de loja permanecem no SQLite apenas para não apagar dados antigos, sem uso).

Stack atual (pragmática): Node.js 22.5+ sem dependências npm, SQLite real (`node:sqlite`),
bot por polling, painel admin web e Mercado Pago para depósitos Pix. Migração para
TypeScript/PostgreSQL/Redis/React é etapa futura, não necessária para operar/testar agora.

## Menu do bot

Meu perfil • Minhas indicações • Minha carteira (depósito Pix fica aqui dentro) •
Sacar dinheiro • Meu nível • Missões • Ranking • Histórico financeiro • Grupo oficial • Suporte.

## Regras implementadas

- **Indicações**: link exclusivo, anti-autoindicação/duplicidade, recompensa só com
  **orçamento de campanha reservado** (depósitos de usuários nunca financiam recompensas),
  validação no canal oficial/antifraude e retenção configurável.
- **Níveis com aprovação manual**: Bronze R$ 0,50 • Prata R$ 1,00 • Ouro R$ 1,50 •
  Diamante R$ 2,00 • Elite R$ 2,50 por indicação válida. Cumprir a meta cria solicitação;
  o usuário permanece no nível atual até o admin aprovar em “Aprovação de níveis”.
- **Faixas de saque por nível aprovado**: cada nível libera **R$ 2,50 bruto** —
  Bronze até R$ 2,50, Prata até R$ 5,00, Ouro até R$ 7,50, Diamante até R$ 10,00,
  Elite até R$ 12,50 — contando **pago + pendente**. Limite não apaga/confisca saldo.
- **Primeiro saque** após 5 indicações válidas, teto de R$ 2,50 por solicitação,
  **taxa de saque de 25%** informada antes (R$ 2,50 → taxa R$ 0,63, líquido R$ 1,87) e
  **aprovação manual obrigatória**. “Aprovar e Pagar” só inicia payout se o Mercado Pago
  Payouts estiver realmente habilitado/validado; sem isso fica aprovado aguardando
  pagamento manual e nunca é marcado pago sem confirmação.
- **Grupo oficial obrigatório para sacar**: verificação via `getChatMember`
  (creator/administrator/member, ou restricted com `is_member`), botões ENTRAR NO GRUPO /
  VERIFICAR PARTICIPAÇÃO, registro de cada verificação e status no painel.
  Sair do grupo não apaga saldo/recompensas; só bloqueia novos pedidos de saque.
  O link de convite não substitui o **ID numérico** (`TELEGRAM_GROUP_ID`/painel).
- **20 missões iniciais** (4 por nível, seed idempotente, recompensa 0 até o admin definir):
  depósito voluntário confirmado (opcional, nunca requisito), perfil verificado,
  áreas do bot, link de indicação, indicações acumuladas, dias ativos e
  campanha com validação manual do administrador. Missão de nível superior fica bloqueada.
- **Carteira/ledger**: disponível, pendente, reservado em saque, promocional não sacável
  e depósitos em saldo separado; histórico financeiro auditável e idempotente.
- **Depósitos Pix**: QR Code/copia e cola via Mercado Pago quando configurado, webhook com
  assinatura validada e confirmação só após consulta do pagamento. Sem credencial, nada é simulado.
- Ranking diário/semanal/mensal/geral, notificações, perfil completo, antifraude e auditoria.
- Suporte no bot: **“Qualquer informação ou dúvida, só falar com o suporte.”**

## Rodar localmente

```bash
cd ~/workspace/indique-e-ganhe-telegram
cp .env.example .env   # ADMIN_PASSWORD, SESSION_SECRET e tokens só no .env/cofre
npm test
npm start
```

- Painel: `http://localhost:3000/admin` • Saúde: `http://localhost:3000/health`
- Webhook Mercado Pago: `POST /webhooks/mercadopago` (HTTPS público em produção)

## Produção (pendências externas)

1. Token do bot só em variável de ambiente/cofre; `TELEGRAM_BOT_USERNAME` definido.
2. Grupo oficial: bot como administrador (ou permissão de consultar membros),
   `TELEGRAM_GROUP_ID` numérico e link de convite configurados no painel/ambiente.
3. Canal oficial para validação de indicações (`TELEGRAM_CHANNEL_ID`), se usado.
4. Orçamento de campanha reservado no painel antes de divulgar recompensas.
5. Mercado Pago: credenciais de produção e webhook HTTPS para Pix pagável;
   Payouts só após habilitação formal/validação do contrato.
6. Hospedagem HTTPS persistente com backup do SQLite; escala maior pede PostgreSQL/webhook.
7. Termos, privacidade/LGPD, regras e prazo de pagamento manual publicados.

## Estrutura

- `src/domain.js` — indicações, níveis/faixas, missões, carteira, saque manual, grupo, antifraude.
- `src/telegram.js` — bot polling, menu principal, `getChatMember`, depósito dentro da carteira.
- `src/mercadopago.js` — Pix de depósito, webhook idempotente, payouts preparados/desabilitados.
- `src/server.js` — HTTP, painel admin, APIs (sem rotas de loja/pedidos) e webhook.
- `src/db.js` — SQLite com migração aditiva que preserva dados existentes.
- `public/` — painel admin responsivo (dashboard sem loja/pedidos, grupo oficial, missões por nível).
- `tests/` — testes automatizados (`npm test`).
