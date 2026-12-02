-- ============================================================
-- !!! NUNCA rodar em produção — só no Postgres descartável (desliga proteção de nfse_issuers) !!!
-- ============================================================
-- Companheiro de 20261202_nfse_fase2_zero_amount_check.sql.
-- Caso 6c movido do check principal: produção sem corte → cutoff_not_set / NFSE_CUTOFF_NOT_SET; teste continua aceitando.
-- Cria o estado "emissor em produção SEM data de corte", que os triggers de
-- nfse_issuers existem justamente para impedir: por isso o script faz
-- ALTER TABLE … DISABLE TRIGGER nfse_issuers_status_guard (e religa em seguida).
-- Tudo dentro de um único BEGIN … ROLLBACK; termina com a linha 'OK'.
-- Rodar só depois das migrations, em Postgres descartável.
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_patient uuid;
  v_issuer uuid;
  v_doc_type text;
  v_doc text;
  v_city text;
  v_ft uuid;
  v_ft_before uuid;
  v_err text;
  v_blocks text[];
  v_seq_before bigint;
  v_seq_after bigint;
BEGIN
  SELECT p.clinic_id, p.id INTO v_clinic, v_patient
  FROM public.patients p
  WHERE EXISTS (SELECT 1 FROM public.clinic_users c WHERE c.clinic_id = p.clinic_id)
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = p.clinic_id)) DESC, p.id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro e paciente para as fixtures';
  END IF;

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK DESCARTAVEL LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET city_ibge_code = COALESCE(city_ibge_code, '3106200') WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = DATE '2020-01-01'
   WHERE id = v_issuer;
  SELECT document_type, document, city_ibge_code INTO v_doc_type, v_doc, v_city
  FROM public.nfse_issuers WHERE id = v_issuer;

  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'DESCARTAVEL sem corte', v_patient)
  RETURNING id INTO v_ft;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2019-06-01', 10, 'DESCARTAVEL antes do corte', v_patient)
  RETURNING id INTO v_ft_before;

  -- produção simulada: chave ligada e emissor em production
  UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
  IF NOT FOUND THEN
    INSERT INTO public.nfse_runtime_flags (key, enabled) VALUES ('production_emission', true);
  END IF;
  UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;

  -- com a proteção LIGADA o estado é recusado (sanidade do fixture)
  v_err := NULL;
  BEGIN
    UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_CUTOFF_REQUIRED%' THEN
    RAISE EXCEPTION 'FALHA: com o guard ligado, tirar o corte deveria dar NFSE_CUTOFF_REQUIRED, veio %', COALESCE(v_err, 'sucesso');
  END IF;

  -- só agora o guard é desligado (somente descartável), para forçar o estado
  ALTER TABLE public.nfse_issuers DISABLE TRIGGER nfse_issuers_status_guard;
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  ALTER TABLE public.nfse_issuers ENABLE TRIGGER nfse_issuers_status_guard;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) <> 'production'
     OR (SELECT app_emission_start_date FROM public.nfse_issuers WHERE id = v_issuer) IS NOT NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: não simulou emissor de produção sem corte';
  END IF;

  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_before;

  -- prévia: só cutoff_not_set
  v_blocks := public.nfse_payment_blocks(v_ft, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['cutoff_not_set'] THEN
    RAISE EXCEPTION 'FALHA: produção sem corte deveria dar {cutoff_not_set}, veio %', v_blocks;
  END IF;
  -- reserva: a mesma recusa, sem consumir número nem gravar nota
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_ft, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_CUTOFF_NOT_SET%' THEN
    RAISE EXCEPTION 'FALHA: produção sem corte — esperado NFSE_CUTOFF_NOT_SET, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before
     OR EXISTS (SELECT 1 FROM public.nfse_documents WHERE financial_transaction_id = v_ft) THEN
    RAISE EXCEPTION 'FALHA: recusa de produção consumiu número (% → %) ou gravou nota', v_seq_before, v_seq_after;
  END IF;
  -- o mesmo emissor em teste continua aceitando (sem corte, teste não bloqueia)
  v_blocks := public.nfse_payment_blocks(v_ft, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA: teste com emissor sem corte bloqueou: %', v_blocks;
  END IF;

END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE).
SELECT 'NFS-e valor zero check descartável OK' AS resultado;
