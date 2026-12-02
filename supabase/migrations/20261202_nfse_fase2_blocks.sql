-- ============================================================
-- NFS-e nacional — fase 2: bloqueios de emissão por pagamento numa função só.
--
-- Plano: docs/superpowers/plans/2026-12-02-nfse-fase2-emissao.md (Task 4,
-- decisão R6). A prévia da emissão (edge function nfse-emit) e a reserva do
-- número (nfse_reserve_dps) usam os MESMOS predicados: a reserva passa a
-- chamar nfse_payment_blocks_for_issuer, e a prévia chama nfse_payment_blocks.
-- A tela e o servidor nunca discordam sobre um bloqueio.
--
-- Requer 20261202_nfse_fase2.sql aplicada.
-- Depois de aplicar: supabase/migrations/tests/20261202_nfse_fase2_blocks_check.sql
-- (e o check da fase 2, tests/20261202_nfse_fase2_check.sql, continua valendo).
-- Reversão: supabase/migrations/rollback/20261202_nfse_fase2_blocks_down.sql.
--
-- nfse_reserve_dps mantém assinatura, retorno, códigos de erro, mensagens e
-- ordem. Só leitura para os dados existentes: nada é gravado ou apagado.
--
-- Códigos devolvidos, na ordem em que a reserva os avalia:
--   not_income            pagamento não é receita
--   patient_credit        depósito de 'Crédito do Paciente'
--   payment_date_missing  pagamento sem data
--   active_note           nota do app ativa no mesmo (pagamento, ambiente):
--                         a reserva devolve essa nota (created=false)
--   external_note         nota ativa no mesmo (pagamento, ambiente) que não é
--                         do app, OU nota real de produção (issued/substituted)
--                         por pagamento ou por orçamento + item — mesma regra
--                         de get_payments_without_nfse
--   before_cutoff         data do pagamento anterior ao corte do emissor
--   cutoff_not_set        emissor sem data de corte
-- O 1º código é o que a reserva faz; os demais são informativos (prévia).
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1) Núcleo: bloqueios de um pagamento para um emissor
--    Sem privilégio para nenhum papel da API: só as funções SECURITY
--    DEFINER abaixo (mesmo dono) o chamam.
-- ------------------------------------------------------------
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
  -- depósito de crédito do paciente: a nota sai no procedimento que consome o
  -- crédito (mesma exclusão de get_payments_without_nfse)
  IF NOT (v_ft.category IS DISTINCT FROM 'Crédito do Paciente') THEN
    v_blocks := array_append(v_blocks, 'patient_credit'::text);
  END IF;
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

-- ------------------------------------------------------------
-- 2) Prévia (edge function): bloqueios do pagamento para o emissor da
--    clínica do pagamento (emissor único por conta). Só service_role.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.nfse_payment_blocks(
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
  v_issuer_id uuid;
BEGIN
  SELECT i.id INTO v_issuer_id
  FROM public.financial_transactions ft
  JOIN public.nfse_issuers i ON i.clinic_id = ft.clinic_id AND i.kind = 'account'
  WHERE ft.id = p_financial_transaction_id;
  IF v_issuer_id IS NULL THEN
    RAISE EXCEPTION 'nfse_payment_blocks: pagamento ou emissor da clínica não encontrado';
  END IF;
  RETURN public.nfse_payment_blocks_for_issuer(v_issuer_id, p_financial_transaction_id, p_environment);
END;
$$;

REVOKE ALL ON FUNCTION public.nfse_payment_blocks(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.nfse_payment_blocks(uuid, text) TO service_role;

-- ------------------------------------------------------------
-- 3) nfse_reserve_dps — mesma assinatura, retorno, códigos e ordem de
--    20261202_nfse_fase2.sql; as regras do pagamento vêm do núcleo acima.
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
