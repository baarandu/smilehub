-- ============================================================
-- Preflight de 20261202_nfse_fase2_zero_amount.sql (rodar no SQL Editor de
-- prod ANTES de aplicar a migration). Só lê; uma linha de resultado.
--
-- Mostra:
--   * receitas_valor_zero_ou_negativo: todas as receitas com amount <= 0
--     (ou nulo), em todas as clínicas e meses;
--   * saem_da_lista: dessas, as que hoje aparecem como "pagamento sem NFS-e"
--     (sem nota real pelo próprio pagamento). É o teto da queda das contagens
--     históricas — só por esses zeros (alguma pode já estar fora pelo vínculo
--     amplo orçamento + dente);
--   * por_clinica: clinic_id=quantidade das que saem da lista;
--   * notas_ativas_em_valor_zero: notas (app ou marcação) ativas ligadas a
--     receita de valor <= 0 — ficam como estão (a migration não mexe em dados;
--     só passam a ter o bloqueio invalid_amount para emissão nova);
--   * o md5 das 4 funções que a migration recria. Guarde: depois do rollback
--     (rollback/20261202_nfse_fase2_zero_amount_down.sql) o md5 tem que voltar
--     a ser exatamente este.
-- ============================================================

WITH zero AS (
  SELECT ft.id, ft.clinic_id
  FROM public.financial_transactions ft
  WHERE ft.type = 'income'
    AND (ft.amount IS NULL OR ft.amount <= 0)
), sai AS (
  SELECT z.* FROM zero z
  WHERE NOT EXISTS (
    SELECT 1 FROM public.nfse_documents n
    WHERE n.clinic_id = z.clinic_id
      AND n.environment = 'production'
      AND n.status IN ('issued', 'substituted')
      AND n.financial_transaction_id = z.id)
)
SELECT
  (SELECT count(*) FROM zero) AS receitas_valor_zero_ou_negativo,
  (SELECT count(*) FROM sai) AS saem_da_lista,
  (SELECT string_agg(clinic_id || '=' || c, ', ' ORDER BY c DESC)
     FROM (SELECT clinic_id, count(*) c FROM sai GROUP BY clinic_id) x) AS por_clinica,
  (SELECT count(*) FROM public.nfse_documents n JOIN zero z ON z.id = n.financial_transaction_id
    WHERE n.status IN ('processing', 'pending_check', 'queued', 'issued')) AS notas_ativas_em_valor_zero,
  (SELECT string_agg(p.proname || '=' || md5(pg_get_functiondef(p.oid)), ' | ' ORDER BY p.proname)
     FROM pg_proc p
     JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.proname IN ('get_payments_without_nfse', 'get_accountant_checklist',
                        'nfse_payment_blocks_for_issuer', 'nfse_reserve_dps')
  ) AS md5_definicoes_atuais;
