-- ============================================================
-- REVERSÃO de 20261202_nfse_fase2_blocks.sql (rodar à mão no SQL Editor).
--
-- Volta ao estado de 20261202_nfse_fase2.sql:
--   * recria nfse_reserve_dps com o texto da fase 2 (regras do pagamento
--     embutidas), mesma assinatura e EXECUTE só service_role;
--   * remove nfse_payment_blocks e nfse_payment_blocks_for_issuer.
-- Depois de reverter, a prévia da edge function nfse-emit (que chama
-- nfse_payment_blocks) deixa de funcionar: reverter junto o deploy da função.
-- Nada é gravado ou apagado nos dados.
-- ============================================================

BEGIN;

-- 1) nfse_reserve_dps — texto de 20261202_nfse_fase2.sql (antes de dropar o núcleo)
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

-- 2) Funções de bloqueio
DROP FUNCTION IF EXISTS public.nfse_payment_blocks(uuid, text);
DROP FUNCTION IF EXISTS public.nfse_payment_blocks_for_issuer(uuid, uuid, text);

COMMIT;
