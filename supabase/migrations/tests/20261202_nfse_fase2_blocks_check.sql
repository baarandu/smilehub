-- ============================================================
-- Verificação de 20261202_nfse_fase2_blocks.sql (rodar no SQL Editor de prod
-- DEPOIS de aplicar a migration).
--
-- Prova que a prévia (nfse_payment_blocks) e a reserva (nfse_reserve_dps)
-- concordam: para cada caso, o 1º código da prévia é exatamente o que a
-- reserva faz (recusa com o código correspondente, devolve a nota ativa ou
-- reserva um número novo), e recusas não consomem número.
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado. Termina com a linha
-- 'NFS-e bloqueios check OK' ou para no primeiro RAISE EXCEPTION, cuja
-- mensagem diz o que falhou. Rodado ANTES da migration, falha logo no 1º item.
--
-- Fixtures: como o check da fase 2 — clínica real com membro e orçamento,
-- pagamentos fictícios com clinic_id explícito, dentes fictícios (990101+).
-- O SQL Editor roda como postgres (ignora RLS e grants): privilégios são
-- checados pelo catálogo.
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_budget uuid;
  v_budget2 uuid;
  v_patient uuid;
  v_patient2 uuid;
  v_issuer uuid;
  v_doc_type text;
  v_doc text;
  v_city text;
  v_ft uuid;
  v_ft_free uuid;
  v_ft_idem uuid;
  v_ft_ext_tooth uuid;
  v_ft_ext_ft uuid;
  v_ft_ext_desc uuid;
  v_ft_manual uuid;
  v_ft_before uuid;
  v_ft_nocut uuid;
  v_ft_expense uuid;
  v_ft_credit uuid;
  v_ft_credit_before uuid;
  v_ft_nodate uuid;
  v_ft_credit_nodate uuid;
  v_ft_sib_a uuid;
  v_ft_sib_b uuid;
  v_r record;
  v_case record;
  v_blocks text[];
  v_first text;
  v_outcome text;
  v_expected_doc uuid;
  v_seq_before bigint;
  v_seq_after bigint;
  v_created int := 0;
  v_cases int := 0;
  v_fn text;
  v_cfg text[];
BEGIN
  -- ----------------------------------------------------------
  -- 0) Objetos e privilégios
  -- ----------------------------------------------------------
  IF to_regprocedure('public.nfse_payment_blocks(uuid,text)') IS NULL
     OR to_regprocedure('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'FALHA: nfse_payment_blocks/nfse_payment_blocks_for_issuer não existe (migration não aplicada?)';
  END IF;
  IF to_regprocedure('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)') IS NULL
     OR (SELECT pg_get_function_result('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)'::regprocedure))
        <> 'TABLE(document_id uuid, dps_id text, dps_number bigint, created boolean)' THEN
    RAISE EXCEPTION 'FALHA: assinatura/retorno de nfse_reserve_dps mudou';
  END IF;
  IF (SELECT pg_get_function_result('public.nfse_payment_blocks(uuid,text)'::regprocedure)) <> 'text[]' THEN
    RAISE EXCEPTION 'FALHA: nfse_payment_blocks não devolve text[]';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.nfse_payment_blocks(uuid,text)',
                              'public.nfse_payment_blocks_for_issuer(uuid,uuid,text)'] LOOP
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::regprocedure) THEN
      RAISE EXCEPTION 'FALHA: % não é SECURITY DEFINER', v_fn;
    END IF;
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_fn::regprocedure;
    IF v_cfg IS NULL OR NOT ('search_path=""' = ANY (v_cfg)) THEN
      RAISE EXCEPTION 'FALHA: % sem search_path fixo (%)', v_fn, v_cfg;
    END IF;
    IF has_function_privilege('anon', v_fn, 'execute')
       OR has_function_privilege('authenticated', v_fn, 'execute')
       OR has_function_privilege('public'::name, v_fn, 'execute') THEN
      RAISE EXCEPTION 'FALHA: anon/authenticated/PUBLIC pode executar %', v_fn;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', 'public.nfse_payment_blocks(uuid,text)', 'execute') THEN
    RAISE EXCEPTION 'FALHA: service_role não pode executar nfse_payment_blocks';
  END IF;
  IF has_function_privilege('service_role', 'public.nfse_payment_blocks_for_issuer(uuid,uuid,text)', 'execute') THEN
    RAISE EXCEPTION 'FALHA: service_role executa o núcleo nfse_payment_blocks_for_issuer direto';
  END IF;
  IF has_function_privilege('authenticated', 'public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)', 'execute')
     OR has_function_privilege('anon', 'public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)', 'execute')
     OR NOT has_function_privilege('service_role', 'public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text,date)', 'execute') THEN
    RAISE EXCEPTION 'FALHA: privilégios de nfse_reserve_dps mudaram';
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures
  -- ----------------------------------------------------------
  SELECT b.clinic_id, b.id, b.patient_id
    INTO v_clinic, v_budget, v_patient
  FROM public.budgets b
  JOIN public.patients p ON p.id = b.patient_id AND p.clinic_id = b.clinic_id
  WHERE EXISTS (SELECT 1 FROM public.clinic_users c WHERE c.clinic_id = b.clinic_id)
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = b.clinic_id)) DESC, b.id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro e orçamento para as fixtures';
  END IF;
  -- orçamento sem nenhuma nota (para o caso das parcelas irmãs)
  SELECT b.id, b.patient_id INTO v_budget2, v_patient2
  FROM public.budgets b
  JOIN public.patients p ON p.id = b.patient_id AND p.clinic_id = b.clinic_id
  WHERE b.clinic_id = v_clinic
    AND NOT EXISTS (SELECT 1 FROM public.nfse_documents n WHERE n.budget_id = b.id)
  ORDER BY b.id
  LIMIT 1;

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK BLOQUEIOS LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET city_ibge_code = COALESCE(city_ibge_code, '3106200') WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = DATE '2020-01-01'
   WHERE id = v_issuer;
  SELECT document_type, document, city_ibge_code INTO v_doc_type, v_doc, v_city
  FROM public.nfse_issuers WHERE id = v_issuer;

  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS livre', v_patient)
  RETURNING id INTO v_ft_free;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS idempotente', v_patient)
  RETURNING id INTO v_ft_idem;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  -- R12 (Task 7b): vínculo amplo (orçamento+dente / descrição) só cobre pagamento antes do corte
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2019-06-01', 10, 'CHECKBLOCKS externa dente', v_patient,
          v_budget, 990101)
  RETURNING id INTO v_ft_ext_tooth;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS externa ft', v_patient)
  RETURNING id INTO v_ft_ext_ft;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  -- R12 (Task 7b): vínculo amplo (orçamento+dente / descrição) só cobre pagamento antes do corte
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2019-06-01', 10, 'Canal - CHECKBLOCKS item 990201', v_patient,
          v_budget, NULL)
  RETURNING id INTO v_ft_ext_desc;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS nota manual no teste', v_patient)
  RETURNING id INTO v_ft_manual;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2019-06-01', 10, 'CHECKBLOCKS antes do corte', v_patient)
  RETURNING id INTO v_ft_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS sem corte', v_patient)
  RETURNING id INTO v_ft_nocut;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description)
  VALUES (v_clinic, 'expense', 'Material', current_date, 10, 'CHECKBLOCKS despesa')
  RETURNING id INTO v_ft_expense;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Crédito do Paciente', current_date, 10, 'CHECKBLOCKS crédito', v_patient)
  RETURNING id INTO v_ft_credit;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Crédito do Paciente', DATE '2019-06-01', 10, 'CHECKBLOCKS crédito antigo', v_patient)
  RETURNING id INTO v_ft_credit_before;
  IF v_budget2 IS NOT NULL THEN
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                               related_entity_id, tooth_index)
    VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS parcela 1', v_patient2,
            v_budget2, 990301)
    RETURNING id INTO v_ft_sib_a;
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                               related_entity_id, tooth_index)
    VALUES (v_clinic, 'income', 'Tratamento', current_date, 10, 'CHECKBLOCKS parcela 2', v_patient2,
            v_budget2, 990301)
    RETURNING id INTO v_ft_sib_b;
  END IF;

  -- marcações externas (produção, issued) por orçamento+dente, por pagamento e por descrição
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_budget, 990101, 'CHECKBLK-EXT-DENTE', current_date, 10, 'issued', true);
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_ft_ext_ft, 'CHECKBLK-EXT-FT', current_date, 10, 'issued', true);
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, invoice_number, issue_date,
                                     service_value, status, issued_externally, service_description)
  VALUES (v_clinic, v_patient, v_budget, 'CHECKBLK-EXT-DESC', current_date, 10, 'issued', true,
          'Canal - CHECKBLOCKS item 990201');
  -- nota manual (sem issuer) ativa no MESMO ambiente do teste
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, invoice_number,
                                     issue_date, service_value, status, environment)
  VALUES (v_clinic, v_patient, v_ft_manual, 'CHECKBLK-MANUAL', current_date, 10, 'issued', 'test');

  -- idempotente: já tem nota do app ativa no teste
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_ft_idem, v_city, v_doc_type, v_doc, '1', current_date);
  v_expected_doc := v_r.document_id;
  -- parcela irmã: nota do app (sem budget_id/tooth_index, R4) na parcela 1
  IF v_ft_sib_a IS NOT NULL THEN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_ft_sib_a, v_city, v_doc_type, v_doc, '1', current_date);
  END IF;
  IF v_ft_nodate IS NULL AND NOT (SELECT attnotnull FROM pg_attribute
       WHERE attrelid = 'public.financial_transactions'::regclass AND attname = 'date') THEN
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
    VALUES (v_clinic, 'income', 'Tratamento', NULL, 10, 'CHECKBLOCKS sem data', v_patient)
    RETURNING id INTO v_ft_nodate;
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
    VALUES (v_clinic, 'income', 'Crédito do Paciente', NULL, 10, 'CHECKBLOCKS crédito sem data', v_patient)
    RETURNING id INTO v_ft_credit_nodate;
  ELSE
    RAISE NOTICE 'AVISO: financial_transactions.date é NOT NULL; caso "pagamento sem data" PULADO';
  END IF;

  -- ----------------------------------------------------------
  -- Prévia × reserva, caso a caso
  -- fase 1: emissor com corte em 2020-01-01; fase 2: corte NULL
  -- env: os bloqueios do corte só valem em PRODUÇÃO desde a revisão final
  -- (I3, decisão de 02/12/2026; em teste o corte não vale). Esses casos rodam
  -- com prévia de produção e reserva em produção simulada num subbloco
  -- desfeito; vale logo depois desta migration ou depois de todas.
  -- ----------------------------------------------------------
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_before;

  FOR v_case IN
    SELECT * FROM (VALUES
      (1, 'livre',              v_ft_free,          '',                     'test'),
      (1, 'idempotente',        v_ft_idem,          'active_note',          'test'),
      (1, 'externa dente',      v_ft_ext_tooth,     'external_note',        'test'),
      (1, 'externa pagamento',  v_ft_ext_ft,        'external_note',        'test'),
      (1, 'externa descricao',  v_ft_ext_desc,      'external_note',        'test'),
      (1, 'manual mesmo amb.',  v_ft_manual,        'external_note',        'test'),
      (1, 'antes do corte',     v_ft_before,        'before_cutoff',        'production'),
      (1, 'despesa',            v_ft_expense,       'not_income',           'test'),
      -- crédito: desde a Task 7c (20261202_nfse_fase2_credit_deposit.sql) o depósito
      -- segue as regras de qualquer receita (antes: 'patient_credit')
      (1, 'credito',            v_ft_credit,        '',                     'test'),
      (1, 'credito antigo',     v_ft_credit_before, 'before_cutoff',        'production'),
      (1, 'sem data',           v_ft_nodate,        'payment_date_missing', 'test'),
      (1, 'credito sem data',   v_ft_credit_nodate, 'payment_date_missing', 'test'),
      (1, 'parcela irma',       v_ft_sib_b,         '',                     'test'),
      (2, 'sem corte',          v_ft_nocut,         'cutoff_not_set',       'production'),
      (2, 'despesa sem corte',  v_ft_expense,       'not_income',           'test'),
      (2, 'idem. sem corte',    v_ft_idem,          'active_note',          'test')
    ) AS c(phase, name, ft, expected, env)
    ORDER BY phase
  LOOP
    CONTINUE WHEN v_case.ft IS NULL;  -- caso pulado (sem data / sem orçamento livre)
    IF v_case.phase = 2 THEN
      UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
    END IF;
    v_cases := v_cases + 1;

    v_blocks := public.nfse_payment_blocks(v_case.ft, v_case.env);
    v_first := COALESCE(v_blocks[1], '');
    IF v_first <> v_case.expected THEN
      RAISE EXCEPTION 'FALHA prévia "%": esperado 1º bloqueio "%", veio %', v_case.name, v_case.expected, v_blocks;
    END IF;

    v_outcome := NULL;
    BEGIN
      IF v_case.env = 'production' THEN
        -- produção simulada (desfeita pelo RAISE no fim do subbloco)
        UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
        ALTER TABLE public.nfse_issuers DISABLE TRIGGER nfse_issuers_status_guard;
        UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
        ALTER TABLE public.nfse_issuers ENABLE TRIGGER nfse_issuers_status_guard;
      END IF;
      BEGIN
        SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, v_case.env, v_case.ft, v_city, v_doc_type, v_doc, '1',
                                                       current_date);
        v_outcome := CASE WHEN v_r.created THEN '' ELSE 'active_note' END;
        IF v_r.created AND v_case.env = 'test' THEN v_created := v_created + 1; END IF;
      EXCEPTION WHEN OTHERS THEN
        v_outcome := CASE
          WHEN SQLERRM LIKE 'NFSE_PATIENT_CREDIT%' THEN 'patient_credit'
          WHEN SQLERRM LIKE 'NFSE_PAYMENT_DATE_MISSING%' THEN 'payment_date_missing'
          WHEN SQLERRM LIKE 'NFSE_EXTERNAL_NOTE%' THEN 'external_note'
          WHEN SQLERRM LIKE 'NFSE_BEFORE_CUTOFF%' THEN 'before_cutoff'
          WHEN SQLERRM LIKE 'NFSE_CUTOFF_NOT_SET%' THEN 'cutoff_not_set'
          WHEN SQLERRM LIKE '%não é receita%' THEN 'not_income'
          ELSE 'erro: ' || SQLERRM
        END;
      END;
      IF v_case.env = 'production' THEN
        RAISE EXCEPTION 'CHECK_SIMULACAO_DESFEITA';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'CHECK_SIMULACAO_DESFEITA' THEN RAISE; END IF;
    END;
    IF v_outcome IS DISTINCT FROM v_first THEN
      RAISE EXCEPTION 'FALHA "%": prévia diz "%" (%), reserva fez "%"', v_case.name, v_first, v_blocks, v_outcome;
    END IF;
    IF v_outcome = 'active_note' AND v_r.document_id IS DISTINCT FROM v_expected_doc THEN
      RAISE EXCEPTION 'FALHA "%": reserva devolveu outra nota', v_case.name;
    END IF;
  END LOOP;
  IF v_cases < 13 THEN
    RAISE NOTICE 'AVISO: % casos rodados (algum pulado)', v_cases;
  END IF;

  SELECT last_number INTO v_seq_after FROM public.nfse_dps_sequences
  WHERE document_type = v_doc_type AND document = v_doc AND environment = 'test' AND series = '00001';
  IF v_seq_after <> v_seq_before + v_created THEN
    RAISE EXCEPTION 'FALHA: sequência foi de % para % com % reservas novas (recusa consumiu número?)',
      v_seq_before, v_seq_after, v_created;
  END IF;

  -- lista completa (prévia): crédito antigo só tem o motivo do corte (a Task 7c
  -- tirou 'patient_credit', que vinha antes dele)
  UPDATE public.nfse_issuers SET app_emission_start_date = DATE '2020-01-01' WHERE id = v_issuer;
  v_blocks := public.nfse_payment_blocks(v_ft_credit_before, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['before_cutoff'] THEN
    RAISE EXCEPTION 'FALHA: crédito antigo deveria dar {before_cutoff} (Task 7c), veio %', v_blocks;
  END IF;
  -- nota ativa é por ambiente: em produção o pagamento idempotente está livre
  v_blocks := public.nfse_payment_blocks(v_ft_idem, 'production');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA: nota de teste ativa bloqueou a prévia de produção: %', v_blocks;
  END IF;
  -- prévia nunca grava nada
  SELECT last_number INTO v_seq_before FROM public.nfse_dps_sequences
  WHERE document_type = v_doc_type AND document = v_doc AND environment = 'test' AND series = '00001';
  PERFORM public.nfse_payment_blocks(v_ft_free, 'test');
  PERFORM public.nfse_payment_blocks(v_ft_nocut, 'test');
  SELECT last_number INTO v_seq_after FROM public.nfse_dps_sequences
  WHERE document_type = v_doc_type AND document = v_doc AND environment = 'test' AND series = '00001';
  IF v_seq_after <> v_seq_before
     OR EXISTS (SELECT 1 FROM public.nfse_documents WHERE financial_transaction_id = v_ft_nocut) THEN
    RAISE EXCEPTION 'FALHA: a prévia gravou algo';
  END IF;
  -- pagamento inexistente / ambiente inválido: erro, nunca lista vazia
  BEGIN
    v_blocks := public.nfse_payment_blocks(gen_random_uuid(), 'test');
    RAISE EXCEPTION 'FALHA: pagamento inexistente devolveu %', v_blocks;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'FALHA%' THEN RAISE; END IF;
  END;
  BEGIN
    v_blocks := public.nfse_payment_blocks(v_ft_free, 'prod');
    RAISE EXCEPTION 'FALHA: ambiente inválido devolveu %', v_blocks;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'FALHA%' THEN RAISE; END IF;
  END;
  -- produção continua travada antes de qualquer bloqueio
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_ft_nocut, v_city, v_doc_type, v_doc, '1', current_date);
    RAISE EXCEPTION 'FALHA: reserva em produção passou';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'NFSE_PRODUCTION_LOCKED%' THEN
      RAISE EXCEPTION 'FALHA: produção — esperado NFSE_PRODUCTION_LOCKED, veio %', SQLERRM;
    END IF;
  END;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e bloqueios check OK' AS resultado;
