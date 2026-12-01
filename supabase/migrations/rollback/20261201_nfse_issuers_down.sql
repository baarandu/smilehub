-- ============================================================
-- REVERSÃO de 20261201_nfse_issuers.sql (rodar à mão no SQL Editor).
--
-- Desfaz tudo: restaura as 3 funções SQL com o texto que estava em PRODUÇÃO
-- antes desta migration (01/12/2026): get_payments_without_nfse e
-- get_nfse_report_by_dentist de 20261201_1_rpc_clinic_check.sql (COM checagem
-- de membro da clínica) e get_accountant_checklist de 20260709; GRANTs sem
-- PUBLIC/anon (só authenticated e service_role), como ficou após
-- 20261201_1 e 20261201_2. Volta o CHECK de status e o índice de número da
-- nota, remove as colunas novas de nfse_documents e dropa função/trigger/
-- tabelas novas. NÃO reabre nenhum acesso anônimo.
--
-- ATENÇÃO — perda de dados intencional:
--   * notas com environment='test' (notas de teste da produção restrita) são
--     APAGADAS (não existiam antes; arquivos no bucket ficam órfãos);
--   * certificados cifrados, sequências de DPS e emissores são apagados;
--   * as liberações de recurso por clínica (clinic_features) são apagadas.
-- Se existir nota de PRODUÇÃO com status novo (processing/pending_check/
-- rejected), a reversão aborta: decidir o destino dessas notas antes.
-- ============================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.nfse_issuers') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'nfse_documents' AND column_name = 'environment'
     ) THEN
    IF EXISTS (
      SELECT 1 FROM public.nfse_documents
      WHERE environment = 'production'
        AND status IN ('processing', 'pending_check', 'rejected')
    ) THEN
      RAISE EXCEPTION 'Reversão abortada: há notas de produção com status processing/pending_check/rejected.';
    END IF;
  END IF;
END $$;

-- 0) clinic_features (flags por clínica — some a liberação do recurso)
DROP TABLE IF EXISTS public.clinic_features;  -- leva policy e privilégios
-- clinic_has_feature existiu só num rascunho desta migration (nunca em prod);
-- o DROP defensivo cobre bancos locais onde o rascunho foi aplicado.
DROP FUNCTION IF EXISTS public.clinic_has_feature(uuid, text);

-- 1) Funções consumidoras: texto anterior
-- 1.1) get_payments_without_nfse — de 20261201_1_rpc_clinic_check.sql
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
    -- Acesso: só membros da clínica (antes valia só para linhas com paciente)
    AND EXISTS (
      SELECT 1 FROM public.clinic_users cu
      WHERE cu.clinic_id = p_clinic_id
        AND cu.user_id = auth.uid()
    )
    AND ft.type = 'income'
    AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    AND ft.date >= make_date(p_year, p_month, 1)
    AND ft.date < (make_date(p_year, p_month, 1) + interval '1 month')::date
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        AND n.status != 'canceled'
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
  ORDER BY ft.date DESC;
$$;

REVOKE EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_payments_without_nfse(uuid, int, int) TO authenticated, service_role;

-- 1.2) get_accountant_checklist — de 20260709_exclude_patient_credit_from_nfse_pending.sql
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

  -- 2) NFS-e count (all non-canceled in the month)
  SELECT COUNT(*) INTO v_nfse_count
  FROM public.nfse_documents
  WHERE clinic_id = p_clinic_id
    AND issue_date BETWEEN v_start AND v_end
    AND status != 'canceled';

  -- 3) Payments WITHOUT NFS-e (sincronizado com get_payments_without_nfse)
  SELECT COUNT(*) INTO v_payments_without_nfse_count
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = p_clinic_id
    AND ft.type = 'income'
    AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    AND ft.date >= v_start AND ft.date <= v_end
    AND NOT EXISTS (
      SELECT 1 FROM public.nfse_documents n
      WHERE n.clinic_id = p_clinic_id
        AND n.status != 'canceled'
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

REVOKE EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_accountant_checklist(uuid, int, int) TO authenticated, service_role;

-- 1.3) get_nfse_report_by_dentist — de 20261201_1_rpc_clinic_check.sql
CREATE OR REPLACE FUNCTION public.get_nfse_report_by_dentist(
  p_clinic_id  uuid,
  p_year       int,
  p_month      int DEFAULT NULL
)
RETURNS TABLE (
  dentist_id          uuid,
  dentist_name        text,
  note_count          bigint,
  total_service_value numeric,
  notes               jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  WITH filtered AS (
    SELECT
      n.id,
      n.dentist_id,
      n.patient_id,
      n.service_value,
      n.service_description,
      n.issue_date,
      n.issued_externally,
      p.name AS patient_name
    FROM public.nfse_documents n
    LEFT JOIN public.patients p ON p.id = n.patient_id
    WHERE n.clinic_id = p_clinic_id
      -- Acesso: só membros da clínica
      AND EXISTS (
        SELECT 1 FROM public.clinic_users cu
        WHERE cu.clinic_id = p_clinic_id
          AND cu.user_id = auth.uid()
      )
      AND n.status != 'canceled'
      AND EXTRACT(YEAR FROM n.issue_date) = p_year
      AND (p_month IS NULL OR EXTRACT(MONTH FROM n.issue_date) = p_month)
      AND n.dentist_id IS NOT NULL
  )
  SELECT
    f.dentist_id,
    COALESCE(pr.full_name, au.email, 'Dentista') AS dentist_name,
    COUNT(f.id)::bigint AS note_count,
    SUM(f.service_value) AS total_service_value,
    jsonb_agg(
      jsonb_build_object(
        'id',            f.id,
        'patient_name',  COALESCE(f.patient_name, 'Avulso'),
        'issue_date',    f.issue_date,
        'service_value', f.service_value,
        'description',   f.service_description
      )
      ORDER BY f.issue_date DESC
    ) AS notes
  FROM filtered f
  LEFT JOIN public.profiles pr ON pr.id = f.dentist_id
  LEFT JOIN auth.users au      ON au.id = f.dentist_id
  GROUP BY f.dentist_id, pr.full_name, au.email
  ORDER BY total_service_value DESC;
$$;

REVOKE EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_nfse_report_by_dentist(uuid, int, int) TO authenticated, service_role;

-- 2) Função de reserva de DPS
DROP FUNCTION IF EXISTS public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text);

-- 3) nfse_documents: apaga notas de teste, volta CHECK/índice, remove colunas
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'nfse_documents' AND column_name = 'environment'
  ) THEN
    DELETE FROM public.nfse_documents WHERE environment = 'test';
  END IF;
END $$;

-- trigger BEFORE INSERT/UPDATE/DELETE (trava notas emitidas pelo servidor)
DROP TRIGGER IF EXISTS trg_nfse_documents_server_fields_guard ON public.nfse_documents;
DROP FUNCTION IF EXISTS public.nfse_documents_server_fields_guard();

DROP INDEX IF EXISTS public.idx_nfse_invoice_number_per_clinic_env;
CREATE UNIQUE INDEX IF NOT EXISTS idx_nfse_invoice_number_per_clinic
  ON public.nfse_documents (clinic_id, invoice_number)
  WHERE status != 'substituted';

ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_status_check;
ALTER TABLE public.nfse_documents
  ADD CONSTRAINT nfse_documents_status_check CHECK (status IN ('issued', 'canceled', 'substituted'));

ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_environment_check;
DROP INDEX IF EXISTS public.nfse_documents_environment_dps_id_key;
DROP INDEX IF EXISTS public.nfse_documents_access_key_key;
DROP INDEX IF EXISTS public.idx_nfse_issuer;

ALTER TABLE public.nfse_documents
  DROP COLUMN IF EXISTS issuer_id,
  DROP COLUMN IF EXISTS environment,
  DROP COLUMN IF EXISTS dps_id,
  DROP COLUMN IF EXISTS dps_number,
  DROP COLUMN IF EXISTS access_key,
  DROP COLUMN IF EXISTS taker_name,
  DROP COLUMN IF EXISTS taker_document,
  DROP COLUMN IF EXISTS rejection_code,
  DROP COLUMN IF EXISTS rejection_message,
  DROP COLUMN IF EXISTS last_attempt_at;

-- 4) Tabelas novas (credenciais/tentativas caem antes do emissor; a
--    sequência é por documento, sem FK, e cai junto)
DROP TABLE IF EXISTS public.nfse_dps_sequences;
DROP TABLE IF EXISTS public.nfse_cert_attempts;
DROP TABLE IF EXISTS public.nfse_issuer_credentials;
DROP TABLE IF EXISTS public.nfse_issuers;  -- leva trigger, policies e índices

DROP FUNCTION IF EXISTS public.nfse_issuers_status_guard();

COMMIT;
