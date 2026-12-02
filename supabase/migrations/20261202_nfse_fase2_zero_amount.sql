-- ============================================================
-- NFS-e — receita de valor zero nunca é pendência nem vira nota (Task 7d do
-- plano docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md; decisão do
-- usuário de 02/12/2026).
--
-- Pagamento coberto 100% pelo crédito do paciente gravou, em alguns fluxos,
-- receita de R$ 0. Ela aparecia como "pagamento sem NFS-e" e podia ir para a
-- emissão (nota de R$ 0). Regra nova:
--   * receita com amount <= 0 fica FORA da lista "sem NFS-e" e da contagem do
--     checklist do contador, em todos os meses (as contagens históricas mudam
--     só pela saída desses zeros);
--   * nfse_payment_blocks_for_issuer ganha o bloqueio 'invalid_amount'
--     (amount nulo ou <= 0) → a prévia mostra e a reserva recusa com
--     NFSE_INVALID_AMOUNT antes de mexer na sequência.
--
-- Recria, a partir da definição vigente (20261202_nfse_fase2_mark_per_payment.sql
-- para 1–3; 20261202_nfse_fase2_blocks.sql para 4), mantendo a guarda da
-- marcação por pagamento, a regra do corte (R12), o crédito no depósito (7c),
-- checagem de membro, REVOKE de PUBLIC/anon, GRANT e search_path:
--   1) get_payments_without_nfse          (+ amount > 0)
--   2) get_accountant_checklist, item 3   (+ amount > 0)
--   3) nfse_payment_blocks_for_issuer     (+ invalid_amount)
--   4) nfse_reserve_dps                   (+ ramo invalid_amount)
-- nfse_payment_blocks (prévia) só repassa o núcleo e não muda.
--
-- Revisão final da fase 2 (decisão do usuário de 02/12/2026; a migration
-- ainda não foi aplicada em produção, por isso a emenda é aqui):
--   * I3: em 3), before_cutoff e cutoff_not_set só em p_environment =
--     'production'. Em teste o corte não vale (nota sem validade fiscal);
--     marcação externa (inclusive a regra antiga R12), invalid_amount,
--     active_note, payment_date_missing e not_income continuam valendo.
--     A reserva (4) não muda: segue o 1º bloqueio do núcleo.
--   * I2: 3b) nfse_payment_warnings(_for_issuer), aviso que NÃO bloqueia:
--     'legacy_tooth_mark'. O nfse-emit exige confirm_legacy_mark para emitir.
--   * lista "sem NFS-e" e checklist (1 e 2) não mudam com a revisão.
--
-- Ordem: depois de 20261202_nfse_fase2_mark_per_payment.sql (a guarda abaixo
-- aborta se ela não estiver aplicada).
--
-- Antes: supabase/migrations/tests/20261202_nfse_fase2_zero_amount_preflight.sql
-- Depois: supabase/migrations/tests/20261202_nfse_fase2_zero_amount_check.sql
--   (os checks da fase 2, dos bloqueios, do crédito e da marcação continuam valendo)
-- Reversão: supabase/migrations/rollback/20261202_nfse_fase2_zero_amount_down.sql
-- Só leitura para os dados: nada é gravado ou apagado.
-- ============================================================

BEGIN;

-- 0) Guarda de ordem: a migration da marcação por pagamento precisa estar
--    aplicada (senão, aplicada depois, ela desfaria esta)
DO $guard$
BEGIN
  IF to_regprocedure('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)') IS NULL
     OR to_regprocedure('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)') IS NULL
     OR position('financial_transaction_id IS NOT NULL' IN pg_get_functiondef('public.get_payments_without_nfse(uuid,integer,integer)'::regprocedure)) = 0
     OR position('financial_transaction_id IS NOT NULL' IN pg_get_functiondef('public.get_accountant_checklist(uuid,integer,integer)'::regprocedure)) = 0
     OR position('financial_transaction_id IS NOT NULL' IN pg_get_functiondef('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)'::regprocedure)) = 0
     OR position('nfse_payment_blocks_for_issuer' IN pg_get_functiondef('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'NFSE_MIGRATION_ORDER: aplique 20261202_nfse_fase2_mark_per_payment.sql antes de 20261202_nfse_fase2_zero_amount.sql';
  END IF;
END
$guard$;

-- 1) get_payments_without_nfse — base: 20261202_nfse_fase2_mark_per_payment.sql (1)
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
    -- Task 7d: receita de valor zero (ou negativo) nunca é pendência
    AND ft.amount > 0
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

-- 2) get_accountant_checklist — base: 20261202_nfse_fase2_mark_per_payment.sql (2)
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
    -- Task 7d: receita de valor zero (ou negativo) nunca é pendência
    AND ft.amount > 0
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

-- 3) nfse_payment_blocks_for_issuer — base: 20261202_nfse_fase2_mark_per_payment.sql (3)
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
  -- Task 7d: nota de valor zero (ou negativo) não existe; o servidor recusa
  -- antes de mexer na sequência (o nfse-emit também recusa invalid_amount)
  IF v_ft.amount IS NULL OR v_ft.amount <= 0 THEN
    v_blocks := array_append(v_blocks, 'invalid_amount'::text);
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

  -- Revisão final (I3, decisão do usuário de 02/12/2026): a data de corte só
  -- vale em PRODUÇÃO. Em teste (sem validade fiscal) pagamento antes do corte
  -- ou emissor sem corte pode ser emitido; todas as regras acima continuam.
  IF p_environment = 'production' THEN
    IF v_issuer.app_emission_start_date IS NOT NULL AND v_ft.date < v_issuer.app_emission_start_date THEN
      v_blocks := array_append(v_blocks, 'before_cutoff'::text);
    END IF;
    IF v_issuer.app_emission_start_date IS NULL THEN
      v_blocks := array_append(v_blocks, 'cutoff_not_set'::text);
    END IF;
  END IF;

  RETURN v_blocks;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_payment_blocks_for_issuer(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- 3b) Avisos (não bloqueiam) da emissão por pagamento — revisão final (I2).
--     'legacy_tooth_mark': o dente do pagamento (orçamento + dente) tem
--     marcação externa ANTIGA (sem pagamento) e o pagamento é do corte em
--     diante. Pela R12 essa marcação não cobre mais o pagamento, mas ela
--     costumava registrar uma nota do valor do item inteiro (parcelas futuras
--     inclusive): o nfse-emit exige confirmação explícita (spec §10b).
--     Antes do corte (ou sem corte) não há aviso: a regra antiga já bloqueia
--     (external_note). Vale igual em teste e em produção.
--     Núcleo sem privilégio para os papéis da API; a prévia, só service_role.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_payment_warnings_for_issuer(
  p_issuer_id uuid,
  p_financial_transaction_id uuid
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
  v_warnings text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO v_issuer FROM public.nfse_issuers WHERE id = p_issuer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nfse_payment_warnings: emissor não encontrado';
  END IF;
  SELECT * INTO v_ft FROM public.financial_transactions ft
  WHERE ft.id = p_financial_transaction_id AND ft.clinic_id = v_issuer.clinic_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nfse_payment_warnings: pagamento não pertence à clínica do emissor';
  END IF;

  IF v_ft.type = 'income'
     AND v_issuer.app_emission_start_date IS NOT NULL
     AND v_ft.date IS NOT NULL
     AND v_ft.date >= v_issuer.app_emission_start_date
     AND v_ft.related_entity_id IS NOT NULL
     AND v_ft.tooth_index IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.nfse_documents n
       WHERE n.clinic_id = v_ft.clinic_id
         AND n.environment = 'production'
         AND n.status IN ('issued', 'substituted')
         AND n.issued_externally
         AND n.financial_transaction_id IS NULL
         AND n.budget_id = v_ft.related_entity_id
         AND n.tooth_index = v_ft.tooth_index
     ) THEN
    v_warnings := array_append(v_warnings, 'legacy_tooth_mark'::text);
  END IF;

  RETURN v_warnings;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_payment_warnings_for_issuer(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Prévia/emissão (edge function): avisos do pagamento para o emissor da
-- clínica do pagamento (emissor único por conta), como nfse_payment_blocks.
CREATE OR REPLACE FUNCTION public.nfse_payment_warnings(
  p_financial_transaction_id uuid
)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_issuer_id uuid;
BEGIN
  SELECT i.id INTO v_issuer_id
  FROM public.financial_transactions ft
  JOIN public.nfse_issuers i ON i.clinic_id = ft.clinic_id AND i.kind = 'account'
  WHERE ft.id = p_financial_transaction_id;
  IF v_issuer_id IS NULL THEN
    RAISE EXCEPTION 'nfse_payment_warnings: pagamento ou emissor da clínica não encontrado';
  END IF;
  RETURN public.nfse_payment_warnings_for_issuer(v_issuer_id, p_financial_transaction_id);
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_payment_warnings(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_payment_warnings(uuid) TO service_role;



-- ------------------------------------------------------------
-- 4) nfse_reserve_dps — base: 20261202_nfse_fase2_blocks.sql (3); só ganha o
--    ramo 'invalid_amount' → NFSE_INVALID_AMOUNT (antes cairia em
--    "bloqueio desconhecido"). Mesma assinatura, retorno, demais códigos e ordem.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_reserve_dps(
  p_issuer_id uuid,
  p_environment text,
  p_financial_transaction_id uuid,
  p_city_ibge text,
  p_doc_type text,
  p_doc text,
  p_series text,
  p_competence date DEFAULT NULL
)
RETURNS TABLE (document_id uuid, dps_id text, dps_number bigint, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_issuer public.nfse_issuers%ROWTYPE;
  v_active record;
  v_blocks text[];
  v_series text;
  v_number bigint;
  v_dps_id text;
  v_doc_id uuid;
BEGIN
  IF p_environment IS NULL OR p_environment NOT IN ('test', 'production') THEN
    RAISE EXCEPTION 'nfse_reserve_dps: ambiente inválido';
  END IF;
  IF p_doc_type IS NULL OR p_doc_type NOT IN ('cnpj', 'cpf') THEN
    RAISE EXCEPTION 'nfse_reserve_dps: tipo de documento inválido';
  END IF;
  IF p_city_ibge IS NULL OR p_city_ibge !~ '^[0-9]{7}$' THEN
    RAISE EXCEPTION 'nfse_reserve_dps: código IBGE deve ter 7 dígitos';
  END IF;
  IF p_doc IS NULL OR (p_doc_type = 'cnpj' AND p_doc !~ '^[0-9]{14}$')
     OR (p_doc_type = 'cpf' AND p_doc !~ '^[0-9]{11}$') THEN
    RAISE EXCEPTION 'nfse_reserve_dps: documento do emitente inválido';
  END IF;
  IF p_series IS NULL OR p_series !~ '^[0-9]{1,5}$' THEN
    RAISE EXCEPTION 'nfse_reserve_dps: série deve ter de 1 a 5 dígitos';
  END IF;

  -- produção exige pagamento: sem ele as regras de nota externa e de corte
  -- não rodam. Nota de teste avulsa (teste, sem pagamento) continua valendo.
  IF p_environment = 'production' AND p_financial_transaction_id IS NULL THEN
    RAISE EXCEPTION 'NFSE_PAYMENT_REQUIRED: nota de produção exige o pagamento';
  END IF;

  -- chave de produção: antes de qualquer outra regra de produção
  IF p_environment = 'production' AND NOT public.nfse_production_enabled() THEN
    RAISE EXCEPTION 'NFSE_PRODUCTION_LOCKED: emissão em produção desligada';
  END IF;

  SELECT * INTO v_issuer FROM public.nfse_issuers WHERE id = p_issuer_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'nfse_reserve_dps: emissor não encontrado';
  END IF;
  -- o Id da DPS tem que ser o do emissor cadastrado
  IF v_issuer.document_type <> p_doc_type OR v_issuer.document <> p_doc
     OR v_issuer.city_ibge_code IS DISTINCT FROM p_city_ibge THEN
    RAISE EXCEPTION 'nfse_reserve_dps: documento/município não conferem com o emissor';
  END IF;
  IF p_environment = 'production' AND v_issuer.status <> 'production' THEN
    RAISE EXCEPTION 'nfse_reserve_dps: emissor não liberado para produção';
  END IF;

  IF p_financial_transaction_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.financial_transactions ft
                   WHERE ft.id = p_financial_transaction_id AND ft.clinic_id = v_issuer.clinic_id) THEN
      RAISE EXCEPTION 'nfse_reserve_dps: pagamento não pertence à clínica do emissor';
    END IF;

    -- fonte única dos bloqueios (a prévia usa a mesma função): o 1º decide
    v_blocks := public.nfse_payment_blocks_for_issuer(p_issuer_id, p_financial_transaction_id, p_environment);
    CASE COALESCE(v_blocks[1], '')
      WHEN '' THEN
        NULL; -- livre: segue para a reserva
      WHEN 'not_income' THEN
        RAISE EXCEPTION 'nfse_reserve_dps: pagamento não é receita';
      WHEN 'patient_credit' THEN
        RAISE EXCEPTION 'NFSE_PATIENT_CREDIT: depósito de crédito do paciente não recebe nota';
      WHEN 'payment_date_missing' THEN
        RAISE EXCEPTION 'NFSE_PAYMENT_DATE_MISSING: pagamento sem data';
      WHEN 'invalid_amount' THEN
        RAISE EXCEPTION 'NFSE_INVALID_AMOUNT: pagamento sem valor (zero ou negativo) não recebe nota';
      WHEN 'active_note' THEN
        -- idempotente: a nota ativa do app neste pagamento/ambiente
        SELECT d.id, d.dps_id, d.dps_number INTO v_active
        FROM public.nfse_documents d
        WHERE d.financial_transaction_id = p_financial_transaction_id
          AND d.environment = p_environment
          AND d.status IN ('processing', 'pending_check', 'queued', 'issued')
          AND d.issuer_id IS NOT NULL
        LIMIT 1;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'nfse_reserve_dps: nota ativa sumiu durante a reserva';
        END IF;
        RETURN QUERY SELECT v_active.id, v_active.dps_id, v_active.dps_number, false;
        RETURN;
      WHEN 'external_note' THEN
        RAISE EXCEPTION 'NFSE_EXTERNAL_NOTE: pagamento já tem nota emitida fora do sistema';
      WHEN 'before_cutoff' THEN
        RAISE EXCEPTION 'NFSE_BEFORE_CUTOFF: pagamento anterior à data de início da emissão pelo sistema';
      WHEN 'cutoff_not_set' THEN
        RAISE EXCEPTION 'NFSE_CUTOFF_NOT_SET: data de início da emissão pelo sistema não definida';
      ELSE
        RAISE EXCEPTION 'nfse_reserve_dps: bloqueio desconhecido %', v_blocks[1];
    END CASE;
  END IF;

  -- série canônica com 5 dígitos: '1' e '00001' geram o mesmo Id de DPS,
  -- então precisam compartilhar a mesma sequência
  v_series := lpad(p_series, 5, '0');

  BEGIN
    -- trava a linha da sequência do EMITENTE (cria se faltar) e incrementa.
    -- Chave = tipo + documento + ambiente + série (o que forma o Id da DPS).
    INSERT INTO public.nfse_dps_sequences AS s (document_type, document, environment, series, last_number)
    VALUES (v_issuer.document_type, v_issuer.document, p_environment, v_series, 0)
    ON CONFLICT (document_type, document, environment, series) DO NOTHING;

    UPDATE public.nfse_dps_sequences AS s
       SET last_number = s.last_number + 1
     WHERE s.document_type = v_issuer.document_type
       AND s.document = v_issuer.document
       AND s.environment = p_environment
       AND s.series = v_series
    RETURNING s.last_number INTO v_number;

    -- DPS + IBGE(7) + tipo inscrição (1=CPF, 2=CNPJ) + doc(14) + série(5) + número(15)
    v_dps_id := 'DPS' || p_city_ibge
             || CASE WHEN p_doc_type = 'cnpj' THEN '2' ELSE '1' END
             || lpad(p_doc, 14, '0')
             || v_series
             || lpad(v_number::text, 15, '0');

    INSERT INTO public.nfse_documents AS d (
      clinic_id, financial_transaction_id, invoice_number, issue_date, service_value,
      status, environment, issuer_id, dps_id, dps_number, last_attempt_at, issued_externally,
      competence
    ) VALUES (
      v_issuer.clinic_id, p_financial_transaction_id, v_dps_id,
      (now() AT TIME ZONE 'America/Sao_Paulo')::date, 0,
      'processing', p_environment, p_issuer_id, v_dps_id, v_number, now(), false,
      p_competence
    )
    RETURNING d.id INTO v_doc_id;
  EXCEPTION WHEN unique_violation THEN
    -- outra reserva do mesmo pagamento venceu (índice de nota ativa): o
    -- incremento acima foi desfeito junto com este bloco
    IF p_financial_transaction_id IS NULL THEN
      RAISE;
    END IF;
    SELECT d.id, d.dps_id, d.dps_number, d.issuer_id INTO v_active
    FROM public.nfse_documents d
    WHERE d.financial_transaction_id = p_financial_transaction_id
      AND d.environment = p_environment
      AND d.status IN ('processing', 'pending_check', 'queued', 'issued')
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE;
    END IF;
    IF v_active.issuer_id IS NULL THEN
      RAISE EXCEPTION 'NFSE_EXTERNAL_NOTE: pagamento já tem nota emitida fora do sistema';
    END IF;
    RETURN QUERY SELECT v_active.id, v_active.dps_id, v_active.dps_number, false;
    RETURN;
  END;

  RETURN QUERY SELECT v_doc_id, v_dps_id, v_number, true;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text, date)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text, date)
  TO service_role;

COMMIT;
