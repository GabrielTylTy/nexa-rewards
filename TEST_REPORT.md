# Relatório de testes — 22/12/2026 (expansão plataforma)

Comandos executados localmente:

```bash
npm run check
npm test
```

Resultado: **13 testes aprovados, 0 falhas** (8 originais preservados + 5 novos em `tests/expansion.test.js`).

## Cobertura original (preservada)
- Validação de CPF e chave Pix.
- Indicação sem orçamento reservado fica pendente e não credita; ao financiar, libera.
- Depósito confirmado fica em saldo separado e não financia recompensa.
- Duplicidade/autoindicação não gera segunda recompensa.
- Saque sempre manual, sem taxa; recusar devolve; aprovar não marca pago sozinho.
- Regra inicial: R$ 0,50/indicação, primeiro saque após 5 válidas limitado a R$ 2,50, teto R$ 20/solicitação.
- Webhook Mercado Pago: assinatura HMAC, consulta do pagamento, idempotência, assinatura inválida recusada.
- Payouts desabilitados não simulam transferência.

## Cobertura nova
- **Níveis**: com 11 indicações válidas cria solicitação para Prata, usuário permanece Bronze e a 12ª indicação ainda paga R$ 0,50; após aprovação manual vira Prata e a próxima paga R$ 1,00.
- **Teto R$ 25**: crédito promocional de R$ 25,01 é bloqueado; R$ 25,00 credita em saldo promocional não sacável; missão acima do teto é recusada.
- **Loja**: categoria, produto, carrinho, cupom de 10%, checkout, baixa de estoque, confirmação de pagamento do pedido, cashback de 10% em saldo separado não sacável, idempotência e cancelamento devolvendo estoque.
- **Missões/campanhas**: missão configurável com meta de indicações, resgate único em saldo promocional, campanha cadastrada, ranking diário/semanal/mensal/geral, notificações registradas e perfil completo.
- **HTTP/admin**: `/health`, login, todas as seções admin (dashboard, níveis, usuários, perfil completo, saques, indicações, categorias, produtos, pedidos, cupons, missões, campanhas, antifraude, auditoria, notificações, ranking) e **Aprovar e Pagar** sem Payouts habilitado: saque fica `approved_pending_payout`, retorna a limitação e **não** é marcado pago.
- **Migração**: banco com schema antigo (usuário + saque pago) foi aberto pelo novo código preservando os dados, ganhando nível Bronze padrão e aceitando os novos status de saque.

## Não testado (depende de credenciais/ambiente externo)
- BotFather/canal real e envio real de mensagens/notificações no Telegram.
- Cobrança Pix real do Mercado Pago e webhook público HTTPS.
- Payouts habilitado na conta (contrato da API precisa validação com a conta real).
- Frete/rastreio de transportadora (campo de rastreio é manual no painel).
