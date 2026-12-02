-- ============================================================
-- Preflight de 20261202_nfse_fase2_credit_deposit.sql (rodar no SQL Editor de prod
-- ANTES de aplicar a migration). Só lê; uma linha de resultado.
--
-- Mostra:
--   * quantos depósitos de 'Crédito do Paciente' passam a ser pendência de
--     nota (data >= corte do emissor da clínica e sem nota de produção por
--     pagamento ou orçamento + dente) — hoje deve ser 0 ou quase, porque o
--     corte é recente;
--   * quantos depósitos ficam fora por estarem antes do corte ou sem corte
--     (continuam fora: histórico não muda);
--   * o md5 das 3 funções que a migration recria. Guarde: depois do
--     rollback (rollback/20261202_nfse_fase2_credit_deposit_down.sql) o md5 tem que
--     voltar a ser exatamente este.
-- ============================================================

SELECT
  (SELECT count(*) FROM public.nfse_issuers WHERE kind = 'account') AS emissores,
  (SELECT count(*) FROM public.nfse_issuers
    WHERE kind = 'account' AND app_emission_start_date IS NOT NULL) AS emissores_com_corte,

  (SELECT count(*)
     FROM public.financial_transactions ft
     JOIN public.nfse_issuers i ON i.clinic_id = ft.clinic_id AND i.kind = 'account'
    WHERE ft.type = 'income'
      AND ft.category = 'Crédito do Paciente'
      AND i.app_emission_start_date IS NOT NULL
      AND ft.date >= i.app_emission_start_date
      AND NOT EXISTS (
        SELECT 1 FROM public.nfse_documents n
        WHERE n.clinic_id = ft.clinic_id
          AND n.environment = 'production'
          AND n.status IN ('issued', 'substituted')
          AND (n.financial_transaction_id = ft.id
               OR (n.budget_id = ft.related_entity_id AND n.tooth_index IS NOT NULL
                   AND n.tooth_index = ft.tooth_index)))
  ) AS depositos_que_entram_na_lista,

  (SELECT count(*)
     FROM public.financial_transactions ft
     LEFT JOIN public.nfse_issuers i ON i.clinic_id = ft.clinic_id AND i.kind = 'account'
    WHERE ft.type = 'income'
      AND ft.category = 'Crédito do Paciente'
      AND (i.app_emission_start_date IS NULL OR ft.date IS NULL OR ft.date < i.app_emission_start_date)
  ) AS depositos_que_continuam_fora,

  (SELECT string_agg(p.proname || '=' || md5(pg_get_functiondef(p.oid)), ' | ' ORDER BY p.proname)
     FROM pg_proc p
     JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.proname IN ('get_payments_without_nfse', 'get_accountant_checklist', 'nfse_payment_blocks_for_issuer')
  ) AS md5_definicoes_atuais;
