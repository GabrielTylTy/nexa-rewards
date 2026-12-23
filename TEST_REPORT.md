# Relatório de testes — NEXA Rewards v2.1.0

Comandos: `npm run check` e `npm test` — **16 testes aprovados, 0 falhas**.

## Cobertura
- CPF/Pix, indicação sem orçamento pendente, orçamento não usa depósitos, duplicidade.
- Saque manual: recusar devolve, aprovar não paga sozinho, webhook Pix idempotente,
  payouts desabilitados não simulam transferência.
- Regra inicial: R$ 0,50/indicação, primeiro saque após 5 válidas, taxa de 25%
  (R$ 2,50 → taxa R$ 0,63, líquido R$ 1,87).
- Níveis: evolução nunca automática; aprovação manual libera recompensa e nova faixa.
- **Faixas de saque**: Bronze R$ 2,50 bruto (pago+pendente consome a faixa), Prata total
  R$ 5,00 após aprovação; saldo não é confiscado pelo limite.
- **Sem loja/e-commerce**: dashboard sem pedidos/produtos, painel sem Loja/Pedidos e
  rotas admin de categorias/produtos/pedidos/cupons retornam 404.
- **20 missões**: seed idempotente (4/nível), depósito opcional, perfil, áreas do bot,
  link, indicações, dias ativos, bloqueio por nível e campanha só com validação admin.
- **Grupo oficial**: registro de verificações, status membros/fora e última checagem.
- **Menu exato**: Meu perfil, Minhas indicações, Minha carteira, Sacar dinheiro,
  Meu nível, Missões, Ranking, Histórico financeiro, Grupo oficial, Suporte.
- HTTP/admin: health, login, seções (dashboard, níveis, usuários, saques, indicações,
  grupo, missões, campanhas, antifraude, auditoria, notificações, ranking) e
  Aprovar e Pagar sem Payouts não marca pago.

## Não testado (depende de ambiente externo)
- Grupo/canal reais do Telegram (exige ID numérico e bot com permissão de consultar membros).
- Pix real de produção e webhook público HTTPS do Mercado Pago.
- Payouts habilitado (contrato precisa validação com a conta real).
