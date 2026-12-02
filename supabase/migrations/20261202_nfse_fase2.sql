-- ============================================================
-- NFS-e nacional — fase 2 (emissão): uma nota ativa por pagamento, status
-- da fila, chave de produção e proteção de exclusão de pagamento.
--
-- Plano: docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md (Task 1)
--
-- Antes de aplicar: rodar supabase/migrations/tests/20261202_nfse_fase2_preflight.sql
-- (duplicatas_ativas tem que ser 0). Depois de aplicar:
-- supabase/migrations/tests/20261202_nfse_fase2_check.sql.
-- Reversão: supabase/migrations/rollback/20261202_nfse_fase2_down.sql.
--
-- Produção continua TRAVADA: a linha nfse_runtime_flags('production_emission')
-- nasce com enabled=false e esta migration nunca a liga. Ligar é um UPDATE
-- manual no SQL Editor, fora deste plano.
--
-- Só aditiva para os dados existentes: nenhuma nota muda de status, nenhuma
-- transação/parcela é apagada. O trigger novo em financial_transactions só
-- IMPEDE exclusões (pagamento com nota do app ativa).
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1) Chave de produção — uma linha, lida só por nfse_production_enabled()
--    RLS ligada e nenhuma policy; anon/authenticated sem privilégio algum.
--    service_role só LÊ (as edge functions consultam a função); ligar a
--    chave é um UPDATE manual no SQL Editor (postgres).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nfse_runtime_flags (
  key text PRIMARY KEY,
  enabled boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);

ALTER TABLE public.nfse_runtime_flags ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nfse_runtime_flags FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.nfse_runtime_flags TO service_role;

-- nunca sobrescreve o valor atual (reaplicar a migration não liga nem desliga nada)
INSERT INTO public.nfse_runtime_flags (key, enabled)
VALUES ('production_emission', false)
ON CONFLICT (key) DO NOTHING;

COMMENT ON TABLE public.nfse_runtime_flags IS
  'Chaves globais da NFS-e. production_emission=false trava toda emissão/aprovação em produção. Alterar só pelo SQL Editor.';

CREATE OR REPLACE FUNCTION public.nfse_production_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT f.enabled FROM public.nfse_runtime_flags f WHERE f.key = 'production_emission'),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.nfse_production_enabled() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_production_enabled() TO authenticated, service_role;

-- ------------------------------------------------------------
-- 2) nfse_documents — colunas da emissão/fila/cancelamento e status novos
--    queued    = governo indisponível (503/429), reenvio agendado
--    withdrawn = retirada da fila antes de ir ao governo (número consumido)
-- ------------------------------------------------------------
ALTER TABLE public.nfse_documents
  ADD COLUMN IF NOT EXISTS competence date,
  ADD COLUMN IF NOT EXISTS taker_document_type text,
  ADD COLUMN IF NOT EXISTS dest_document text,
  ADD COLUMN IF NOT EXISTS dest_name text,
  ADD COLUMN IF NOT EXISTS attempt_count int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS queued_since timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_justificativa text,
  ADD COLUMN IF NOT EXISTS cancel_checked_at timestamptz;

ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_taker_document_type_check;
ALTER TABLE public.nfse_documents
  ADD CONSTRAINT nfse_documents_taker_document_type_check
  CHECK (taker_document_type IS NULL OR taker_document_type IN ('cpf', 'cnpj'));

-- status += queued, withdrawn
ALTER TABLE public.nfse_documents DROP CONSTRAINT IF EXISTS nfse_documents_status_check;
ALTER TABLE public.nfse_documents
  ADD CONSTRAINT nfse_documents_status_check CHECK (
    status IN ('issued', 'canceled', 'substituted', 'processing', 'pending_check', 'rejected',
               'queued', 'withdrawn')
  );

COMMENT ON COLUMN public.nfse_documents.competence IS
  'dCompet da DPS, fixada na reserva/confirmação; reenvios usam a mesma.';
COMMENT ON COLUMN public.nfse_documents.cancel_requested_at IS
  'Cancelamento pedido ao governo sem confirmação; a nota segue issued até o evento 101101 ser confirmado.';

-- Guard dos campos só-servidor: mesma regra da fase 1 + status queued/withdrawn
-- e as colunas novas. Ver o comentário completo em 20261201_nfse_issuers.sql §7.
-- SECURITY INVOKER de propósito (current_user = papel do JWT).
CREATE OR REPLACE FUNCTION public.nfse_documents_server_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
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
       OR NEW.status IN ('processing', 'pending_check', 'rejected', 'queued', 'withdrawn')
       OR NEW.competence IS NOT NULL
       OR NEW.taker_document_type IS NOT NULL
       OR NEW.dest_document IS NOT NULL
       OR NEW.dest_name IS NOT NULL
       OR NEW.attempt_count IS DISTINCT FROM 0
       OR NEW.next_attempt_at IS NOT NULL
       OR NEW.queued_since IS NOT NULL
       OR NEW.cancel_requested_at IS NOT NULL
       OR NEW.cancel_justificativa IS NOT NULL
       OR NEW.cancel_checked_at IS NOT NULL THEN
      RAISE EXCEPTION 'nfse_documents: ambiente e campos da emissão só podem ser definidos pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF (NEW.environment, NEW.issuer_id, NEW.dps_id, NEW.dps_number, NEW.access_key,
        NEW.last_attempt_at, NEW.rejection_code, NEW.rejection_message,
        NEW.competence, NEW.taker_document_type, NEW.dest_document, NEW.dest_name,
        NEW.attempt_count, NEW.next_attempt_at, NEW.queued_since,
        NEW.cancel_requested_at, NEW.cancel_justificativa, NEW.cancel_checked_at)
       IS DISTINCT FROM
       (OLD.environment, OLD.issuer_id, OLD.dps_id, OLD.dps_number, OLD.access_key,
        OLD.last_attempt_at, OLD.rejection_code, OLD.rejection_message,
        OLD.competence, OLD.taker_document_type, OLD.dest_document, OLD.dest_name,
        OLD.attempt_count, OLD.next_attempt_at, OLD.queued_since,
        OLD.cancel_requested_at, OLD.cancel_justificativa, OLD.cancel_checked_at)
       OR (NEW.status IS DISTINCT FROM OLD.status
           AND (OLD.status IN ('processing', 'pending_check', 'rejected', 'queued', 'withdrawn')
                OR NEW.status IN ('processing', 'pending_check', 'rejected', 'queued', 'withdrawn'))) THEN
      RAISE EXCEPTION 'nfse_documents: ambiente e campos da emissão só podem ser alterados pelo servidor'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_documents_server_fields_guard() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 3) No máximo UMA nota ativa por pagamento e ambiente
--    Aborta se já houver duplicata: decidir caso a caso (nada é apagado).
--    O preflight lista as duplicatas.
-- ------------------------------------------------------------
DO $$
DECLARE
  v_dups int;
BEGIN
  SELECT count(*) INTO v_dups
  FROM (
    SELECT 1
    FROM public.nfse_documents
    WHERE financial_transaction_id IS NOT NULL
      AND status IN ('processing', 'pending_check', 'queued', 'issued')
    GROUP BY financial_transaction_id, environment
    HAVING count(*) > 1
  ) d;
  IF v_dups > 0 THEN
    RAISE EXCEPTION 'nfse fase2: % pagamentos com mais de uma nota ativa — rode o preflight', v_dups;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS nfse_documents_one_active_per_payment
  ON public.nfse_documents (financial_transaction_id, environment)
  WHERE financial_transaction_id IS NOT NULL
    AND status IN ('processing', 'pending_check', 'queued', 'issued');

-- ------------------------------------------------------------
-- 4) nfse_issuers — alíquota aproximada, apuração do Simples, destinatário,
--    data de corte da emissão pelo app
-- ------------------------------------------------------------
ALTER TABLE public.nfse_issuers
  ADD COLUMN IF NOT EXISTS approx_tax_rate numeric(5,2),
  ADD COLUMN IF NOT EXISTS send_patient_as_dest boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS app_emission_start_date date;

ALTER TABLE public.nfse_issuers DROP CONSTRAINT IF EXISTS nfse_issuers_approx_tax_rate_check;
ALTER TABLE public.nfse_issuers
  ADD CONSTRAINT nfse_issuers_approx_tax_rate_check
  CHECK (approx_tax_rate IS NULL OR (approx_tax_rate >= 0 AND approx_tax_rate < 100));

ALTER TABLE public.nfse_issuers DROP CONSTRAINT IF EXISTS nfse_issuers_simples_apuracao_check;
ALTER TABLE public.nfse_issuers
  ADD CONSTRAINT nfse_issuers_simples_apuracao_check
  CHECK (simples_apuracao IS NULL OR simples_apuracao IN ('1', '2', '3'));

COMMENT ON COLUMN public.nfse_issuers.approx_tax_rate IS
  'Alíquota aproximada do Simples (%) informada na DPS (totTrib).';
COMMENT ON COLUMN public.nfse_issuers.send_patient_as_dest IS
  'Envia o paciente como destinatário (indDest=1) quando o pagador é outro. Desligado por padrão.';
COMMENT ON COLUMN public.nfse_issuers.app_emission_start_date IS
  'Pagamentos com data anterior foram tratados fora do sistema: emissão pelo app bloqueada. NULL = emissão por pagamento bloqueada.';

-- mesmos critérios da fase 1: admin define na tela (RLS: owner/admin)
GRANT INSERT (approx_tax_rate, simples_apuracao, send_patient_as_dest, app_emission_start_date)
  ON public.nfse_issuers TO authenticated;
GRANT UPDATE (approx_tax_rate, simples_apuracao, send_patient_as_dest, app_emission_start_date)
  ON public.nfse_issuers TO authenticated;

-- Guard de status: igual à fase 1, com approx_tax_rate e send_patient_as_dest
-- entre os dados fiscais (production → test_ok, test_ok → verified).
-- app_emission_start_date não mexe no status.
CREATE OR REPLACE FUNCTION public.nfse_issuers_status_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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
         NEW.ibs_cbs_cst, NEW.ibs_cbs_class_code, NEW.default_description, NEW.special_regime,
         NEW.approx_tax_rate, NEW.send_patient_as_dest)
     IS DISTINCT FROM (OLD.tax_regime, OLD.simples_anexo, OLD.simples_apuracao, OLD.service_code, OLD.iss_rate,
         OLD.ibs_cbs_cst, OLD.ibs_cbs_class_code, OLD.default_description, OLD.special_regime,
         OLD.approx_tax_rate, OLD.send_patient_as_dest) THEN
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

-- Trava de produção do emissor: status 'production' só com a chave ligada.
-- Vale para todos os papéis (service_role e SQL Editor incluídos).
-- O nome do trigger ordena DEPOIS de nfse_issuers_status_guard (triggers
-- BEFORE rodam em ordem alfabética): uma mudança de dado fiscal num emissor
-- em produção primeiro é rebaixada para test_ok pelo guard e passa aqui.
CREATE OR REPLACE FUNCTION public.nfse_issuers_status_lock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'production' AND NOT public.nfse_production_enabled() THEN
    RAISE EXCEPTION 'NFSE_PRODUCTION_LOCKED: emissão em produção desligada'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_issuers_status_lock() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS nfse_issuers_status_lock ON public.nfse_issuers;
CREATE TRIGGER nfse_issuers_status_lock
  BEFORE INSERT OR UPDATE ON public.nfse_issuers
  FOR EACH ROW EXECUTE FUNCTION public.nfse_issuers_status_lock();

-- ------------------------------------------------------------
-- 5) nfse_reserve_dps — nova assinatura (+ p_competence) e retorno (+ created)
--    Regras novas, nesta ordem, ANTES de incrementar a sequência:
--      produção sem pagamento                 → NFSE_PAYMENT_REQUIRED
--      produção com a chave desligada         → NFSE_PRODUCTION_LOCKED
--      com pagamento: da clínica e receita
--      categoria 'Crédito do Paciente'        → NFSE_PATIENT_CREDIT
--      pagamento sem data                     → NFSE_PAYMENT_DATE_MISSING
--      nota ativa no mesmo (pagamento, ambiente) → devolve a mesma, created=false
--      pagamento com nota real (produção, issued/substituted) por pagamento
--        OU por orçamento+dente — mesma regra de get_payments_without_nfse
--                                               → NFSE_EXTERNAL_NOTE
--      data do pagamento antes do corte         → NFSE_BEFORE_CUTOFF
--      emissor sem data de corte                → NFSE_CUTOFF_NOT_SET
--    Corrida no índice de nota ativa: a reserva perdedora é desfeita (número
--    não consumido) e devolve a nota vencedora com created=false.
-- ------------------------------------------------------------
DROP FUNCTION IF EXISTS public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.nfse_reserve_dps(uuid, text, uuid, text, text, text, text, date);

CREATE FUNCTION public.nfse_reserve_dps(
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
  v_ft public.financial_transactions%ROWTYPE;
  v_active record;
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
    SELECT * INTO v_ft FROM public.financial_transactions ft
    WHERE ft.id = p_financial_transaction_id AND ft.clinic_id = v_issuer.clinic_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'nfse_reserve_dps: pagamento não pertence à clínica do emissor';
    END IF;
    IF v_ft.type IS DISTINCT FROM 'income' THEN
      RAISE EXCEPTION 'nfse_reserve_dps: pagamento não é receita';
    END IF;
    -- depósito de crédito do paciente: a nota sai no procedimento que consome
    -- o crédito (mesma exclusão de get_payments_without_nfse); emitir aqui
    -- daria nota em dobro
    IF NOT (v_ft.category IS DISTINCT FROM 'Crédito do Paciente') THEN
      RAISE EXCEPTION 'NFSE_PATIENT_CREDIT: depósito de crédito do paciente não recebe nota';
    END IF;
    -- sem data o corte não decide (comparação com NULL passaria)
    IF v_ft.date IS NULL THEN
      RAISE EXCEPTION 'NFSE_PAYMENT_DATE_MISSING: pagamento sem data';
    END IF;

    -- idempotente: a nota ativa deste pagamento neste ambiente
    SELECT d.id, d.dps_id, d.dps_number, d.issuer_id INTO v_active
    FROM public.nfse_documents d
    WHERE d.financial_transaction_id = p_financial_transaction_id
      AND d.environment = p_environment
      AND d.status IN ('processing', 'pending_check', 'queued', 'issued')
    LIMIT 1;
    IF FOUND THEN
      IF v_active.issuer_id IS NULL THEN
        -- nota ativa que não é do app (lançada/marcada à mão): não é "a nossa"
        RAISE EXCEPTION 'NFSE_EXTERNAL_NOTE: pagamento já tem nota emitida fora do sistema';
      END IF;
      RETURN QUERY SELECT v_active.id, v_active.dps_id, v_active.dps_number, false;
      RETURN;
    END IF;

    -- nota real já emitida para o pagamento (mesma regra de existência de
    -- get_payments_without_nfse: por pagamento ou por orçamento + item)
    IF EXISTS (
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
      RAISE EXCEPTION 'NFSE_EXTERNAL_NOTE: pagamento já tem nota emitida fora do sistema';
    END IF;

    IF v_issuer.app_emission_start_date IS NOT NULL AND v_ft.date < v_issuer.app_emission_start_date THEN
      RAISE EXCEPTION 'NFSE_BEFORE_CUTOFF: pagamento anterior à data de início da emissão pelo sistema';
    END IF;
    IF v_issuer.app_emission_start_date IS NULL THEN
      RAISE EXCEPTION 'NFSE_CUTOFF_NOT_SET: data de início da emissão pelo sistema não definida';
    END IF;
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

-- ------------------------------------------------------------
-- 6) Fila / verificação: "pegar" uma nota para trabalhar nela
--    Só pega nota cuja última tentativa é mais velha que p_orphan_after
--    (ORPHAN_AFTER = 120 s): duas execuções nunca trabalham na mesma nota.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_claim_document(p_document_id uuid, p_orphan_after interval)
RETURNS SETOF public.nfse_documents
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.nfse_documents d
     SET last_attempt_at = now(),
         attempt_count = d.attempt_count + 1
   WHERE d.id = p_document_id
     AND (
       (d.status IN ('processing', 'pending_check')
        AND d.last_attempt_at < now() - p_orphan_after)
       OR (d.status = 'queued'
           AND d.next_attempt_at <= now()
           AND d.last_attempt_at < now() - p_orphan_after)
     )
  RETURNING d.*;
$$;

REVOKE ALL ON FUNCTION public.nfse_claim_document(uuid, interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_claim_document(uuid, interval) TO service_role;

-- Lote do cron: mesma condição + notas issued com cancelamento pedido e não
-- confirmado (rechecagem a cada 15 min, marcando cancel_checked_at; essas
-- não mexem em last_attempt_at/attempt_count).
CREATE OR REPLACE FUNCTION public.nfse_claim_due(p_limit int, p_orphan_after interval)
RETURNS SETOF public.nfse_documents
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH due AS (
    SELECT d.id
    FROM public.nfse_documents d
    WHERE (d.status IN ('processing', 'pending_check')
           AND d.last_attempt_at < now() - p_orphan_after)
       OR (d.status = 'queued'
           AND d.next_attempt_at <= now()
           AND d.last_attempt_at < now() - p_orphan_after)
       OR (d.status = 'issued'
           AND d.cancel_requested_at IS NOT NULL
           AND (d.cancel_checked_at IS NULL OR d.cancel_checked_at < now() - interval '15 minutes'))
    ORDER BY d.last_attempt_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.nfse_documents d
     SET last_attempt_at = CASE WHEN d.status = 'issued' THEN d.last_attempt_at ELSE now() END,
         attempt_count = CASE WHEN d.status = 'issued' THEN d.attempt_count ELSE d.attempt_count + 1 END,
         cancel_checked_at = CASE WHEN d.status = 'issued' THEN now() ELSE d.cancel_checked_at END
    FROM due
   WHERE d.id = due.id
  RETURNING d.*;
$$;

REVOKE ALL ON FUNCTION public.nfse_claim_due(int, interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_claim_due(int, interval) TO service_role;

-- ------------------------------------------------------------
-- 7) Proteção de exclusão de pagamento com nota do app ativa
--    produção: processing | pending_check | queued | issued
--    teste:    processing | pending_check | queued  (teste issued não bloqueia:
--              sem validade fiscal)
--    Marcação externa/nota manual (issuer_id NULL) não bloqueia.
--    Vale para todos os papéis, inclusive exclusão em cascata (paciente).
--    SECURITY DEFINER: precisa enxergar a nota mesmo com a RLS de quem apaga.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_block_payment_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.nfse_documents n
    WHERE n.financial_transaction_id = OLD.id
      AND n.issuer_id IS NOT NULL
      AND (
        (n.environment = 'production' AND n.status IN ('processing', 'pending_check', 'queued', 'issued'))
        OR (n.environment = 'test' AND n.status IN ('processing', 'pending_check', 'queued'))
      )
  ) THEN
    RAISE EXCEPTION 'NFSE_ACTIVE_NOTE: pagamento com NFS-e emitida pelo sistema; cancele a nota antes'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_block_payment_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_nfse_block_payment_delete ON public.financial_transactions;
CREATE TRIGGER trg_nfse_block_payment_delete
  BEFORE DELETE ON public.financial_transactions
  FOR EACH ROW EXECUTE FUNCTION public.nfse_block_payment_delete();

COMMIT;
