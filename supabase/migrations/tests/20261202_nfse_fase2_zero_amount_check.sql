-- ============================================================
-- Verificação de 20261202_nfse_fase2_zero_amount.sql (rodar no SQL Editor de
-- prod DEPOIS de aplicar a migration).
--
-- Regra (Task 7d, decisão do usuário de 02/12/2026): receita de valor zero
-- (ou negativo) nunca é pendência nem vira nota:
--   * fica fora da lista "sem NFS-e" e da contagem do checklist, em qualquer mês;
--   * nfse_payment_blocks devolve 'invalid_amount' e a reserva recusa com
--     NFSE_INVALID_AMOUNT sem consumir número;
--   * R$ 0,01 continua sendo pendência normal e pode ser emitida.
-- Revisão final (decisão do usuário de 02/12/2026):
--   * I3: em TESTE a data de corte não vale (sem before_cutoff/cutoff_not_set);
--     em produção continua igual. Marcação externa (inclusive a regra antiga
--     por orçamento + dente, R12), valor, nota ativa e data valem nos dois;
--   * I2: nfse_payment_warnings devolve o aviso 'legacy_tooth_mark' (não é
--     bloqueio) quando o dente do pagamento tem marcação antiga (sem
--     pagamento) e o pagamento é do corte em diante.
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado. Termina com a linha
-- 'NFS-e valor zero check OK' ou para no primeiro RAISE EXCEPTION.
-- Rodado ANTES da migration, falha no item 0 (ou no 1, sem a guarda).
--
-- Fixtures: clínica real com membro; emissor da clínica reaproveitado (ou
-- criado) com corte em 2021-06-15; receitas fictícias de jun/2021 com
-- clinic_id explícito. Os checks da fase 2, dos bloqueios, do crédito e da
-- marcação por pagamento continuam valendo.
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_user uuid;
  v_patient uuid;
  v_issuer uuid;
  v_doc_type text;
  v_doc text;
  v_city text;
  v_zero uuid; v_neg uuid; v_cent uuid; v_zero_old uuid;
  v_budget uuid;
  v_before uuid; v_nocut uuid; v_same uuid; v_same_nocut uuid;
  v_lm_after uuid; v_lm_before uuid; v_lm_other uuid;
  v_warn text[];
  c_tooth constant int := 990701;
  v_r record;
  v_blocks text[];
  v_err text;
  v_list uuid[];
  v_cnt int;
  v_chk int;
  v_bad int;
  v_seq_before bigint;
  v_seq_after bigint;
  v_month date;
  v_months int := 0;
  v_cutoff constant date := DATE '2021-06-15';
BEGIN
  IF to_regprocedure('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)') IS NULL
     OR position('invalid_amount' IN
                 pg_get_functiondef('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'FALHA 0: migration 20261202_nfse_fase2_zero_amount.sql não aplicada';
  END IF;
  IF to_regprocedure('public.nfse_payment_warnings(uuid)') IS NULL
     OR to_regprocedure('public.nfse_payment_warnings_for_issuer(uuid,uuid)') IS NULL
     OR position('p_environment = ''production''' IN
                 pg_get_functiondef('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'FALHA 0: versão da revisão final (teste ignora o corte; aviso legacy_tooth_mark) não aplicada';
  END IF;
  -- aviso: só o servidor (service_role) lê; o núcleo, nenhum papel da API
  IF has_function_privilege('anon', 'public.nfse_payment_warnings(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.nfse_payment_warnings(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.nfse_payment_warnings(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.nfse_payment_warnings_for_issuer(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.nfse_payment_warnings_for_issuer(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.nfse_payment_warnings_for_issuer(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FALHA 0: permissões de nfse_payment_warnings(_for_issuer) erradas';
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures
  -- ----------------------------------------------------------
  SELECT p.clinic_id, p.id, cu.user_id
    INTO v_clinic, v_patient, v_user
  FROM public.patients p
  JOIN LATERAL (
    SELECT c.user_id FROM public.clinic_users c
    WHERE c.clinic_id = p.clinic_id ORDER BY c.user_id LIMIT 1
  ) cu ON true
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = p.clinic_id)) DESC, p.id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro e paciente para as fixtures';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK 7D LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET city_ibge_code = COALESCE(city_ibge_code, '3106200') WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = v_cutoff WHERE id = v_issuer;
  SELECT document_type, document, city_ibge_code INTO v_doc_type, v_doc, v_city
  FROM public.nfse_issuers WHERE id = v_issuer;

  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-20', 0, 'CHECK7D zero', v_patient)
  RETURNING id INTO v_zero;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-21', -5, 'CHECK7D negativo', v_patient)
  RETURNING id INTO v_neg;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-22', 0.01, 'CHECK7D um centavo', v_patient)
  RETURNING id INTO v_cent;
  -- zero ANTES do corte (histórico): também fora da lista
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-02', 0, 'CHECK7D zero antigo', v_patient)
  RETURNING id INTO v_zero_old;

  -- ----------------------------------------------------------
  -- 1) Lista "sem NFS-e" e checklist
  -- ----------------------------------------------------------
  SELECT array_agg(transaction_id), count(*) INTO v_list, v_cnt
  FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  IF v_list IS NOT NULL AND (v_zero = ANY (v_list) OR v_zero_old = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 1: receita de R$ 0 apareceu na lista "sem NFS-e"';
  END IF;
  IF v_list IS NOT NULL AND v_neg = ANY (v_list) THEN
    RAISE EXCEPTION 'FALHA 1: receita negativa apareceu na lista "sem NFS-e"';
  END IF;
  IF v_list IS NULL OR NOT (v_cent = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 1: receita de R$ 0,01 sumiu da lista "sem NFS-e"';
  END IF;
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
  IF v_chk IS DISTINCT FROM v_cnt THEN
    RAISE EXCEPTION 'FALHA 1: checklist conta % pendências e a lista tem % (jun/2021)', v_chk, v_cnt;
  END IF;

  -- 1a) em todos os meses com receita da clínica: nenhuma linha <= 0 na lista
  --     e checklist = lista (as contagens históricas só perdem os zeros)
  FOR v_month IN
    SELECT DISTINCT date_trunc('month', ft.date)::date FROM public.financial_transactions ft
    WHERE ft.clinic_id = v_clinic AND ft.type = 'income' AND ft.date IS NOT NULL
  LOOP
    SELECT count(*), count(*) FILTER (WHERE g.amount IS NULL OR g.amount <= 0) INTO v_cnt, v_bad
    FROM public.get_payments_without_nfse(v_clinic, extract(year FROM v_month)::int, extract(month FROM v_month)::int) g;
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'FALHA 1a: % receitas de valor <= 0 na lista de %', v_bad, to_char(v_month, 'MM/YYYY');
    END IF;
    v_chk := (public.get_accountant_checklist(v_clinic, extract(year FROM v_month)::int, extract(month FROM v_month)::int)
              -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
    IF v_chk IS DISTINCT FROM v_cnt THEN
      RAISE EXCEPTION 'FALHA 1a: checklist conta % pendências e a lista tem % (%)', v_chk, v_cnt, to_char(v_month, 'MM/YYYY');
    END IF;
    v_months := v_months + 1;
  END LOOP;
  RAISE NOTICE 'histórico: % meses conferidos (lista sem valor <= 0; checklist = lista)', v_months;

  -- ----------------------------------------------------------
  -- 2) Bloqueio invalid_amount (prévia)
  -- ----------------------------------------------------------
  v_blocks := public.nfse_payment_blocks(v_zero, 'test');
  IF NOT ('invalid_amount' = ANY (v_blocks)) THEN
    RAISE EXCEPTION 'FALHA 2: receita de R$ 0 sem bloqueio invalid_amount: %', v_blocks;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_neg, 'test');
  IF NOT ('invalid_amount' = ANY (v_blocks)) THEN
    RAISE EXCEPTION 'FALHA 2: receita negativa sem bloqueio invalid_amount: %', v_blocks;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_cent, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 2: receita de R$ 0,01 bloqueada: %', v_blocks;
  END IF;

  -- ----------------------------------------------------------
  -- 3) Reserva: R$ 0 e negativo recusados sem consumir número; R$ 0,01 OK
  -- ----------------------------------------------------------
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_before;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_zero, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_INVALID_AMOUNT%' THEN
    RAISE EXCEPTION 'FALHA 3: reserva de R$ 0 — esperado NFSE_INVALID_AMOUNT, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_neg, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_INVALID_AMOUNT%' THEN
    RAISE EXCEPTION 'FALHA 3: reserva de valor negativo — esperado NFSE_INVALID_AMOUNT, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA 3: reserva recusada consumiu número (% → %)', v_seq_before, v_seq_after;
  END IF;
  IF EXISTS (SELECT 1 FROM public.nfse_documents WHERE financial_transaction_id IN (v_zero, v_neg)) THEN
    RAISE EXCEPTION 'FALHA 3: reserva recusada gravou nota';
  END IF;

  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_cent, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true OR v_r.document_id IS NULL THEN
    RAISE EXCEPTION 'FALHA 3: reserva de R$ 0,01 não criou nota (%)', row_to_json(v_r);
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures da revisão final (I2/I3): receitas fictícias de jun/2021
  -- ----------------------------------------------------------
  SELECT b.id INTO v_budget FROM public.budgets b WHERE b.clinic_id = v_clinic ORDER BY b.id LIMIT 1;
  IF v_budget IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: clínica das fixtures sem orçamento';
  END IF;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-10', 10, 'CHECK7D-F antes do corte', v_patient)
  RETURNING id INTO v_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-11', 10, 'CHECK7D-F sem corte', v_patient)
  RETURNING id INTO v_nocut;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-12', 10, 'CHECK7D-F mesmo pagamento', v_patient)
  RETURNING id INTO v_same;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-13', 10, 'CHECK7D-F mesmo pagamento sem corte', v_patient)
  RETURNING id INTO v_same_nocut;
  -- dente com marcação antiga (orçamento + dente, sem pagamento): uma parcela
  -- antes do corte, uma depois; outro dente do mesmo orçamento sem marcação
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-20', 10, 'Canal (PIX) - CHECK7D-F (2/2)', v_patient,
          v_budget, c_tooth)
  RETURNING id INTO v_lm_after;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-05', 10, 'Canal (PIX) - CHECK7D-F (1/2)', v_patient,
          v_budget, c_tooth)
  RETURNING id INTO v_lm_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-20', 10, 'Coroa (PIX) - CHECK7D-F', v_patient,
          v_budget, c_tooth + 1)
  RETURNING id INTO v_lm_other;
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_budget, c_tooth, 'CHECK7D-F-LEGACY', DATE '2021-06-01', 20, 'issued', true);

  -- ----------------------------------------------------------
  -- 4) "teste: pagamento antes do corte/sem corte pode ser reservado;
  --     produção: continua recusado"
  -- ----------------------------------------------------------
  v_blocks := public.nfse_payment_blocks(v_before, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 4: em teste, pagamento antes do corte ainda bloqueado: %', v_blocks;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_before, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['before_cutoff'] THEN
    RAISE EXCEPTION 'FALHA 4: em produção, pagamento antes do corte deveria dar {before_cutoff}, veio %', v_blocks;
  END IF;
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_before, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true OR v_r.document_id IS NULL THEN
    RAISE EXCEPTION 'FALHA 4: reserva de teste antes do corte não criou nota (%)', row_to_json(v_r);
  END IF;
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  v_blocks := public.nfse_payment_blocks(v_nocut, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 4: em teste, emissor sem corte ainda bloqueia: %', v_blocks;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_nocut, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['cutoff_not_set'] THEN
    RAISE EXCEPTION 'FALHA 4: em produção, emissor sem corte deveria dar {cutoff_not_set}, veio %', v_blocks;
  END IF;
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_nocut, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true OR v_r.document_id IS NULL THEN
    RAISE EXCEPTION 'FALHA 4: reserva de teste sem corte não criou nota (%)', row_to_json(v_r);
  END IF;

  -- ----------------------------------------------------------
  -- 5) "teste: marcação externa continua bloqueando" (regra antiga R12 intacta)
  --    e aviso legacy_tooth_mark
  -- ----------------------------------------------------------
  -- 5a) sem corte: a marcação antiga cobre o dente todo; sem aviso (sem corte)
  v_blocks := public.nfse_payment_blocks(v_lm_after, 'test');
  IF v_blocks IS DISTINCT FROM ARRAY['external_note'] THEN
    RAISE EXCEPTION 'FALHA 5a: teste, sem corte, dente com marcação antiga deveria dar {external_note}, veio %', v_blocks;
  END IF;
  v_warn := public.nfse_payment_warnings(v_lm_after);
  IF cardinality(v_warn) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5a: sem corte não há aviso (a regra antiga bloqueia), veio %', v_warn;
  END IF;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_cutoff WHERE id = v_issuer;

  -- 5b) antes do corte: bloqueio pela regra antiga, em teste e em produção; sem aviso
  v_blocks := public.nfse_payment_blocks(v_lm_before, 'test');
  IF v_blocks IS DISTINCT FROM ARRAY['external_note'] THEN
    RAISE EXCEPTION 'FALHA 5b: teste, antes do corte, dente com marcação antiga deveria dar {external_note}, veio %', v_blocks;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_lm_before, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['external_note', 'before_cutoff'] THEN
    RAISE EXCEPTION 'FALHA 5b: produção, antes do corte, deveria dar {external_note,before_cutoff}, veio %', v_blocks;
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_before;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_lm_before, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_EXTERNAL_NOTE%' THEN
    RAISE EXCEPTION 'FALHA 5b: reserva de teste sobre marcação antiga — esperado NFSE_EXTERNAL_NOTE, veio %',
      COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before
     OR EXISTS (SELECT 1 FROM public.nfse_documents WHERE financial_transaction_id = v_lm_before) THEN
    RAISE EXCEPTION 'FALHA 5b: reserva recusada consumiu número ou gravou nota';
  END IF;
  v_warn := public.nfse_payment_warnings(v_lm_before);
  IF cardinality(v_warn) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5b: antes do corte não há aviso (a regra antiga já bloqueia), veio %', v_warn;
  END IF;

  -- 5c) do corte em diante: livre (R12), com o aviso legacy_tooth_mark
  v_blocks := public.nfse_payment_blocks(v_lm_after, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5c: parcela depois do corte bloqueada: %', v_blocks;
  END IF;
  v_warn := public.nfse_payment_warnings(v_lm_after);
  IF v_warn IS DISTINCT FROM ARRAY['legacy_tooth_mark'] THEN
    RAISE EXCEPTION 'FALHA 5c: parcela depois do corte em dente com marcação antiga deveria avisar {legacy_tooth_mark}, veio %', v_warn;
  END IF;
  -- 5d) sem marcação no dente: sem aviso; pagamento sem orçamento: sem aviso
  v_warn := public.nfse_payment_warnings(v_lm_other);
  IF cardinality(v_warn) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5d: dente sem marcação avisou: %', v_warn;
  END IF;
  v_warn := public.nfse_payment_warnings(v_cent);
  IF cardinality(v_warn) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5d: pagamento sem orçamento avisou: %', v_warn;
  END IF;
  -- 5e) marcação POR PAGAMENTO (7b) não gera o aviso: ela cobre só o próprio pagamento
  UPDATE public.nfse_documents SET status = 'canceled', canceled_at = now()
  WHERE invoice_number = 'CHECK7D-F-LEGACY' AND clinic_id = v_clinic;
  v_warn := public.nfse_payment_warnings(v_lm_after);
  IF cardinality(v_warn) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5e: marcação antiga cancelada ainda avisa: %', v_warn;
  END IF;
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_lm_before, v_budget, c_tooth, 'CHECK7D-F-PERPAY', DATE '2021-06-05', 10, 'issued', true);
  v_warn := public.nfse_payment_warnings(v_lm_after);
  IF cardinality(v_warn) <> 0 THEN
    RAISE EXCEPTION 'FALHA 5e: marcação por pagamento gerou aviso no irmão: %', v_warn;
  END IF;
  -- 5f) a lista "sem NFS-e" e o checklist não mudaram com a revisão
  SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
  IF v_chk IS DISTINCT FROM v_cnt THEN
    RAISE EXCEPTION 'FALHA 5f: checklist conta % pendências e a lista tem %', v_chk, v_cnt;
  END IF;
  SELECT array_agg(transaction_id) INTO v_list FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  -- nota de TESTE não tira o pagamento da lista; marcação por pagamento tira
  -- só o próprio; a parcela depois do corte continua pendente
  IF NOT (v_before = ANY (v_list)) OR NOT (v_nocut = ANY (v_list)) OR v_lm_before = ANY (v_list)
     OR NOT (v_lm_after = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 5f: lista "sem NFS-e" mudou com a revisão';
  END IF;

  -- ----------------------------------------------------------
  -- 6) "exceção do teste não vaza: mesmo pagamento aceito em teste e recusado
  --    em produção antes do corte"
  -- ----------------------------------------------------------
  -- 6a) teste: sem bloqueio de corte e reserva OK
  v_blocks := public.nfse_payment_blocks(v_same, 'test');
  IF 'before_cutoff' = ANY (v_blocks) OR 'cutoff_not_set' = ANY (v_blocks) OR cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 6a: teste mostrou bloqueio para pagamento antes do corte: %', v_blocks;
  END IF;
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_same, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FALHA 6a: reserva de teste do pagamento antes do corte não criou nota (%)', row_to_json(v_r);
  END IF;
  -- 6b) produção simulada (chave ligada só nesta transação, que termina em ROLLBACK)
  UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
  IF NOT FOUND THEN
    INSERT INTO public.nfse_runtime_flags (key, enabled) VALUES ('production_emission', true);
  END IF;
  UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
  v_blocks := public.nfse_payment_blocks(v_same, 'production');
  IF NOT ('before_cutoff' = ANY (v_blocks)) THEN
    RAISE EXCEPTION 'FALHA 6b: produção sem before_cutoff para o mesmo pagamento: %', v_blocks;
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_before;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_same, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_BEFORE_CUTOFF%' THEN
    RAISE EXCEPTION 'FALHA 6b: produção — esperado NFSE_BEFORE_CUTOFF, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before
     OR EXISTS (SELECT 1 FROM public.nfse_documents
                WHERE financial_transaction_id = v_same AND environment = 'production') THEN
    RAISE EXCEPTION 'FALHA 6b: recusa de produção consumiu número (% → %) ou gravou nota', v_seq_before, v_seq_after;
  END IF;
  -- 6c) produção com emissor sem corte → NFSE_CUTOFF_NOT_SET (defesa em
  --     profundidade: os triggers do emissor não deixam esse estado existir,
  --     NFSE_CUTOFF_REQUIRED). Para simular, o guard fica desligado só para
  --     este UPDATE, dentro desta transação (que termina em ROLLBACK).
  ALTER TABLE public.nfse_issuers DISABLE TRIGGER nfse_issuers_status_guard;
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  ALTER TABLE public.nfse_issuers ENABLE TRIGGER nfse_issuers_status_guard;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) <> 'production'
     OR (SELECT app_emission_start_date FROM public.nfse_issuers WHERE id = v_issuer) IS NOT NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: não simulou emissor de produção sem corte';
  END IF;
  v_blocks := public.nfse_payment_blocks(v_same_nocut, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['cutoff_not_set'] THEN
    RAISE EXCEPTION 'FALHA 6c: produção sem corte deveria dar {cutoff_not_set}, veio %', v_blocks;
  END IF;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_same_nocut, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_CUTOFF_NOT_SET%' THEN
    RAISE EXCEPTION 'FALHA 6c: produção sem corte — esperado NFSE_CUTOFF_NOT_SET, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA 6c: recusa de produção consumiu número (% → %)', v_seq_before, v_seq_after;
  END IF;
  -- e o mesmo emissor em teste continua aceitando (sem corte, teste não bloqueia)
  v_blocks := public.nfse_payment_blocks(v_same_nocut, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 6c: teste com emissor sem corte bloqueou: %', v_blocks;
  END IF;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e valor zero check OK' AS resultado;
