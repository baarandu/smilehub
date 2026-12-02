-- ============================================================
-- Preflight de 20261202_nfse_fase2_delete_group.sql (rodar no SQL Editor de
-- prod ANTES de aplicar a migration). Só leitura. Uma linha de resumo:
--   * trigger_nfse_active_note_ok: o trigger da fase 2 existe (senão a
--     migration aborta com NFSE_MIGRATION_ORDER);
--   * funcoes_ja_existem: delete_income_group/hard_delete_budget já criadas
--     (reaplicação é idempotente);
--   * marcacoes_externas_por_pagamento: marcações "emitida fora do sistema"
--     com pagamento — as que o trigger R10 deixa inertes se o pagamento for
--     excluído (nenhuma é alterada agora);
--   * marcacoes_por_pagamento_com_orcamento: dessas, quantas têm orçamento ou
--     dente preenchido (as que virariam marcação ampla sem o R10);
--   * marcacoes_em_orcamentos_na_lixeira: marcações externas de orçamentos
--     na lixeira — "excluir definitivamente" passa a PRESERVÁ-las (sem
--     orçamento/dente) em vez de apagá-las (decisão do usuário, I1);
--   * pagamentos_com_nota_ativa_do_app: pagamentos que o trigger já impede de
--     excluir (as funções novas também recusam o grupo/orçamento inteiro).
-- ============================================================
SELECT
  EXISTS (SELECT 1 FROM pg_trigger
          WHERE tgrelid = 'public.financial_transactions'::regclass
            AND tgname = 'trg_nfse_block_payment_delete' AND NOT tgisinternal) AS trigger_nfse_active_note_ok,
  (to_regprocedure('public.delete_income_group(uuid,text)') IS NOT NULL
   OR to_regprocedure('public.hard_delete_budget(uuid)') IS NOT NULL) AS funcoes_ja_existem,
  (SELECT count(*) FROM public.nfse_documents
   WHERE issued_externally AND financial_transaction_id IS NOT NULL) AS marcacoes_externas_por_pagamento,
  (SELECT count(*) FROM public.nfse_documents
   WHERE issued_externally AND financial_transaction_id IS NOT NULL
     AND (budget_id IS NOT NULL OR tooth_index IS NOT NULL)) AS marcacoes_por_pagamento_com_orcamento,
  (SELECT count(*) FROM public.nfse_documents n
   JOIN public.budgets b ON b.id = n.budget_id
   WHERE n.issued_externally AND b.deleted_at IS NOT NULL) AS marcacoes_em_orcamentos_na_lixeira,
  (SELECT count(DISTINCT financial_transaction_id) FROM public.nfse_documents
   WHERE issuer_id IS NOT NULL AND financial_transaction_id IS NOT NULL
     AND ((environment = 'production' AND status IN ('processing', 'pending_check', 'queued', 'issued'))
          OR (environment = 'test' AND status IN ('processing', 'pending_check', 'queued')))) AS pagamentos_com_nota_ativa_do_app;
