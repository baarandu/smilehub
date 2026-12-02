-- ============================================================
-- NFS-e — crédito do paciente: a nota sai no DEPÓSITO, a partir da data de
-- corte do emissor (decisão do usuário, 02/12/2026; Task 7c do plano
-- docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md).
--
-- Inverte a decisão de jul/2026 (20260709_exclude_patient_credit_from_nfse_pending.sql),
-- que tirava todo depósito de 'Crédito do Paciente' das pendências de nota.
-- Regra nova:
--   * depósito de crédito (receita category = 'Crédito do Paciente', lançada
--     pelo AddCreditDialog) é pendência de nota quando ft.date >= corte
--     (nfse_issuers.app_emission_start_date do emissor kind='account' da
--     clínica). Antes do corte, ou sem emissor/corte, continua FORA da lista
--     e da contagem do checklist: histórico e meses passados não mudam;
--   * pagamento só com crédito (credit_balance) não cria receita → nada a
--     emitir; pagamento misto grava só a parte em dinheiro → a nota é só dela.
--     Isso já é o comportamento do app; esta migration não muda nada ali;
--   * sem nota retroativa: crédito depositado antes do corte e usado depois
--     não gera nota em lugar nenhum.
--
-- Muda três funções, a partir da definição vigente de cada uma:
--   1) get_payments_without_nfse  (base: 20261201_nfse_issuers.sql 9.1)
--   2) get_accountant_checklist   (base: 20261201_nfse_issuers.sql 9.2)
--      Só o filtro de crédito muda. Checagem de membro da clínica, REVOKE de
--      PUBLIC/anon, GRANT e search_path ficam iguais.
--   3) nfse_payment_blocks_for_issuer (base: 20261202_nfse_fase2_blocks.sql):
--      sai o bloqueio 'patient_credit'. O depósito segue as demais regras
--      (sem data, nota ativa, nota externa, antes do corte, sem corte).
--      nfse_reserve_dps chama esta função e não muda: o ramo
--      NFSE_PATIENT_CREDIT dela fica sem uso (volta a valer no rollback).
--
-- Requer: 20261202_nfse_fase2.sql e 20261202_nfse_fase2_blocks.sql aplicadas antes
-- (o nome desta migration ordena depois delas; se a dos bloqueios rodasse
-- depois, ela recolocaria o bloqueio 'patient_credit'). A guarda abaixo
-- aborta se nfse_payment_blocks ainda não existir.
--
-- Antes: supabase/migrations/tests/20261202_nfse_fase2_credit_deposit_preflight.sql
-- Depois: supabase/migrations/tests/20261202_nfse_fase2_credit_deposit_check.sql
--   (os checks da fase 2 e dos bloqueios continuam valendo, já com o caso
--   de crédito atualizado).
-- Reversão: supabase/migrations/rollback/20261202_nfse_fase2_credit_deposit_down.sql
-- Só leitura para os dados: nada é gravado ou apagado.
-- ============================================================

BEGIN;

-- 0) Guarda de ordem: os bloqueios da fase 2 precisam existir (senão a
--    migration dos bloqueios, aplicada depois, desfaria o item 3 abaixo)
DO $guard$
BEGIN
  IF to_regprocedure('public.nfse_payment_blocks(uuid,text)') IS NULL
     OR to_regprocedure('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'NFSE_MIGRATION_ORDER: aplique 20261202_nfse_fase2.sql e 20261202_nfse_fase2_blocks.sql antes de 20261202_nfse_fase2_credit_deposit.sql';
  END IF;
END
$guard$;

-- 1) get_payments_without_nfse — base: 20261201_nfse_issuers.sql (9.1)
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

-- 2) get_accountant_checklist — base: 20261201_nfse_issuers.sql (9.2)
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

-- 3) nfse_payment_blocks_for_issuer — base: 20261202_nfse_fase2_blocks.sql (1)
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
