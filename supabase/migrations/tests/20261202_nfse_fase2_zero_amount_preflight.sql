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
--   * parcelas_pendentes_em_dente_com_marcacao_antiga (revisão final, I2):
--     parcelas a receber (payment_receivables pendentes/vencidas, valor > 0)
--     num orçamento + dente que tem marcação externa ANTIGA emitida (sem
--     pagamento). Quando forem pagas depois da data de corte, saem como
--     pendência e a emissão pede confirmação ("Este dente já tem uma nota
--     marcada como emitida fora do sistema"): a nota antiga costumava cobrir
--     o item inteiro. Rode ANTES de definir o corte e decida caso a caso
--     (marcar por pagamento ou confirmar na emissão);
--   * receitas_sem_nota_a_partir_de_hoje_em_dente_com_marcacao_antiga: o mesmo
--     para receitas já lançadas com data de hoje em diante (o corte só pode
--     ser hoje ou depois), valor > 0 e sem nota própria;
--   * parcelas_por_clinica: clinic_id=quantidade da primeira coluna;
--   * o md5 das funções que a migration recria ou cria (as de aviso só
--     aparecem depois dela). Guarde: depois do rollback
--     (rollback/20261202_nfse_fase2_zero_amount_down.sql) o md5 tem que voltar
--     a ser exatamente este.
-- ============================================================

WITH zero AS (
  SELECT ft.id, ft.clinic_id
  FROM public.financial_transactions ft
  WHERE ft.type = 'income'
    AND (ft.amount IS NULL OR ft.amount <= 0)
), legacy AS (
  SELECT DISTINCT n.clinic_id, n.budget_id, n.tooth_index
  FROM public.nfse_documents n
  WHERE n.issued_externally
    AND n.financial_transaction_id IS NULL
    AND n.environment = 'production'
    AND n.status IN ('issued', 'substituted')
    AND n.budget_id IS NOT NULL
    AND n.tooth_index IS NOT NULL
), parcelas_legacy AS (
  SELECT r.id, r.clinic_id
  FROM public.payment_receivables r
  JOIN legacy l ON l.clinic_id = r.clinic_id AND l.budget_id = r.budget_id AND l.tooth_index = r.tooth_index
  WHERE r.status IN ('pending', 'overdue')
    AND r.amount > 0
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
  (SELECT count(*) FROM parcelas_legacy) AS parcelas_pendentes_em_dente_com_marcacao_antiga,
  (SELECT count(*)
     FROM public.financial_transactions ft
     JOIN legacy l ON l.clinic_id = ft.clinic_id AND l.budget_id = ft.related_entity_id
                  AND l.tooth_index = ft.tooth_index
    WHERE ft.type = 'income'
      AND ft.amount > 0
      AND ft.date >= (now() AT TIME ZONE 'America/Sao_Paulo')::date
      AND NOT EXISTS (
        SELECT 1 FROM public.nfse_documents n
        WHERE n.financial_transaction_id = ft.id
          AND n.status IN ('processing', 'pending_check', 'queued', 'issued', 'substituted'))
  ) AS receitas_sem_nota_a_partir_de_hoje_em_dente_com_marcacao_antiga,
  (SELECT string_agg(clinic_id || '=' || c, ', ' ORDER BY c DESC)
     FROM (SELECT clinic_id, count(*) c FROM parcelas_legacy GROUP BY clinic_id) x) AS parcelas_por_clinica,
  (SELECT string_agg(p.proname || '=' || md5(pg_get_functiondef(p.oid)), ' | ' ORDER BY p.proname)
     FROM pg_proc p
     JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.proname IN ('get_payments_without_nfse', 'get_accountant_checklist',
                        'nfse_payment_blocks_for_issuer', 'nfse_reserve_dps',
                        'nfse_payment_warnings', 'nfse_payment_warnings_for_issuer')
  ) AS md5_definicoes_atuais;
