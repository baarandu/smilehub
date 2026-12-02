-- ============================================================
-- REVERSÃO de 20261202_nfse_fase2.sql (rodar à mão no SQL Editor).
--
-- Volta ao estado da fase 1 (20261201_nfse_issuers.sql):
--   * remove o trigger de proteção de exclusão de pagamento, as funções de
--     fila (nfse_claim_document, nfse_claim_due), a trava de produção do
--     emissor, nfse_production_enabled() e a tabela nfse_runtime_flags;
--   * recria nfse_reserve_dps com a assinatura e o texto da fase 1
--     (7 parâmetros, sem created/competence), EXECUTE só service_role;
--   * devolve os guards (nfse_documents_server_fields_guard e
--     nfse_issuers_status_guard) e o CHECK de status da fase 1;
--   * remove o índice de nota ativa por pagamento e as colunas novas de
--     nfse_documents e nfse_issuers (e os CHECKs delas).
-- Nenhuma transação financeira, parcela ou nota é apagada.
--
-- ATENÇÃO — perda de dados intencional: o conteúdo das colunas novas
-- (competência, tomador/destinatário, fila, pedido de cancelamento, alíquota
-- aproximada, data de corte, envio do destinatário) é descartado.
-- Se existir nota com status queued ou withdrawn, a reversão ABORTA (o CHECK
-- da fase 1 não os aceita): decidir o destino dessas notas antes.
-- Os privilégios de EXECUTE das funções-trigger que esta migration revogou de
-- PUBLIC/anon/authenticated continuam revogados (não reabre acesso).
-- ============================================================

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.nfse_documents WHERE status IN ('queued', 'withdrawn')) THEN
    RAISE EXCEPTION 'Reversão abortada: há notas com status queued/withdrawn.';
  END IF;
END $$;

-- 1) Proteção de exclusão de pagamento
DROP TRIGGER IF EXISTS trg_nfse_block_payment_delete ON public.financial_transactions;
DROP FUNCTION IF EXISTS public.nfse_block_payment_delete();

-- 2) Fila
DROP FUNCTION IF EXISTS public.nfse_claim_due(int, interval);
DROP FUNCTION IF EXISTS public.nfse_claim_document(uuid, interval);

-- 3) nfse_reserve_dps — texto da fase 1
DROP FUNCTION IF EXISTS public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text, date);
DROP FUNCTION IF EXISTS public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text);

CREATE OR REPLACE FUNCTION public.nfse_reserve_dps(
  p_issuer_id uuid,
  p_environment text,
  p_financial_transaction_id uuid,
  p_city_ibge text,
  p_doc_type text,
  p_doc text,
  p_series text
)
RETURNS TABLE (document_id uuid, dps_id text, dps_number bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_issuer public.nfse_issuers%ROWTYPE;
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
  IF p_financial_transaction_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.financial_transactions ft
    WHERE ft.id = p_financial_transaction_id AND ft.clinic_id = v_issuer.clinic_id
  ) THEN
    RAISE EXCEPTION 'nfse_reserve_dps: pagamento não pertence à clínica do emissor';
  END IF;

  -- série canônica com 5 dígitos: '1' e '00001' geram o mesmo Id de DPS,
  -- então precisam compartilhar a mesma sequência
  v_series := lpad(p_series, 5, '0');

  -- trava a linha da sequência do EMITENTE (cria se faltar) e incrementa.
  -- Chave = tipo + documento + ambiente + série (o que forma o Id da DPS),
  -- não a linha do emissor: outro emissor com o mesmo documento continua a
  -- mesma numeração em vez de recomeçar em 1 (Id duplicado).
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
    status, environment, issuer_id, dps_id, dps_number, last_attempt_at, issued_externally
  ) VALUES (
    v_issuer.clinic_id, p_financial_transaction_id, v_dps_id,
    (now() AT TIME ZONE 'America/Sao_Paulo')::date, 0,
    'processing', p_environment, p_issuer_id, v_dps_id, v_number, now(), false
  )
  RETURNING d.id INTO v_doc_id;

  RETURN QUERY SELECT v_doc_id, v_dps_id, v_number;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text)
  TO service_role;

-- 4) nfse_issuers — trava de produção, guard da fase 1, colunas novas
DROP TRIGGER IF EXISTS nfse_issuers_status_lock ON public.nfse_issuers;
DROP FUNCTION IF EXISTS public.nfse_issuers_status_lock();

CREATE OR REPLACE FUNCTION public.nfse_issuers_status_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (NEW.document, NEW.document_type, NEW.person_kind, NEW.holder_cpf)
     IS DISTINCT FROM (OLD.document, OLD.document_type, OLD.person_kind, OLD.holder_cpf) THEN
    NEW.status := 'draft';
    NEW.production_approved_by := NULL;
    NEW.production_approved_at := NULL;
    NEW.cert_subject := NULL;
    NEW.cert_document := NULL;
    NEW.cert_document_type := NULL;
    NEW.cert_valid_until := NULL;
    NEW.cert_uploaded_by := NULL;
    NEW.cert_uploaded_at := NULL;
    DELETE FROM public.nfse_issuer_credentials WHERE issuer_id = OLD.id;
  ELSIF (NEW.city_ibge_code, NEW.municipal_registration)
     IS DISTINCT FROM (OLD.city_ibge_code, OLD.municipal_registration) THEN
    NEW.status := 'draft';
    NEW.production_approved_by := NULL;
    NEW.production_approved_at := NULL;
  ELSIF (NEW.tax_regime, NEW.simples_anexo, NEW.simples_apuracao, NEW.service_code, NEW.iss_rate,
         NEW.ibs_cbs_cst, NEW.ibs_cbs_class_code, NEW.default_description, NEW.special_regime)
     IS DISTINCT FROM (OLD.tax_regime, OLD.simples_anexo, OLD.simples_apuracao, OLD.service_code, OLD.iss_rate,
         OLD.ibs_cbs_cst, OLD.ibs_cbs_class_code, OLD.default_description, OLD.special_regime) THEN
    IF OLD.status = 'production' THEN
      NEW.status := 'test_ok';
    ELSIF OLD.status = 'test_ok' THEN
      NEW.status := 'verified';
    END IF;
    NEW.production_approved_by := NULL;
    NEW.production_approved_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_issuers_status_guard() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.nfse_issuers DROP CONSTRAINT IF EXISTS nfse_issuers_approx_tax_rate_check;
ALTER TABLE public.nfse_issuers DROP CONSTRAINT IF EXISTS nfse_issuers_simples_apuracao_check;
-- os privilégios de coluna (INSERT/UPDATE do authenticated) somem com as colunas;
-- simples_apuracao é da fase 1 e mantém os seus
ALTER TABLE public.nfse_issuers
  DROP COLUMN IF EXISTS approx_tax_rate,
  DROP COLUMN IF EXISTS send_patient_as_dest,
  DROP COLUMN IF EXISTS app_emission_start_date;

-- 5) nfse_documents — guard e CHECK da fase 1, índice e colunas novas
CREATE OR REPLACE FUNCTION public.nfse_documents_server_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.issuer_id IS NOT NULL THEN
      RAISE EXCEPTION 'nfse_documents: nota emitida pelo sistema só pode ser alterada ou excluída pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.environment IS DISTINCT FROM 'production'
       OR NEW.issuer_id IS NOT NULL
       OR NEW.dps_id IS NOT NULL
       OR NEW.dps_number IS NOT NULL
       OR NEW.access_key IS NOT NULL
       OR NEW.status IN ('processing', 'pending_check', 'rejected') THEN
      RAISE EXCEPTION 'nfse_documents: ambiente e campos da emissão só podem ser definidos pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF (NEW.environment, NEW.issuer_id, NEW.dps_id, NEW.dps_number, NEW.access_key,
        NEW.last_attempt_at, NEW.rejection_code, NEW.rejection_message)
       IS DISTINCT FROM
       (OLD.environment, OLD.issuer_id, OLD.dps_id, OLD.dps_number, OLD.access_key,
        OLD.last_attempt_at, OLD.rejection_code, OLD.rejection_message)
       OR (NEW.status IS DISTINCT FROM OLD.status
           AND (OLD.status IN ('processing', 'pending_check', 'rejected')
                OR NEW.status IN ('processing', 'pending_check', 'rejected'))) THEN
      RAISE EXCEPTION 'nfse_documents: ambiente e campos da emissão só podem ser alterados pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP INDEX IF EXISTS public.nfse_documents_one_active_per_payment;

ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_status_check;
ALTER TABLE public.nfse_documents
  ADD CONSTRAINT nfse_documents_status_check CHECK (
    status IN ('issued', 'canceled', 'substituted', 'processing', 'pending_check', 'rejected')
  );

ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_taker_document_type_check;
ALTER TABLE public.nfse_documents
  DROP COLUMN IF EXISTS competence,
  DROP COLUMN IF EXISTS taker_document_type,
  DROP COLUMN IF EXISTS dest_document,
  DROP COLUMN IF EXISTS dest_name,
  DROP COLUMN IF EXISTS attempt_count,
  DROP COLUMN IF EXISTS next_attempt_at,
  DROP COLUMN IF EXISTS queued_since,
  DROP COLUMN IF EXISTS cancel_requested_at,
  DROP COLUMN IF EXISTS cancel_justificativa,
  DROP COLUMN IF EXISTS cancel_checked_at;

-- 6) Chave de produção
DROP FUNCTION IF EXISTS public.nfse_production_enabled();
DROP TABLE IF EXISTS public.nfse_runtime_flags;

COMMIT;
