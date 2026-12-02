-- ============================================================
-- Preflight de 20261202_nfse_fase2_mark_per_payment.sql (rodar no SQL Editor de
-- prod ANTES de aplicar a migration). Só lê; uma linha de resultado.
--
-- Mostra:
--   * externas_com_pagamento: marcações externas que já têm
--     financial_transaction_id (em 02/12 eram 0; as 595 antigas não têm).
--     Só elas mudam de comportamento (passam a cobrir só o próprio pagamento);
--   * emissores_com_corte: com 0, a regra R12 (vínculo amplo só antes do
--     corte) não muda nada hoje — lista, checklist e bloqueios ficam iguais;
--   * pagamentos_que_voltam_a_lista: receitas que hoje somem da lista só pelo
--     vínculo amplo (orçamento + dente / descrição) e voltam depois da
--     migration (por marcação com pagamento ou por estarem a partir do
--     corte). Esperado 0 enquanto não houver corte nem marcação nova;
--   * o md5 das 3 funções que a migration recria. Guarde: depois do rollback
--     (rollback/20261202_nfse_fase2_mark_per_payment_down.sql) o md5 tem que
--     voltar a ser exatamente este.
-- ============================================================

SELECT
  (SELECT count(*) FROM public.nfse_documents
    WHERE issued_externally AND financial_transaction_id IS NOT NULL) AS externas_com_pagamento,
  (SELECT count(*) FROM public.nfse_documents
    WHERE issued_externally AND financial_transaction_id IS NULL) AS externas_antigas,
  (SELECT count(*) FROM public.nfse_issuers
    WHERE kind = 'account' AND app_emission_start_date IS NOT NULL) AS emissores_com_corte,

  (SELECT count(*)
     FROM public.financial_transactions ft
    WHERE ft.type = 'income'
      -- hoje coberta só pelo vínculo amplo…
      AND EXISTS (
        SELECT 1 FROM public.nfse_documents n
        WHERE n.clinic_id = ft.clinic_id
          AND n.environment = 'production'
          AND n.status IN ('issued', 'substituted')
          AND n.financial_transaction_id IS DISTINCT FROM ft.id
          AND n.budget_id = ft.related_entity_id
          AND ((n.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL AND n.tooth_index = ft.tooth_index)
               OR (n.issued_externally AND n.service_description IS NOT NULL
                   AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%')))
      -- …sem nota pelo próprio pagamento…
      AND NOT EXISTS (
        SELECT 1 FROM public.nfse_documents n
        WHERE n.clinic_id = ft.clinic_id AND n.environment = 'production'
          AND n.status IN ('issued', 'substituted') AND n.financial_transaction_id = ft.id)
      -- …e que a regra nova deixa de cobrir
      AND NOT EXISTS (
        SELECT 1 FROM public.nfse_documents n
        WHERE n.clinic_id = ft.clinic_id
          AND n.environment = 'production'
          AND n.status IN ('issued', 'substituted')
          AND n.budget_id = ft.related_entity_id
          AND NOT (n.issued_externally AND n.financial_transaction_id IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM public.nfse_issuers i
                          WHERE i.clinic_id = ft.clinic_id AND i.kind = 'account'
                            AND i.app_emission_start_date IS NOT NULL
                            AND ft.date >= i.app_emission_start_date)
          AND ((n.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL AND n.tooth_index = ft.tooth_index)
               OR (n.issued_externally AND n.service_description IS NOT NULL
                   AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%')))
  ) AS pagamentos_que_voltam_a_lista,

  (SELECT string_agg(p.proname || '=' || md5(pg_get_functiondef(p.oid)), ' | ' ORDER BY p.proname)
     FROM pg_proc p
     JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.proname IN ('get_payments_without_nfse', 'get_accountant_checklist', 'nfse_payment_blocks_for_issuer')
  ) AS md5_definicoes_atuais;
