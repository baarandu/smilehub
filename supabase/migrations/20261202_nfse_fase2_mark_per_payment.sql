-- ============================================================
-- NFS-e — marcação "emitida fora do sistema" POR PAGAMENTO (Task 7b do plano
-- docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md).
--
-- A partir da Task 7b o app grava a marcação externa com o pagamento
-- (financial_transaction_id) e, para a lista, também budget_id/tooth_index.
-- As três funções abaixo casavam a existência de nota também por
-- orçamento + dente (e por descrição, para receitas sem tooth_index) SEM
-- olhar se a nota tinha pagamento: marcar a parcela 2 de 3 tirava as
-- parcelas 1 e 3 da lista "sem NFS-e", do checklist e bloqueava a emissão
-- delas (external_note), enquanto a tela as mostrava desmarcadas.
--
-- Regra nova (só o vínculo amplo "orçamento + dente / descrição" muda):
--   * marcação externa COM pagamento (issued_externally = true e
--     financial_transaction_id preenchido) cobre só aquele pagamento;
--   * R12 (decisão do usuário, 02/12): o vínculo amplo — marcação antiga sem
--     pagamento (as 595 de prod) e nota anexada por orçamento + dente — só
--     cobre pagamento com data ANTERIOR ao corte do emissor da clínica
--     (nfse_issuers.app_emission_start_date, kind = 'account'). Do corte em
--     diante vale só o vínculo por pagamento: a parcela nova de um dente
--     marcado antes aparece na lista e pode ser emitida;
--   * sem corte definido: vínculo amplo igual a antes para qualquer data
--     (histórico não muda; sem corte a emissão já fica bloqueada).
--
-- Recria, a partir da definição vigente (20261202_nfse_fase2_credit_deposit.sql):
--   1) get_payments_without_nfse
--   2) get_accountant_checklist (item 3, contagem de pagamentos sem nota)
--   3) nfse_payment_blocks_for_issuer (bloqueio external_note)
-- Checagem de membro, REVOKE de PUBLIC/anon, GRANT e search_path iguais.
--
-- Ordem: depois de 20261202_nfse_fase2_credit_deposit.sql (a guarda abaixo
-- aborta se ela não estiver aplicada) e antes de 20261202_nfse_fase2_zero_amount.sql.
-- Precisa estar em produção junto com (ou antes de) o front da Task 7b.
--
-- Antes: supabase/migrations/tests/20261202_nfse_fase2_mark_per_payment_preflight.sql
-- Depois: supabase/migrations/tests/20261202_nfse_fase2_mark_per_payment_check.sql
--   (os checks da fase 2, dos bloqueios e do crédito continuam valendo)
-- Reversão: supabase/migrations/rollback/20261202_nfse_fase2_mark_per_payment_down.sql
-- Só leitura para os dados: nada é gravado ou apagado.
-- ============================================================

BEGIN;

-- 0) Guarda de ordem: a migration do crédito no depósito precisa estar
--    aplicada (senão, aplicada depois, ela desfaria esta)
DO $guard$
BEGIN
  IF to_regprocedure('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)') IS NULL
     OR position('patient_credit' IN pg_get_functiondef('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)'::regprocedure)) > 0
     OR position('Crédito do Paciente' IN pg_get_functiondef('public.get_payments_without_nfse(uuid,integer,integer)'::regprocedure)) = 0
     OR position('app_emission_start_date' IN pg_get_functiondef('public.get_payments_without_nfse(uuid,integer,integer)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'NFSE_MIGRATION_ORDER: aplique 20261202_nfse_fase2_credit_deposit.sql antes de 20261202_nfse_fase2_mark_per_payment.sql';
  END IF;
END
$guard$;

-- 1) get_payments_without_nfse — base: 20261202_nfse_fase2_credit_deposit.sql (1)
CREATE OR REPLACE FUNCTION public.get_payments_without_nfse(
  p_clinic_id uuid,
  p_year int,
  p_month int
)
RETURNS TABLE (
  transaction_id uuid,
  transaction_date date,
  amount numeric,
  patient_id uuid,
  patient_name text,
  dentist_id uuid,
  description text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    ft.id AS transaction_id,
    ft.date AS transaction_date,
    ft.amount,
    ft.patient_id,
    p.name AS patient_name,
    ft.dentist_id,
    ft.description
  FROM public.financial_transactions ft
  LEFT JOIN public.patients p ON p.id = ft.patient_id
  WHERE ft.clinic_id = p_clinic_id
    AND ft.type = 'income'
    -- crédito do paciente (Task 7c): o depósito gera nota só a partir da data
    -- de corte do emissor da clínica; antes dela, ou sem emissor/corte, fica fora
    AND (
      ft.category IS DISTINCT FROM 'Crédito do Paciente'
      OR EXISTS (
        SELECT 1 FROM public.nfse_issuers i
        WHERE i.clinic_id = p_clinic_id
          AND i.kind = 'account'
          AND i.app_emission_start_date IS NOT NULL
          AND ft.date >= i.app_emission_start_date
      )
    )
    AND ft.date >= make_date(p_year, p_month, 1)
    AND ft.date < (make_date(p_year, p_month, 1) + interval '1 month')::date
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        -- só nota real emitida conta (teste, rejeitada, em emissão e cancelada não)
        AND n.environment = 'production'
        AND n.status IN ('issued', 'substituted')
        AND (
          -- Vínculo direto com a transação
          n.financial_transaction_id = ft.id
          OR (
            -- Vínculo por orçamento + item
            n.budget_id = ft.related_entity_id
            -- Task 7b: marcação externa POR PAGAMENTO cobre só aquele pagamento
            -- (ramo de cima); orçamento+dente e descrição valem só para as
            -- antigas, sem financial_transaction_id
            AND NOT (n.issued_externally AND n.financial_transaction_id IS NOT NULL)
            -- R12: o vínculo amplo (orçamento+dente / descrição) só cobre
            -- pagamento ANTERIOR ao corte do emissor da clínica; do corte em
            -- diante vale só o vínculo por pagamento. Sem corte: como antes.
            AND NOT EXISTS (
              SELECT 1 FROM public.nfse_issuers i_cut
              WHERE i_cut.clinic_id = p_clinic_id
                AND i_cut.kind = 'account'
                AND i_cut.app_emission_start_date IS NOT NULL
                AND ft.date >= i_cut.app_emission_start_date
            )
            AND (
              (n.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL AND n.tooth_index = ft.tooth_index)
              OR
              -- Fallback para transações legadas sem tooth_index: casa a marcação
              -- externa pelo nome do dente presente na descrição da transação
              (
                n.issued_externally = true
                AND n.service_description IS NOT NULL
                AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%'
              )
            )
          )
        )
    )
    -- só membro da clínica (antes só valia para linhas com paciente; agora é
    -- incondicional: sem auth.uid() ou de outra clínica devolve 0 linhas)
    AND EXISTS (
      SELECT 1 FROM public.clinic_users cu
      WHERE cu.clinic_id = p_clinic_id
        AND cu.user_id = auth.uid()
    )
  ORDER BY ft.date DESC;
$$;

-- em prod o EXECUTE estava aberto a PUBLIC/anon; fecha (idempotente)
REVOKE EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int) TO authenticated, service_role;

-- 2) get_accountant_checklist — base: 20261202_nfse_fase2_credit_deposit.sql (2)
CREATE OR REPLACE FUNCTION public.get_accountant_checklist(
  p_clinic_id uuid,
  p_year int,
  p_month int
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ref_month date;
  v_start date;
  v_end date;
  v_nfse_count int;
  v_payments_without_nfse_count int;
  v_expenses_count int;
  v_expenses_total numeric;
  v_income_count int;
  v_income_total numeric;
  v_dentists_with_revenue int;
  v_prolabore_paid int;
  v_prolabore_planned int;
  v_card_machine_tx int;
  v_bank_pdf_count int;
  v_bank_ofx_count int;
  v_card_report_count int;
  v_submission jsonb;
BEGIN
  -- 1) Access check
  IF NOT EXISTS (
    SELECT 1 FROM public.clinic_users WHERE user_id = auth.uid() AND clinic_id = p_clinic_id
  ) THEN
    RAISE EXCEPTION 'Acesso negado: você não pertence a esta clínica.';
  END IF;

  v_ref_month := make_date(p_year, p_month, 1);
  v_start := v_ref_month;
  v_end := (v_ref_month + interval '1 month' - interval '1 day')::date;

  -- 2) NFS-e count (notas reais emitidas no mês; teste/rejeitada/em emissão não contam)
  SELECT COUNT(*) INTO v_nfse_count
  FROM public.nfse_documents
  WHERE clinic_id = p_clinic_id
    AND issue_date BETWEEN v_start AND v_end
    AND environment = 'production'
    AND status = 'issued';

  -- 3) Payments WITHOUT NFS-e (sincronizado com get_payments_without_nfse)
  SELECT COUNT(*) INTO v_payments_without_nfse_count
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = p_clinic_id
    AND ft.type = 'income'
    -- crédito do paciente (Task 7c): o depósito gera nota só a partir da data
    -- de corte do emissor da clínica; antes dela, ou sem emissor/corte, fica fora
    AND (
      ft.category IS DISTINCT FROM 'Crédito do Paciente'
      OR EXISTS (
        SELECT 1 FROM public.nfse_issuers i
        WHERE i.clinic_id = p_clinic_id
          AND i.kind = 'account'
          AND i.app_emission_start_date IS NOT NULL
          AND ft.date >= i.app_emission_start_date
      )
    )
    AND ft.date >= v_start AND ft.date <= v_end
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        AND n.environment = 'production'
        AND n.status IN ('issued', 'substituted')
        AND (
          n.financial_transaction_id = ft.id
          OR (
            n.budget_id = ft.related_entity_id
            -- Task 7b: marcação externa POR PAGAMENTO cobre só aquele pagamento
            -- (ramo de cima); orçamento+dente e descrição valem só para as
            -- antigas, sem financial_transaction_id
            AND NOT (n.issued_externally AND n.financial_transaction_id IS NOT NULL)
            -- R12: o vínculo amplo (orçamento+dente / descrição) só cobre
            -- pagamento ANTERIOR ao corte do emissor da clínica; do corte em
            -- diante vale só o vínculo por pagamento. Sem corte: como antes.
            AND NOT EXISTS (
              SELECT 1 FROM public.nfse_issuers i_cut
              WHERE i_cut.clinic_id = p_clinic_id
                AND i_cut.kind = 'account'
                AND i_cut.app_emission_start_date IS NOT NULL
                AND ft.date >= i_cut.app_emission_start_date
            )
            AND (
              (n.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL AND n.tooth_index = ft.tooth_index)
              OR
              (
                n.issued_externally = true
                AND n.service_description IS NOT NULL
                AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%'
              )
            )
          )
        )
    );

  -- 4) Expenses
  SELECT COUNT(*), COALESCE(SUM(amount), 0)
    INTO v_expenses_count, v_expenses_total
  FROM public.financial_transactions
  WHERE clinic_id = p_clinic_id
    AND type = 'expense'
    AND date >= v_start AND date <= v_end;

  -- 5) Revenue
  SELECT COUNT(*), COALESCE(SUM(amount), 0), COUNT(DISTINCT dentist_id) FILTER (WHERE dentist_id IS NOT NULL)
    INTO v_income_count, v_income_total, v_dentists_with_revenue
  FROM public.financial_transactions
  WHERE clinic_id = p_clinic_id
    AND type = 'income'
    AND date >= v_start AND date <= v_end;

  -- 6) Pro-labore
  SELECT
    COUNT(*) FILTER (WHERE status = 'paid'),
    COUNT(*) FILTER (WHERE status = 'planned')
    INTO v_prolabore_paid, v_prolabore_planned
  FROM public.prolabore_withdrawals
  WHERE clinic_id = p_clinic_id
    AND reference_month = v_ref_month;

  -- 7) Card machine
  SELECT COUNT(*) INTO v_card_machine_tx
  FROM public.financial_transactions
  WHERE clinic_id = p_clinic_id
    AND type = 'income'
    AND card_machine_id IS NOT NULL
    AND date >= v_start AND date <= v_end;

  -- 8) Manual uploads
  SELECT
    COUNT(*) FILTER (WHERE file_type = 'bank_statement_pdf'),
    COUNT(*) FILTER (WHERE file_type = 'bank_statement_ofx'),
    COUNT(*) FILTER (WHERE file_type = 'card_machine_report')
    INTO v_bank_pdf_count, v_bank_ofx_count, v_card_report_count
  FROM public.accountant_submission_files
  WHERE clinic_id = p_clinic_id
    AND reference_month = v_ref_month;

  -- 9) Submission summary
  SELECT to_jsonb(s) INTO v_submission
  FROM public.accountant_submissions s
  WHERE s.clinic_id = p_clinic_id AND s.reference_month = v_ref_month;

  RETURN jsonb_build_object(
    'reference_month', v_ref_month,
    'submission', COALESCE(v_submission, jsonb_build_object('status', 'draft')),
    'items', jsonb_build_object(
      'nfse', jsonb_build_object(
        'count', v_nfse_count,
        'payments_without_nfse', v_payments_without_nfse_count,
        'status', CASE
          WHEN v_payments_without_nfse_count = 0 AND v_nfse_count > 0 THEN 'complete'
          WHEN v_payments_without_nfse_count > 0 THEN 'incomplete'
          ELSE 'empty'
        END
      ),
      'expenses', jsonb_build_object(
        'count', v_expenses_count,
        'total', v_expenses_total,
        'status', CASE WHEN v_expenses_count > 0 THEN 'complete' ELSE 'empty' END
      ),
      'income', jsonb_build_object(
        'count', v_income_count,
        'total', v_income_total,
        'dentists_with_revenue', v_dentists_with_revenue,
        'status', CASE WHEN v_income_count > 0 THEN 'complete' ELSE 'empty' END
      ),
      'prolabore', jsonb_build_object(
        'paid', v_prolabore_paid,
        'planned', v_prolabore_planned,
        'status', CASE
          WHEN v_prolabore_paid > 0 THEN 'complete'
          WHEN v_prolabore_planned > 0 THEN 'incomplete'
          ELSE 'empty'
        END
      ),
      'card_machine', jsonb_build_object(
        'transactions', v_card_machine_tx,
        'report_uploaded', v_card_report_count,
        'status', CASE
          WHEN v_card_machine_tx = 0 THEN 'not_applicable'
          WHEN v_card_report_count > 0 THEN 'complete'
          ELSE 'incomplete'
        END
      ),
      'bank_statement', jsonb_build_object(
        'pdf_count', v_bank_pdf_count,
        'ofx_count', v_bank_ofx_count,
        'status', CASE
          WHEN v_bank_pdf_count > 0 AND v_bank_ofx_count > 0 THEN 'complete'
          WHEN v_bank_pdf_count > 0 OR v_bank_ofx_count > 0 THEN 'incomplete'
          ELSE 'empty'
        END
      )
    )
  );
END;
$$;

-- em prod o EXECUTE estava aberto a PUBLIC/anon; fecha (idempotente)
REVOKE EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int) TO authenticated, service_role;

-- 3) nfse_payment_blocks_for_issuer — base: 20261202_nfse_fase2_credit_deposit.sql (3)
--    Sem privilégio para nenhum papel da API (só funções SECURITY DEFINER do
--    mesmo dono o chamam); o REVOKE abaixo repete o de lá.
CREATE OR REPLACE FUNCTION public.nfse_payment_blocks_for_issuer(
  p_issuer_id uuid,
  p_financial_transaction_id uuid,
  p_environment text
)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_issuer public.nfse_issuers%ROWTYPE;
  v_ft public.financial_transactions%ROWTYPE;
  v_active record;
  v_blocks text[] := ARRAY[]::text[];
BEGIN
  IF p_environment IS NULL OR p_environment NOT IN ('test', 'production') THEN
    RAISE EXCEPTION 'nfse_payment_blocks: ambiente inválido';
  END IF;
  SELECT * INTO v_issuer FROM public.nfse_issuers WHERE id = p_issuer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nfse_payment_blocks: emissor não encontrado';
  END IF;
  SELECT * INTO v_ft FROM public.financial_transactions ft
  WHERE ft.id = p_financial_transaction_id AND ft.clinic_id = v_issuer.clinic_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nfse_payment_blocks: pagamento não pertence à clínica do emissor';
  END IF;

  IF v_ft.type IS DISTINCT FROM 'income' THEN
    -- nada mais se aplica a uma despesa
    RETURN ARRAY['not_income'];
  END IF;
  -- depósito de crédito do paciente (Task 7c): recebe nota como qualquer
  -- receita; data, nota ativa e corte abaixo valem igual para ele. Pagamento
  -- só com crédito não cria receita; o misto grava só a parte em dinheiro.
  -- sem data o corte não decide (comparação com NULL passaria)
  IF v_ft.date IS NULL THEN
    v_blocks := array_append(v_blocks, 'payment_date_missing'::text);
  END IF;

  -- nota ativa neste (pagamento, ambiente)
  SELECT d.id, d.issuer_id INTO v_active
  FROM public.nfse_documents d
  WHERE d.financial_transaction_id = v_ft.id
    AND d.environment = p_environment
    AND d.status IN ('processing', 'pending_check', 'queued', 'issued')
  LIMIT 1;
  IF FOUND THEN
    -- nota ativa que não é do app (lançada/marcada à mão): não é "a nossa"
    v_blocks := array_append(v_blocks, CASE WHEN v_active.issuer_id IS NULL THEN 'external_note' ELSE 'active_note' END);
  END IF;

  -- nota real já emitida para o pagamento (mesma regra de existência de
  -- get_payments_without_nfse: por pagamento ou por orçamento + item)
  IF NOT ('external_note' = ANY (v_blocks)) AND EXISTS (
    SELECT 1 FROM public.nfse_documents n
    WHERE n.clinic_id = v_ft.clinic_id
      AND n.environment = 'production'
      AND n.status IN ('issued', 'substituted')
      AND (
        n.financial_transaction_id = v_ft.id
        OR (
          n.budget_id = v_ft.related_entity_id
          -- Task 7b: marcação externa por pagamento só cobre o próprio pagamento
          AND NOT (n.issued_externally AND n.financial_transaction_id IS NOT NULL)
          -- R12: vínculo amplo só antes do corte deste emissor (sem corte: como antes)
          AND (v_issuer.app_emission_start_date IS NULL
               OR v_ft.date IS NULL
               OR v_ft.date < v_issuer.app_emission_start_date)
          AND (
            (n.tooth_index IS NOT NULL AND v_ft.tooth_index IS NOT NULL AND n.tooth_index = v_ft.tooth_index)
            OR
            (
              n.issued_externally = true
              AND n.service_description IS NOT NULL
              AND v_ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%'
            )
          )
        )
      )
  ) THEN
    v_blocks := array_append(v_blocks, 'external_note'::text);
  END IF;

  IF v_issuer.app_emission_start_date IS NOT NULL AND v_ft.date < v_issuer.app_emission_start_date THEN
    v_blocks := array_append(v_blocks, 'before_cutoff'::text);
  END IF;
  IF v_issuer.app_emission_start_date IS NULL THEN
    v_blocks := array_append(v_blocks, 'cutoff_not_set'::text);
  END IF;

  RETURN v_blocks;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_payment_blocks_for_issuer(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
