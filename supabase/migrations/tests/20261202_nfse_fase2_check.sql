-- ============================================================
-- Verificação de 20261202_nfse_fase2.sql (rodar no SQL Editor de prod
-- DEPOIS de aplicar a migration).
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado (fixtures, notas,
-- números de DPS, exclusões). Termina com a linha 'NFS-e fase 2 check OK' ou
-- para no primeiro RAISE EXCEPTION, cuja mensagem diz o que falhou. Rodado
-- ANTES da migration, falha logo no primeiro item.
--
-- Fixtures: usa uma clínica real que tenha membro e orçamento (com paciente
-- da mesma clínica), cria pagamentos fictícios com clinic_id explícito e usa
-- dentes fictícios (990001+) para não casar com marcações reais. Reaproveita
-- o emissor da clínica se existir (alterações desfeitas pelo ROLLBACK).
--
-- Observação: o SQL Editor roda como postgres (ignora RLS e grants), por isso
-- privilégios são checados pelo catálogo e as regras "do app" com
-- SET LOCAL ROLE authenticated / service_role.
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_user uuid;
  v_budget uuid;
  v_patient uuid;
  v_issuer uuid;
  v_doc_type text;
  v_doc text;
  v_city text;
  v_ft_idem uuid;
  v_ft_ext_tooth uuid;
  v_ft_ext_ft uuid;
  v_ft_before uuid;
  v_ft_nocut uuid;
  v_ft_expense uuid;
  v_ft_idx uuid;
  v_ft_del_prod uuid;
  v_ft_del_test uuid;
  v_ft_del_pend uuid;
  v_ft_del_queued uuid;
  v_ft_del_ext uuid;
  v_ft_list uuid;
  v_ft_credit uuid;
  v_ft_nodate uuid;
  v_r1 record;
  v_r2 record;
  v_row record;
  v_seq_before bigint;
  v_seq_after bigint;
  v_err text;
  v_err_prod text;
  v_state text;
  v_failed boolean;
  v_cnt int;
  v_rows int;
  v_note uuid;
  v_note2 uuid;
  v_status text;
  v_fn text;
  v_before int;
  v_after int;
  v_tooth int := 990001;  -- dentes fictícios: não colidem com marcações reais
BEGIN
  -- ----------------------------------------------------------
  -- 0) Objetos existem
  -- ----------------------------------------------------------
  IF to_regprocedure('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)') IS NULL THEN
    RAISE EXCEPTION 'FALHA: nfse_reserve_dps com p_competence não existe (migration não aplicada?)';
  END IF;
  IF to_regprocedure('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'FALHA: assinatura antiga de nfse_reserve_dps (7 parâmetros) ainda existe';
  END IF;
  IF (SELECT pg_get_function_result('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)'::regprocedure))
     <> 'TABLE(document_id uuid, dps_id text, dps_number bigint, created boolean)' THEN
    RAISE EXCEPTION 'FALHA: retorno de nfse_reserve_dps diferente do esperado';
  END IF;
  IF to_regprocedure('public.nfse_claim_document(uuid,interval)') IS NULL
     OR to_regprocedure('public.nfse_claim_due(integer,interval)') IS NULL
     OR to_regprocedure('public.nfse_production_enabled()') IS NULL
     OR to_regprocedure('public.nfse_block_payment_delete()') IS NULL THEN
    RAISE EXCEPTION 'FALHA: falta nfse_claim_document/nfse_claim_due/nfse_production_enabled/nfse_block_payment_delete';
  END IF;
  IF to_regclass('public.nfse_runtime_flags') IS NULL THEN
    RAISE EXCEPTION 'FALHA: tabela nfse_runtime_flags não existe';
  END IF;
  SELECT count(*) INTO v_cnt
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'nfse_documents'
    AND column_name IN ('competence','taker_document_type','dest_document','dest_name','attempt_count',
                        'next_attempt_at','queued_since','cancel_requested_at','cancel_justificativa',
                        'cancel_checked_at');
  IF v_cnt <> 10 THEN
    RAISE EXCEPTION 'FALHA: nfse_documents tem % das 10 colunas novas', v_cnt;
  END IF;
  SELECT count(*) INTO v_cnt
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'nfse_issuers'
    AND column_name IN ('approx_tax_rate','send_patient_as_dest','app_emission_start_date');
  IF v_cnt <> 3 THEN
    RAISE EXCEPTION 'FALHA: nfse_issuers tem % das 3 colunas novas', v_cnt;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'nfse_documents'
                 AND indexname = 'nfse_documents_one_active_per_payment') THEN
    RAISE EXCEPTION 'FALHA: índice nfse_documents_one_active_per_payment não existe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.financial_transactions'::regclass
                 AND tgname = 'trg_nfse_block_payment_delete' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'FALHA: trigger trg_nfse_block_payment_delete não existe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.nfse_issuers'::regclass
                 AND tgname = 'nfse_issuers_status_lock' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'FALHA: trigger nfse_issuers_status_lock não existe';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.nfse_issuers'::regclass
                 AND conname = 'nfse_issuers_simples_apuracao_check') THEN
    RAISE EXCEPTION 'FALHA: CHECK nfse_issuers_simples_apuracao_check não existe';
  END IF;

  -- ----------------------------------------------------------
  -- grants: funções só-servidor e a chave de produção
  -- ----------------------------------------------------------
  FOREACH v_fn IN ARRAY ARRAY['public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)',
                              'public.nfse_claim_document(uuid,interval)',
                              'public.nfse_claim_due(integer,interval)'] LOOP
    IF has_function_privilege('authenticated', v_fn, 'execute') THEN
      RAISE EXCEPTION 'FALHA: authenticated pode executar %', v_fn;
    END IF;
    IF has_function_privilege('anon', v_fn, 'execute') THEN
      RAISE EXCEPTION 'FALHA: anon pode executar %', v_fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'execute') THEN
      RAISE EXCEPTION 'FALHA: service_role não pode executar %', v_fn;
    END IF;
  END LOOP;
  IF has_function_privilege('anon', 'public.nfse_production_enabled()', 'execute')
     OR has_function_privilege('public'::name, 'public.nfse_production_enabled()', 'execute') THEN
    RAISE EXCEPTION 'FALHA: anon/PUBLIC pode executar nfse_production_enabled()';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.nfse_production_enabled()', 'execute')
     OR NOT has_function_privilege('service_role', 'public.nfse_production_enabled()', 'execute') THEN
    RAISE EXCEPTION 'FALHA: authenticated/service_role sem EXECUTE em nfse_production_enabled()';
  END IF;
  IF has_table_privilege('authenticated', 'public.nfse_runtime_flags', 'SELECT')
     OR has_table_privilege('authenticated', 'public.nfse_runtime_flags', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.nfse_runtime_flags', 'INSERT')
     OR has_table_privilege('anon', 'public.nfse_runtime_flags', 'SELECT')
     OR has_table_privilege('anon', 'public.nfse_runtime_flags', 'UPDATE')
     OR has_table_privilege('service_role', 'public.nfse_runtime_flags', 'UPDATE') THEN
    RAISE EXCEPTION 'FALHA: nfse_runtime_flags legível/gravável por anon/authenticated (ou gravável por service_role)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.nfse_runtime_flags'::regclass) THEN
    RAISE EXCEPTION 'FALHA: RLS desligada em nfse_runtime_flags';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'nfse_runtime_flags') THEN
    RAISE EXCEPTION 'FALHA: nfse_runtime_flags tem policy';
  END IF;
  -- colunas novas do emissor editáveis pelo admin na tela
  IF NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'approx_tax_rate', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'send_patient_as_dest', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'app_emission_start_date', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'simples_apuracao', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'approx_tax_rate', 'INSERT')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'send_patient_as_dest', 'INSERT')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'app_emission_start_date', 'INSERT') THEN
    RAISE EXCEPTION 'FALHA: authenticated sem privilégio nas colunas novas de nfse_issuers';
  END IF;
  IF has_column_privilege('authenticated', 'public.nfse_issuers', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'FALHA: authenticated pode dar UPDATE em nfse_issuers.status';
  END IF;

  -- ----------------------------------------------------------
  -- producao_travada (parte 1): a chave existe e está desligada
  -- ----------------------------------------------------------
  IF NOT EXISTS (SELECT 1 FROM public.nfse_runtime_flags WHERE key = 'production_emission') THEN
    RAISE EXCEPTION 'FALHA: linha production_emission não existe em nfse_runtime_flags';
  END IF;
  IF public.nfse_production_enabled() IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FALHA: nfse_production_enabled() não é false (produção deveria estar travada)';
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures: clínica com membro e orçamento de paciente da própria clínica
  -- ----------------------------------------------------------
  SELECT b.clinic_id, b.id, b.patient_id, cu.user_id
    INTO v_clinic, v_budget, v_patient, v_user
  FROM public.budgets b
  JOIN public.patients p ON p.id = b.patient_id AND p.clinic_id = b.clinic_id
  JOIN LATERAL (
    SELECT c.user_id FROM public.clinic_users c
    WHERE c.clinic_id = b.clinic_id ORDER BY c.user_id LIMIT 1
  ) cu ON true
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = b.clinic_id)) DESC, b.id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro e orçamento para as fixtures';
  END IF;

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK FASE2 LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET city_ibge_code = COALESCE(city_ibge_code, '3106200') WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = DATE '2020-01-01'
   WHERE id = v_issuer;
  SELECT document_type, document, city_ibge_code INTO v_doc_type, v_doc, v_city
  FROM public.nfse_issuers WHERE id = v_issuer;

  -- pagamentos fictícios (clinic_id explícito; sem orçamento, salvo onde o teste precisa)
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 idempotente', v_patient)
  RETURNING id INTO v_ft_idem;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  -- R12 (Task 7b): vínculo amplo (orçamento+dente) só cobre pagamento antes do corte
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2019-06-01', 10, 'CHECK FASE2 externa dente', v_patient,
          v_budget, v_tooth)
  RETURNING id INTO v_ft_ext_tooth;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 externa ft', v_patient)
  RETURNING id INTO v_ft_ext_ft;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2019-06-01', 10, 'CHECK FASE2 antes do corte', v_patient)
  RETURNING id INTO v_ft_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 sem corte', v_patient)
  RETURNING id INTO v_ft_nocut;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description)
  VALUES (v_clinic, 'expense', 'Material', current_date, 10, 'CHECK FASE2 despesa')
  RETURNING id INTO v_ft_expense;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 indice', v_patient)
  RETURNING id INTO v_ft_idx;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 del prod', v_patient)
  RETURNING id INTO v_ft_del_prod;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 del teste', v_patient)
  RETURNING id INTO v_ft_del_test;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 del pendente', v_patient)
  RETURNING id INTO v_ft_del_pend;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 del fila', v_patient)
  RETURNING id INTO v_ft_del_queued;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 del externa', v_patient)
  RETURNING id INTO v_ft_del_ext;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECK FASE2 lista', v_patient)
  RETURNING id INTO v_ft_list;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Crédito do Paciente', current_date, 10, 'CHECK FASE2 crédito', v_patient)
  RETURNING id INTO v_ft_credit;

  -- ----------------------------------------------------------
  -- reserve_idempotente
  -- ----------------------------------------------------------
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_before;
  SELECT * INTO v_r1 FROM public.nfse_reserve_dps(v_issuer, 'test', v_ft_idem, v_city, v_doc_type, v_doc, '1',
                                                  current_date);
  SELECT * INTO v_r2 FROM public.nfse_reserve_dps(v_issuer, 'test', v_ft_idem, v_city, v_doc_type, v_doc, '1',
                                                  current_date);
  SELECT last_number INTO v_seq_after FROM public.nfse_dps_sequences
  WHERE document_type = v_doc_type AND document = v_doc AND environment = 'test' AND series = '00001';
  IF v_r1.created IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FALHA reserve_idempotente: 1ª reserva não veio com created=true';
  END IF;
  IF v_r2.document_id IS DISTINCT FROM v_r1.document_id OR v_r2.dps_id IS DISTINCT FROM v_r1.dps_id
     OR v_r2.created IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FALHA reserve_idempotente: 2ª reserva deu outra nota ou created=true (% / %)',
      row_to_json(v_r1), row_to_json(v_r2);
  END IF;
  IF v_seq_after <> v_seq_before + 1 THEN
    RAISE EXCEPTION 'FALHA reserve_idempotente: sequência foi de % para % (esperado +1)', v_seq_before, v_seq_after;
  END IF;
  IF (SELECT competence FROM public.nfse_documents WHERE id = v_r1.document_id) IS DISTINCT FROM current_date THEN
    RAISE EXCEPTION 'FALHA reserve_idempotente: competence não gravada';
  END IF;

  -- ----------------------------------------------------------
  -- bloqueio_externa_por_dente (e por pagamento)
  -- ----------------------------------------------------------
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_budget, v_tooth, 'CHECK2-EXT-DENTE', current_date, 10, 'issued', true);
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_ft_ext_ft, 'CHECK2-EXT-FT', current_date, 10, 'issued', true);

  v_seq_before := v_seq_after;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_ft_ext_tooth, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_EXTERNAL_NOTE%' THEN
    RAISE EXCEPTION 'FALHA bloqueio_externa_por_dente: esperado NFSE_EXTERNAL_NOTE, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_ft_ext_ft, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_EXTERNAL_NOTE%' THEN
    RAISE EXCEPTION 'FALHA bloqueio_externa (por pagamento): esperado NFSE_EXTERNAL_NOTE, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT last_number INTO v_seq_after FROM public.nfse_dps_sequences
  WHERE document_type = v_doc_type AND document = v_doc AND environment = 'test' AND series = '00001';
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA bloqueio_externa_por_dente: sequência mudou (% → %)', v_seq_before, v_seq_after;
  END IF;
  IF EXISTS (SELECT 1 FROM public.nfse_documents
             WHERE financial_transaction_id IN (v_ft_ext_tooth) OR
                   (financial_transaction_id = v_ft_ext_ft AND issuer_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'FALHA bloqueio_externa_por_dente: reserva bloqueada deixou nota criada';
  END IF;

  -- ----------------------------------------------------------
  -- corte — só em PRODUÇÃO desde a revisão final (I3, decisão de 02/12/2026:
  -- em teste o corte não vale; ver tests/20261202_nfse_fase2_zero_amount_check.sql).
  -- Produção simulada num subbloco desfeito no fim (chave ligada + emissor em
  -- production; o guard do emissor desligado só para pô-lo em produção sem
  -- corte, estado que os triggers não deixam existir). Vale rodando este
  -- check logo depois da sua migration ou depois de todas.
  -- ----------------------------------------------------------
  v_err := NULL;
  v_err_prod := NULL;
  BEGIN
    UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
    UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
    BEGIN
      PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_ft_before, v_city, v_doc_type, v_doc, '1', current_date);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
    END;
    ALTER TABLE public.nfse_issuers DISABLE TRIGGER nfse_issuers_status_guard;
    UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
    ALTER TABLE public.nfse_issuers ENABLE TRIGGER nfse_issuers_status_guard;
    BEGIN
      PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_ft_nocut, v_city, v_doc_type, v_doc, '1', current_date);
    EXCEPTION WHEN OTHERS THEN v_err_prod := SQLERRM;
    END;
    RAISE EXCEPTION 'CHECK_SIMULACAO_DESFEITA';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'CHECK_SIMULACAO_DESFEITA' THEN RAISE; END IF;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_BEFORE_CUTOFF%' THEN
    RAISE EXCEPTION 'FALHA corte: esperado NFSE_BEFORE_CUTOFF, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  IF v_err_prod IS NULL OR v_err_prod NOT LIKE 'NFSE_CUTOFF_NOT_SET%' THEN
    RAISE EXCEPTION 'FALHA corte: emissor sem data — esperado NFSE_CUTOFF_NOT_SET, veio %', COALESCE(v_err_prod, 'sucesso');
  END IF;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) = 'production'
     OR (SELECT app_emission_start_date FROM public.nfse_issuers WHERE id = v_issuer) IS DISTINCT FROM DATE '2020-01-01'
     OR public.nfse_production_enabled() THEN
    RAISE EXCEPTION 'FALHA interna do script: simulação de produção não foi desfeita';
  END IF;

  -- despesa não é pagamento emitível
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_ft_expense, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE '%não é receita%' THEN
    RAISE EXCEPTION 'FALHA: reserva em despesa — esperado "não é receita", veio %', COALESCE(v_err, 'sucesso');
  END IF;

  -- crédito do paciente: desde a Task 7c (20261202_nfse_fase2_credit_deposit.sql)
  -- o depósito a partir do corte RECEBE nota (antes: NFSE_PATIENT_CREDIT).
  -- Reserva um número; a conferência de sequência abaixo desconta este +1.
  SELECT * INTO v_r2 FROM public.nfse_reserve_dps(v_issuer, 'test', v_ft_credit, v_city, v_doc_type, v_doc, '1',
                                                  current_date);
  IF v_r2.created IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FALHA credito: depósito de crédito depois do corte deveria reservar (Task 7c), veio %',
      row_to_json(v_r2);
  END IF;
  v_seq_before := v_seq_before + 1;

  -- pagamento sem data: o corte não pode decidir → recusa
  IF (SELECT attnotnull FROM pg_attribute
       WHERE attrelid = 'public.financial_transactions'::regclass AND attname = 'date') THEN
    RAISE NOTICE 'AVISO: financial_transactions.date é NOT NULL; caso "pagamento sem data" impossível (PULADO)';
  ELSE
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
    VALUES (v_clinic, 'income', 'Tratamento', NULL, 10, 'CHECK FASE2 sem data', v_patient)
    RETURNING id INTO v_ft_nodate;
    v_err := NULL;
    BEGIN
      PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_ft_nodate, v_city, v_doc_type, v_doc, '1', current_date);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
    END;
    IF v_err IS NULL OR v_err NOT LIKE 'NFSE_PAYMENT_DATE_MISSING%' THEN
      RAISE EXCEPTION 'FALHA sem data: esperado NFSE_PAYMENT_DATE_MISSING, veio %', COALESCE(v_err, 'sucesso');
    END IF;
  END IF;

  SELECT last_number INTO v_seq_after FROM public.nfse_dps_sequences
  WHERE document_type = v_doc_type AND document = v_doc AND environment = 'test' AND series = '00001';
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA corte/sem data: reservas recusadas consumiram número (% → %)', v_seq_before, v_seq_after;
  END IF;

  -- ----------------------------------------------------------
  -- producao_travada (parte 2)
  -- ----------------------------------------------------------
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), -1) INTO v_seq_before;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_ft_nocut, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_PRODUCTION_LOCKED%' THEN
    RAISE EXCEPTION 'FALHA producao_travada: reserva em produção — esperado NFSE_PRODUCTION_LOCKED, veio %',
      COALESCE(v_err, 'sucesso');
  END IF;
  -- produção sem pagamento: recusada (sem ele as regras de externa/corte não rodam)
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', NULL, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_PAYMENT_REQUIRED%' THEN
    RAISE EXCEPTION 'FALHA producao_sem_pagamento: esperado NFSE_PAYMENT_REQUIRED, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), -1) INTO v_seq_after;
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA producao_travada: sequência de produção mudou';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  EXECUTE 'SET LOCAL ROLE service_role';
  v_err := NULL;
  BEGIN
    UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  EXECUTE 'RESET ROLE';
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_PRODUCTION_LOCKED%' THEN
    RAISE EXCEPTION 'FALHA producao_travada: service_role pôs emissor em production — veio %', COALESCE(v_err, 'sucesso');
  END IF;
  IF (SELECT status FROM public.nfse_issuers WHERE id = v_issuer) = 'production' THEN
    RAISE EXCEPTION 'FALHA producao_travada: emissor ficou em production';
  END IF;

  -- controle: nota de TESTE avulsa (sem pagamento) continua sendo reservada
  SELECT * INTO v_r2 FROM public.nfse_reserve_dps(v_issuer, 'test', NULL, v_city, v_doc_type, v_doc, '1', NULL);
  IF v_r2.created IS DISTINCT FROM true OR v_r2.document_id IS NULL THEN
    RAISE EXCEPTION 'FALHA: nota de teste sem pagamento deixou de ser reservada';
  END IF;

  -- ----------------------------------------------------------
  -- indice: no máximo uma nota ativa por (pagamento, ambiente)
  -- ----------------------------------------------------------
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_ft_idx, 'CHECK2-IDX-1', current_date, 10, 'issued', 'test', v_issuer,
          'CHECK2' || md5(random()::text));
  v_state := NULL;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                       service_value, status, environment, issuer_id, dps_id)
    VALUES (v_clinic, v_ft_idx, 'CHECK2-IDX-2', current_date, 10, 'issued', 'test', v_issuer,
            'CHECK2' || md5(random()::text));
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '23505' THEN
    RAISE EXCEPTION 'FALHA indice: 2ª nota ativa no mesmo pagamento/ambiente — esperado unique_violation, veio %',
      COALESCE(v_state, 'sucesso');
  END IF;
  -- teste e produção no mesmo pagamento convivem
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment)
  VALUES (v_clinic, v_ft_idx, 'CHECK2-IDX-PROD', current_date, 10, 'issued', 'production');
  -- withdrawn / rejected / canceled não contam como ativas
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_ft_idx, 'CHECK2-IDX-W', current_date, 10, 'withdrawn', 'test', v_issuer,
          'CHECK2' || md5(random()::text)),
         (v_clinic, v_ft_idx, 'CHECK2-IDX-R', current_date, 10, 'rejected', 'test', v_issuer,
          'CHECK2' || md5(random()::text)),
         (v_clinic, v_ft_idx, 'CHECK2-IDX-C', current_date, 10, 'canceled', 'test', v_issuer,
          'CHECK2' || md5(random()::text));
  -- queued conta como ativa
  v_state := NULL;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                       service_value, status, environment, issuer_id, dps_id)
    VALUES (v_clinic, v_ft_idx, 'CHECK2-IDX-Q', current_date, 10, 'queued', 'test', v_issuer,
            'CHECK2' || md5(random()::text));
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '23505' THEN
    RAISE EXCEPTION 'FALHA indice: nota queued não contou como ativa (veio %)', COALESCE(v_state, 'sucesso');
  END IF;

  -- ----------------------------------------------------------
  -- claim_unico
  -- ----------------------------------------------------------
  INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, status,
                                     environment, issuer_id, dps_id, last_attempt_at)
  VALUES (v_clinic, 'CHECK2-CLAIM-P', current_date, 10, 'pending_check', 'test', v_issuer,
          'CHECK2' || md5(random()::text), now() - interval '10 minutes')
  RETURNING id INTO v_note;
  SELECT count(*) INTO v_cnt FROM public.nfse_claim_document(v_note, interval '2 minutes');
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'FALHA claim_unico: 1ª claim de pending_check devolveu % linhas (esperado 1)', v_cnt;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.nfse_claim_document(v_note, interval '2 minutes');
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA claim_unico: 2ª claim devolveu % linhas (esperado 0)', v_cnt;
  END IF;
  IF (SELECT attempt_count FROM public.nfse_documents WHERE id = v_note) <> 1 THEN
    RAISE EXCEPTION 'FALHA claim_unico: attempt_count não subiu 1';
  END IF;

  INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, status,
                                     environment, issuer_id, dps_id, last_attempt_at, next_attempt_at)
  VALUES (v_clinic, 'CHECK2-CLAIM-Q', current_date, 10, 'queued', 'test', v_issuer,
          'CHECK2' || md5(random()::text), now() - interval '10 minutes', now() + interval '1 hour')
  RETURNING id INTO v_note2;
  SELECT count(*) INTO v_cnt FROM public.nfse_claim_document(v_note2, interval '2 minutes');
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA claim_unico: queued com next_attempt_at no futuro foi pega';
  END IF;
  -- controle: vencida é pega
  UPDATE public.nfse_documents SET next_attempt_at = now() - interval '1 minute' WHERE id = v_note2;
  SELECT count(*) INTO v_cnt FROM public.nfse_claim_document(v_note2, interval '2 minutes');
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'FALHA claim_unico (controle): queued vencida não foi pega';
  END IF;

  -- lote: cancelamento pendente é pego uma vez e marcado
  INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, status,
                                     environment, issuer_id, dps_id, last_attempt_at, cancel_requested_at)
  VALUES (v_clinic, 'CHECK2-CLAIM-C', current_date, 10, 'issued', 'test', v_issuer,
          'CHECK2' || md5(random()::text), now() - interval '1 day', now() - interval '1 hour')
  RETURNING id INTO v_note;
  SELECT count(*) INTO v_cnt FROM public.nfse_claim_due(1000, interval '2 minutes') c WHERE c.id = v_note;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'FALHA claim_due: nota issued com cancelamento pendente não foi pega';
  END IF;
  IF (SELECT cancel_checked_at FROM public.nfse_documents WHERE id = v_note) IS NULL THEN
    RAISE EXCEPTION 'FALHA claim_due: cancel_checked_at não foi marcado';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.nfse_claim_due(1000, interval '2 minutes') c
  WHERE c.id IN (v_note, v_note2);
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA claim_due: 2º lote pegou de novo notas já pegas';
  END IF;

  -- ----------------------------------------------------------
  -- exclusao
  -- ----------------------------------------------------------
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_ft_del_prod, 'CHECK2-DEL-PROD', current_date, 10, 'issued', 'production', v_issuer,
          'CHECK2' || md5(random()::text)),
         (v_clinic, v_ft_del_test, 'CHECK2-DEL-TEST', current_date, 10, 'issued', 'test', v_issuer,
          'CHECK2' || md5(random()::text)),
         (v_clinic, v_ft_del_pend, 'CHECK2-DEL-PEND', current_date, 10, 'pending_check', 'test', v_issuer,
          'CHECK2' || md5(random()::text)),
         (v_clinic, v_ft_del_queued, 'CHECK2-DEL-Q', current_date, 10, 'queued', 'test', v_issuer,
          'CHECK2' || md5(random()::text));
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_ft_del_ext, 'CHECK2-DEL-EXT', current_date, 10, 'issued', true);

  v_err := NULL;
  BEGIN
    DELETE FROM public.financial_transactions WHERE id = v_ft_del_prod;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; v_state := SQLSTATE;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%' OR v_state <> 'P0001' THEN
    RAISE EXCEPTION 'FALHA exclusao: pagamento com nota de produção do app — esperado NFSE_ACTIVE_NOTE, veio %',
      COALESCE(v_err, 'apagou');
  END IF;

  v_err := NULL;
  v_rows := 0;
  BEGIN
    DELETE FROM public.financial_transactions WHERE id = v_ft_del_test;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FALHA exclusao: pagamento com nota de TESTE issued não foi apagado (erro: %)', COALESCE(v_err, 'nenhum');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.nfse_documents
                 WHERE invoice_number = 'CHECK2-DEL-TEST' AND clinic_id = v_clinic
                   AND financial_transaction_id IS NULL) THEN
    RAISE EXCEPTION 'FALHA exclusao: nota de teste sumiu ou manteve o vínculo com o pagamento apagado';
  END IF;

  v_err := NULL;
  BEGIN
    DELETE FROM public.financial_transactions WHERE id = v_ft_del_pend;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%' THEN
    RAISE EXCEPTION 'FALHA exclusao: pagamento com nota de teste pending_check — esperado NFSE_ACTIVE_NOTE, veio %',
      COALESCE(v_err, 'apagou');
  END IF;

  v_err := NULL;
  BEGIN
    DELETE FROM public.financial_transactions WHERE id = v_ft_del_queued;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%' THEN
    RAISE EXCEPTION 'FALHA exclusao: pagamento com nota de teste queued — esperado NFSE_ACTIVE_NOTE, veio %',
      COALESCE(v_err, 'apagou');
  END IF;

  v_err := NULL;
  v_rows := 0;
  BEGIN
    DELETE FROM public.financial_transactions WHERE id = v_ft_del_ext;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FALHA exclusao: pagamento com marcação externa não foi apagado (erro: %)', COALESCE(v_err, 'nenhum');
  END IF;

  -- ----------------------------------------------------------
  -- pagamentos sem NFS-e: nota de teste issued não muda a lista
  -- ----------------------------------------------------------
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_before
  FROM public.get_payments_without_nfse(v_clinic, EXTRACT(YEAR FROM current_date)::int,
                                        EXTRACT(MONTH FROM current_date)::int);
  IF NOT EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, EXTRACT(YEAR FROM current_date)::int,
                                                                EXTRACT(MONTH FROM current_date)::int) g
                 WHERE g.transaction_id = v_ft_list) THEN
    RAISE EXCEPTION 'FALHA interna do script: pagamento fixture não aparece em get_payments_without_nfse';
  END IF;
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_ft_list, 'CHECK2-LIST', current_date, 10, 'issued', 'test', v_issuer,
          'CHECK2' || md5(random()::text));
  SELECT count(*) INTO v_after
  FROM public.get_payments_without_nfse(v_clinic, EXTRACT(YEAR FROM current_date)::int,
                                        EXTRACT(MONTH FROM current_date)::int);
  IF v_after <> v_before THEN
    RAISE EXCEPTION 'FALHA: nota de teste issued mudou "pagamentos sem NFS-e" (% → %)', v_before, v_after;
  END IF;

  -- ----------------------------------------------------------
  -- guard: como o app (authenticated) não mexe em status/colunas novas
  -- ----------------------------------------------------------
  EXECUTE 'SET LOCAL ROLE authenticated';
  INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, created_by)
  VALUES (v_clinic, 'CHECK2-MANUAL', current_date, 10, v_user)
  RETURNING id INTO v_note;

  v_state := NULL;
  BEGIN
    UPDATE public.nfse_documents SET status = 'withdrawn' WHERE id = v_note;
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FALHA guard: authenticated pôs status withdrawn (veio %)', COALESCE(v_state, 'sucesso');
  END IF;
  v_state := NULL;
  BEGIN
    UPDATE public.nfse_documents SET cancel_requested_at = now() WHERE id = v_note;
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FALHA guard: authenticated alterou cancel_requested_at (veio %)', COALESCE(v_state, 'sucesso');
  END IF;
  v_state := NULL;
  BEGIN
    UPDATE public.nfse_documents SET competence = current_date WHERE id = v_note;
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FALHA guard: authenticated alterou competence (veio %)', COALESCE(v_state, 'sucesso');
  END IF;
  v_state := NULL;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, status)
    VALUES (v_clinic, 'CHECK2-MANUAL-Q', current_date, 10, 'queued');
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FALHA guard: authenticated inseriu nota queued (veio %)', COALESCE(v_state, 'sucesso');
  END IF;
  -- controle: edição livre de nota manual continua
  UPDATE public.nfse_documents SET notes = 'check fase 2' WHERE id = v_note;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FALHA guard (controle): membro não editou a própria nota manual';
  END IF;
  -- a chave só via função
  v_state := NULL;
  BEGIN
    PERFORM 1 FROM public.nfse_runtime_flags;
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'FALHA: authenticated leu nfse_runtime_flags (veio %)', COALESCE(v_state, 'sucesso');
  END IF;
  IF public.nfse_production_enabled() IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FALHA: authenticated não lê a chave pela função';
  END IF;
  EXECUTE 'RESET ROLE';

  -- ----------------------------------------------------------
  -- emissor: dados fiscais novos rebaixam status; corte não; CHECKs
  -- ----------------------------------------------------------
  UPDATE public.nfse_issuers SET status = 'test_ok' WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET approx_tax_rate = COALESCE(approx_tax_rate, 0) + 1 WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'verified' THEN
    RAISE EXCEPTION 'FALHA: mudar approx_tax_rate em test_ok deu % (esperado verified)', v_status;
  END IF;
  UPDATE public.nfse_issuers SET status = 'test_ok' WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET send_patient_as_dest = NOT send_patient_as_dest WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'verified' THEN
    RAISE EXCEPTION 'FALHA: mudar send_patient_as_dest em test_ok deu % (esperado verified)', v_status;
  END IF;
  UPDATE public.nfse_issuers SET status = 'test_ok' WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET app_emission_start_date = DATE '2021-01-01' WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'test_ok' THEN
    RAISE EXCEPTION 'FALHA: mudar app_emission_start_date alterou o status para %', v_status;
  END IF;
  v_failed := false;
  BEGIN
    UPDATE public.nfse_issuers SET approx_tax_rate = 100 WHERE id = v_issuer;
  EXCEPTION WHEN check_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou approx_tax_rate = 100'; END IF;
  v_failed := false;
  BEGIN
    UPDATE public.nfse_issuers SET approx_tax_rate = -1 WHERE id = v_issuer;
  EXCEPTION WHEN check_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou approx_tax_rate negativa'; END IF;
  v_failed := false;
  BEGIN
    UPDATE public.nfse_issuers SET tax_regime = 'simples', person_kind = 'pj', document_type = 'cnpj',
                                   document = '11222333000181', holder_cpf = NULL, simples_apuracao = '4'
     WHERE id = v_issuer;
  EXCEPTION WHEN check_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou simples_apuracao = 4'; END IF;

  RAISE NOTICE 'NFS-e fase 2 check OK';
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e fase 2 check OK' AS resultado;
