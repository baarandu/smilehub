-- ============================================================
-- Verificação de 20261202_nfse_fase2_delete_group.sql (rodar no SQL Editor de
-- prod DEPOIS de aplicar a migration).
--
-- Regras (Task 10, decisões do usuário de 02/12/2026):
--   * excluir receita apaga o grupo de parcelas e reverte orçamento/orto numa
--     transação só; NFSE_ACTIVE_NOTE em qualquer parcela → nada apagado nem
--     revertido (delete_income_group);
--   * "excluir definitivamente" o orçamento idem (hard_delete_budget);
--   * R10: excluir pagamento com marcação externa POR PAGAMENTO deixa a
--     marcação sem orçamento/dente (registro inerte) e ela não casa com
--     nenhum outro pagamento.
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado. Termina com a
-- linha 'NFS-e exclusão tudo-ou-nada OK' ou para no primeiro RAISE EXCEPTION
-- ("FALHA …"). Rodado ANTES da migration, falha no item 0.
--
-- Fixtures: clínica real com membro e orçamento (paciente da mesma clínica);
-- emissor da clínica reaproveitado (ou criado, desfeito pelo ROLLBACK);
-- orçamentos, receitas (2021, com clinic_id explícito), notas e marcações
-- fictícias; dentes fictícios 9904xx.
-- O SQL Editor roda como postgres (ignora RLS): as funções são chamadas
-- direto e os privilégios são checados pelo catálogo.
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_user uuid;
  v_patient uuid;
  v_dentist uuid;
  v_issuer uuid;
  v_b uuid; v_b2 uuid;
  v_o uuid;
  v_i1 uuid; v_i2 uuid; v_i3 uuid; v_other uuid; v_other_n uuid;
  v_r0 uuid; v_r1 uuid; v_group uuid;
  v_mark uuid; v_mark2 uuid;
  v_notes text;
  v_notes_after text;
  v_status text;
  v_err text;
  v_state text;
  v_rows int;
  v_cnt int;
  v_doc record;
  v_snap_before jsonb;
  v_snap_after jsonb;
  v_chk_before jsonb;
  v_chk_after jsonb;
  v_member uuid;
  v_admin uuid;
  v_fp_before text;
  v_fp_after text;
  v_teeth constant text :=
    '{"teeth":[{"tooth":"990411","treatments":["Aparelho Ortodôntico"],"status":"paid","values":{"a":"30000"}},'
    '{"tooth":"990412","treatments":["Canal"],"status":"approved"}],"obs":"CHECK10"}';
BEGIN
  -- ----------------------------------------------------------
  -- 0) Objetos e catálogo
  -- ----------------------------------------------------------
  IF to_regprocedure('public.delete_income_group(uuid,text)') IS NULL
     OR to_regprocedure('public.hard_delete_budget(uuid)') IS NULL
     OR to_regprocedure('public.nfse_unlink_external_mark_on_payment_delete()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.financial_transactions'::regclass
                    AND tgname = 'trg_nfse_unlink_external_mark' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'FALHA 0: migration 20261202_nfse_fase2_delete_group.sql não aplicada';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.financial_transactions'::regclass
                 AND tgname = 'trg_nfse_block_payment_delete' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'FALHA 0: trigger trg_nfse_block_payment_delete não existe';
  END IF;
  -- triggers BEFORE da mesma tabela rodam em ordem alfabética: o bloqueio antes
  IF NOT ('trg_nfse_block_payment_delete' < 'trg_nfse_unlink_external_mark' COLLATE "C") THEN
    RAISE EXCEPTION 'FALHA 0: trigger da marcação roda antes do bloqueio NFSE_ACTIVE_NOTE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc
             WHERE oid IN ('public.delete_income_group(uuid,text)'::regprocedure,
                           'public.hard_delete_budget(uuid)'::regprocedure)
               AND (prosecdef OR proconfig IS NULL OR NOT ('search_path=""' = ANY (proconfig)))) THEN
    RAISE EXCEPTION 'FALHA 0: funções de exclusão devem ser SECURITY INVOKER com search_path vazio';
  END IF;
  IF has_function_privilege('anon', 'public.delete_income_group(uuid,text)', 'execute')
     OR has_function_privilege('anon', 'public.hard_delete_budget(uuid)', 'execute')
     OR has_function_privilege('public'::name, 'public.delete_income_group(uuid,text)', 'execute')
     OR has_function_privilege('public'::name, 'public.hard_delete_budget(uuid)', 'execute') THEN
    RAISE EXCEPTION 'FALHA 0: anon/PUBLIC pode executar as funções de exclusão';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.delete_income_group(uuid,text)', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.hard_delete_budget(uuid)', 'execute') THEN
    RAISE EXCEPTION 'FALHA 0: authenticated não pode executar as funções de exclusão';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.nfse_unlink_external_mark_on_payment_delete()'::regprocedure)
     OR has_function_privilege('authenticated', 'public.nfse_unlink_external_mark_on_payment_delete()', 'execute') THEN
    RAISE EXCEPTION 'FALHA 0: função do trigger R10 deve ser SECURITY DEFINER e sem EXECUTE para authenticated';
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures
  -- ----------------------------------------------------------
  SELECT b.clinic_id, b.patient_id, cu.user_id
    INTO v_clinic, v_patient, v_user
  FROM public.budgets b
  JOIN public.patients p ON p.id = b.patient_id AND p.clinic_id = b.clinic_id
  JOIN LATERAL (
    SELECT c.user_id FROM public.clinic_users c
    JOIN public.profiles pr ON pr.id = c.user_id
    WHERE c.clinic_id = b.clinic_id ORDER BY c.user_id LIMIT 1
  ) cu ON true
  -- prefere clínica com membro admin/manager E membro sem esses papéis (item 7, RLS)
  ORDER BY (EXISTS (SELECT 1 FROM public.clinic_users c2 WHERE c2.clinic_id = b.clinic_id
                    AND NOT (c2.roles && ARRAY['admin','manager']))
            AND EXISTS (SELECT 1 FROM public.clinic_users c3 WHERE c3.clinic_id = b.clinic_id
                    AND c3.roles && ARRAY['admin','manager'])) DESC,
           (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = b.clinic_id)) DESC, b.id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro e orçamento para as fixtures';
  END IF;
  v_dentist := v_user;
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK 10 LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;

  -- ----------------------------------------------------------
  -- 1) grupo de 3 parcelas com nota do app (produção, issued) na 2ª →
  --    NFSE_ACTIVE_NOTE; as 3 continuam, orçamento e orto intactos
  -- ----------------------------------------------------------
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved') RETURNING id INTO v_b;
  INSERT INTO public.orthodontic_cases (clinic_id, patient_id, dentist_id, status, budget_id)
  VALUES (v_clinic, v_patient, v_dentist, 'active', v_b) RETURNING id INTO v_o;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 100,
          'Aparelho Ortodôntico (Crédito) - Dente 990411 (1/3)', v_patient, v_b, 0, 'credit')
  RETURNING id INTO v_i1;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-04-10', 100,
          'Aparelho Ortodôntico (Crédito) - Dente 990411 (2/3)', v_patient, v_b, 0, 'credit')
  RETURNING id INTO v_i2;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-05-10', 100,
          'Aparelho Ortodôntico (Crédito) - Dente 990411 (3/3)', v_patient, v_b, 0, 'credit')
  RETURNING id INTO v_i3;
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_i2, 'CHECK10-APP-1', DATE '2021-04-10', 100, 'issued', 'production', v_issuer,
          'CHECK10' || md5(random()::text));
  SELECT notes, status INTO v_notes, v_status FROM public.budgets WHERE id = v_b;

  FOREACH v_i1 IN ARRAY ARRAY[v_i1, v_i3] LOOP
    v_err := NULL;
    BEGIN
      PERFORM public.delete_income_group(v_i1, 'delete');
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; v_state := SQLSTATE;
    END;
    IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%' OR v_state <> 'P0001' THEN
      RAISE EXCEPTION 'FALHA 1: grupo com nota do app na 2ª parcela — esperado NFSE_ACTIVE_NOTE, veio %',
        COALESCE(v_err, 'sucesso');
    END IF;
  END LOOP;
  SELECT count(*) INTO v_cnt FROM public.financial_transactions WHERE related_entity_id = v_b;
  IF v_cnt <> 3 THEN
    RAISE EXCEPTION 'FALHA 1: exclusão barrada mas restaram % de 3 parcelas', v_cnt;
  END IF;
  IF (SELECT notes FROM public.budgets WHERE id = v_b) IS DISTINCT FROM v_notes
     OR (SELECT status FROM public.budgets WHERE id = v_b) IS DISTINCT FROM v_status THEN
    RAISE EXCEPTION 'FALHA 1: exclusão barrada mas o item do orçamento foi revertido';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.orthodontic_cases WHERE id = v_o AND status = 'active') THEN
    RAISE EXCEPTION 'FALHA 1: exclusão barrada mas o caso ortodôntico foi excluído/alterado';
  END IF;

  -- ----------------------------------------------------------
  -- 2) grupo sem nota → apaga as 3 (só elas) e reverte dente + orto
  -- ----------------------------------------------------------
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved') RETURNING id INTO v_b;
  INSERT INTO public.orthodontic_cases (clinic_id, patient_id, dentist_id, status, budget_id)
  VALUES (v_clinic, v_patient, v_dentist, 'active', v_b) RETURNING id INTO v_o;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  SELECT v_clinic, 'income', 'Tratamento', DATE '2021-03-10' + g * 30, 100,
         'Aparelho Ortodôntico (Crédito) - Dente 990411 (' || g || '/3)', v_patient, v_b, 0, 'credit'
  FROM generate_series(1, 3) g;
  SELECT id INTO v_i2 FROM public.financial_transactions WHERE related_entity_id = v_b AND description LIKE '%(2/3)';
  -- fora do grupo: outro dente, outro total de parcelas
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 50, 'Canal (PIX) - Dente 990412', v_patient, v_b, 1, 'pix')
  RETURNING id INTO v_other;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 50,
          'Aparelho Ortodôntico (Crédito) - Dente 990411 (1/2)', v_patient, v_b, 0, 'credit')
  RETURNING id INTO v_other_n;

  v_rows := public.delete_income_group(v_i2, 'pause');
  IF v_rows <> 3 THEN
    RAISE EXCEPTION 'FALHA 2: grupo sem nota — esperado apagar 3, apagou %', v_rows;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.financial_transactions
  WHERE related_entity_id = v_b AND description LIKE '%(_/3)';
  IF v_cnt <> 0 OR NOT EXISTS (SELECT 1 FROM public.financial_transactions WHERE id = v_other)
     OR NOT EXISTS (SELECT 1 FROM public.financial_transactions WHERE id = v_other_n) THEN
    RAISE EXCEPTION 'FALHA 2: restaram % parcelas do grupo ou foi apagada receita fora do grupo', v_cnt;
  END IF;
  SELECT notes, status INTO v_notes_after, v_status FROM public.budgets WHERE id = v_b;
  IF v_notes_after::jsonb #>> '{teeth,0,status}' <> 'pending'
     OR v_notes_after::jsonb #>> '{teeth,1,status}' <> 'approved'
     OR v_notes_after::jsonb ->> 'obs' <> 'CHECK10'
     OR v_status <> 'approved' THEN
    RAISE EXCEPTION 'FALHA 2: reversão do orçamento errada (notes %, status %)', v_notes_after, v_status;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.orthodontic_cases WHERE id = v_o AND status = 'paused') THEN
    RAISE EXCEPTION 'FALHA 2: caso ortodôntico não foi pausado';
  END IF;

  -- 2b) nota de teste issued não bloqueia; ação 'delete' exclui o caso orto
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved') RETURNING id INTO v_b;
  INSERT INTO public.orthodontic_cases (clinic_id, patient_id, dentist_id, status, budget_id)
  VALUES (v_clinic, v_patient, v_dentist, 'active', v_b) RETURNING id INTO v_o;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 100,
          'Aparelho Ortodôntico (PIX) - Dente 990411', v_patient, v_b, 0, 'pix')
  RETURNING id INTO v_i1;
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_i1, 'CHECK10-APP-TEST', DATE '2021-03-10', 100, 'issued', 'test', v_issuer,
          'CHECK10' || md5(random()::text));
  v_rows := public.delete_income_group(v_i1, 'delete');
  IF v_rows <> 1 OR EXISTS (SELECT 1 FROM public.orthodontic_cases WHERE id = v_o) THEN
    RAISE EXCEPTION 'FALHA 2b: nota de teste issued bloqueou (apagou %) ou caso orto não foi excluído', v_rows;
  END IF;

  -- ----------------------------------------------------------
  -- 3) pagamento dividido (recebível): barrado → recebível intacto;
  --    livre → recebível volta a pendente e o dente é ressincronizado
  -- ----------------------------------------------------------
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10',
          '{"teeth":[{"tooth":"990461","treatments":["Canal"],"status":"paid","values":{"a":"20000"}}]}', 'completed')
  RETURNING id INTO v_b;
  v_group := gen_random_uuid();
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 100, 'Canal (PIX) - Dente 990461', v_patient, v_b, 0, 'pix')
  RETURNING id INTO v_i1;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-04-10', 100, 'Canal (PIX) - Dente 990461', v_patient, v_b, 0, 'pix')
  RETURNING id INTO v_i2;
  INSERT INTO public.payment_receivables (clinic_id, patient_id, budget_id, split_group_id, split_index, amount,
                                          payment_method, due_date, status, confirmed_at, financial_transaction_id,
                                          tooth_index, tooth_description)
  VALUES (v_clinic, v_patient, v_b, v_group, 0, 100, 'pix', DATE '2021-03-10', 'confirmed', now(), v_i1, 0, 'CHECK10')
  RETURNING id INTO v_r0;
  INSERT INTO public.payment_receivables (clinic_id, patient_id, budget_id, split_group_id, split_index, amount,
                                          payment_method, due_date, status, confirmed_at, financial_transaction_id,
                                          tooth_index, tooth_description)
  VALUES (v_clinic, v_patient, v_b, v_group, 1, 100, 'pix', DATE '2021-04-10', 'confirmed', now(), v_i2, 0, 'CHECK10')
  RETURNING id INTO v_r1;
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_i1, 'CHECK10-APP-SPLIT', DATE '2021-03-10', 100, 'pending_check', 'test', v_issuer,
          'CHECK10' || md5(random()::text));
  SELECT notes INTO v_notes FROM public.budgets WHERE id = v_b;

  v_err := NULL;
  BEGIN
    PERFORM public.delete_income_group(v_i1, 'delete');
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%' THEN
    RAISE EXCEPTION 'FALHA 3: parcela dividida com nota de teste pending_check — esperado NFSE_ACTIVE_NOTE, veio %',
      COALESCE(v_err, 'sucesso');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payment_receivables
                 WHERE id = v_r0 AND status = 'confirmed' AND financial_transaction_id = v_i1)
     OR (SELECT notes FROM public.budgets WHERE id = v_b) IS DISTINCT FROM v_notes THEN
    RAISE EXCEPTION 'FALHA 3: exclusão barrada mas o recebível/dente foi revertido';
  END IF;

  v_rows := public.delete_income_group(v_i2, 'delete');
  IF v_rows <> 1 OR NOT EXISTS (SELECT 1 FROM public.financial_transactions WHERE id = v_i1) THEN
    RAISE EXCEPTION 'FALHA 3: parcela dividida — esperado apagar só ela (apagou %)', v_rows;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payment_receivables
                 WHERE id = v_r1 AND status = 'pending' AND financial_transaction_id IS NULL
                   AND confirmed_at IS NULL) THEN
    RAISE EXCEPTION 'FALHA 3: recebível da parcela apagada não voltou a pendente';
  END IF;
  SELECT notes, status INTO v_notes_after, v_status FROM public.budgets WHERE id = v_b;
  IF v_notes_after::jsonb #>> '{teeth,0,status}' <> 'partially_paid'
     OR jsonb_array_length(v_notes_after::jsonb #> '{teeth,0,splitPayments}') <> 2
     OR v_notes_after::jsonb #>> '{teeth,0,splitPayments,0,paidDate}' <> '2021-03-10'
     OR v_notes_after::jsonb #>> '{teeth,0,splitPayments,1,status}' <> 'pending'
     OR (v_notes_after::jsonb #> '{teeth,0,splitPayments,1}') ? 'paidDate'
     OR v_status <> 'approved' THEN
    RAISE EXCEPTION 'FALHA 3: ressincronização do dente errada (notes %, status %)', v_notes_after, v_status;
  END IF;

  -- ----------------------------------------------------------
  -- 4) hard_delete_budget: receita protegida → nada apagado;
  --    livre → receitas, itens e orçamento apagados; marcações externas
  --    PRESERVADAS sem orçamento/dente e nenhum outro pagamento muda (I1)
  -- ----------------------------------------------------------
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status, deleted_at)
  VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved', now()) RETURNING id INTO v_b;
  INSERT INTO public.budget_items (budget_id, tooth) VALUES (v_b, '990411');
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 100, 'Canal - Dente 990412', v_patient, v_b, 1)
  RETURNING id INTO v_i1;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-11', 100, 'Canal - Dente 990413', v_patient, v_b, 2)
  RETURNING id INTO v_i2;
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number, issue_date,
                                     service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_b, 1, 'CHECK10-EXT-HB', DATE '2021-03-10', 100, 'issued', true)
  RETURNING id INTO v_mark;
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_i2, 'CHECK10-APP-HB', DATE '2021-03-11', 100, 'queued', 'test', v_issuer,
          'CHECK10' || md5(random()::text));

  v_err := NULL;
  BEGIN
    PERFORM public.hard_delete_budget(v_b);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%' THEN
    RAISE EXCEPTION 'FALHA 4: orçamento com receita protegida — esperado NFSE_ACTIVE_NOTE, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.budgets WHERE id = v_b)
     OR NOT EXISTS (SELECT 1 FROM public.budget_items WHERE budget_id = v_b)
     OR (SELECT count(*) FROM public.financial_transactions WHERE related_entity_id = v_b) <> 2
     OR NOT EXISTS (SELECT 1 FROM public.nfse_documents WHERE id = v_mark AND budget_id = v_b AND tooth_index = 1) THEN
    RAISE EXCEPTION 'FALHA 4: exclusão do orçamento barrada mas algo foi apagado/alterado';
  END IF;

  -- orçamento fora da lixeira: recusado
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved') RETURNING id INTO v_b2;
  v_err := NULL;
  BEGIN
    PERFORM public.hard_delete_budget(v_b2);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'BUDGET_NOT_IN_TRASH%' OR NOT EXISTS (SELECT 1 FROM public.budgets WHERE id = v_b2) THEN
    RAISE EXCEPTION 'FALHA 4: orçamento fora da lixeira — esperado BUDGET_NOT_IN_TRASH, veio %', COALESCE(v_err, 'sucesso');
  END IF;

  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status, deleted_at)
  VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved', now()) RETURNING id INTO v_b;
  INSERT INTO public.budget_items (budget_id, tooth) VALUES (v_b, '990411');
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-10', 100, 'Canal - Dente 990412', v_patient, v_b, 1)
  RETURNING id INTO v_i1;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-11', 100, 'Canal - Dente 990413', v_patient, v_b, 2)
  RETURNING id INTO v_i2;
  -- marcação antiga (orçamento + dente, com descrição "X - Dente N") e marcação por pagamento
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number, issue_date,
                                     service_value, service_description, status, issued_externally)
  VALUES (v_clinic, v_patient, v_b, 1, 'CHECK10-EXT-HB2', DATE '2021-03-10', 100, 'Canal - Dente 990412', 'issued', true)
  RETURNING id INTO v_mark;
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, service_description,
                                     status, issued_externally)
  VALUES (v_clinic, v_patient, v_i2, v_b, 2, 'CHECK10-EXT-HB3', DATE '2021-03-11', 100, 'Canal - Dente 990413',
          'issued', true)
  RETURNING id INTO v_mark2;
  -- outro orçamento do paciente com receitas "Dente 990412/990413" (o fallback por descrição casaria)
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', '{"teeth":[]}', 'approved') RETURNING id INTO v_b2;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-03-12', 30, 'Canal - Dente 990412', v_patient, v_b2, NULL),
         (v_clinic, 'income', 'Tratamento', DATE '2021-03-13', 30, 'Canal - Dente 990413', v_patient, v_b2, 2),
         (v_clinic, 'income', 'Tratamento', DATE '2021-03-14', 30, 'Canal - Dente 990412', v_patient, NULL, 1);

  SELECT jsonb_object_agg(ft.id::text, jsonb_build_object(
           'sem_nfse', EXISTS (SELECT 1 FROM public.get_payments_without_nfse(
                                 v_clinic, extract(year FROM ft.date)::int, extract(month FROM ft.date)::int) w
                               WHERE w.transaction_id = ft.id),
           'bloqueios_producao', public.nfse_payment_blocks(ft.id, 'production'),
           'bloqueios_teste', public.nfse_payment_blocks(ft.id, 'test')))
    INTO v_snap_before
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.id NOT IN (v_i1, v_i2) AND ft.date IS NOT NULL;
  SELECT jsonb_object_agg(m.ym, public.get_accountant_checklist(v_clinic, m.y, m.mo) -> 'items' -> 'nfse' -> 'payments_without_nfse')
    INTO v_chk_before
  FROM (SELECT DISTINCT to_char(ft.date, 'YYYY-MM') AS ym, extract(year FROM ft.date)::int AS y,
               extract(month FROM ft.date)::int AS mo
        FROM public.financial_transactions ft
        WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.date IS NOT NULL) m;

  v_rows := public.hard_delete_budget(v_b);
  IF v_rows <> 2
     OR EXISTS (SELECT 1 FROM public.budgets WHERE id = v_b)
     OR EXISTS (SELECT 1 FROM public.budget_items WHERE budget_id = v_b)
     OR EXISTS (SELECT 1 FROM public.financial_transactions WHERE id IN (v_i1, v_i2)) THEN
    RAISE EXCEPTION 'FALHA 4: exclusão livre do orçamento incompleta (receitas apagadas: %)', v_rows;
  END IF;
  IF (SELECT count(*) FROM public.nfse_documents
      WHERE id IN (v_mark, v_mark2) AND financial_transaction_id IS NULL AND budget_id IS NULL
        AND tooth_index IS NULL AND status = 'issued' AND issued_externally) <> 2 THEN
    RAISE EXCEPTION 'FALHA 4: marcações externas do orçamento não foram preservadas sem orçamento/dente (I1)';
  END IF;

  SELECT jsonb_object_agg(ft.id::text, jsonb_build_object(
           'sem_nfse', EXISTS (SELECT 1 FROM public.get_payments_without_nfse(
                                 v_clinic, extract(year FROM ft.date)::int, extract(month FROM ft.date)::int) w
                               WHERE w.transaction_id = ft.id),
           'bloqueios_producao', public.nfse_payment_blocks(ft.id, 'production'),
           'bloqueios_teste', public.nfse_payment_blocks(ft.id, 'test')))
    INTO v_snap_after
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.id NOT IN (v_i1, v_i2) AND ft.date IS NOT NULL;
  SELECT jsonb_object_agg(m.ym, public.get_accountant_checklist(v_clinic, m.y, m.mo) -> 'items' -> 'nfse' -> 'payments_without_nfse')
    INTO v_chk_after
  FROM (SELECT DISTINCT to_char(ft.date, 'YYYY-MM') AS ym, extract(year FROM ft.date)::int AS y,
               extract(month FROM ft.date)::int AS mo
        FROM public.financial_transactions ft
        WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.date IS NOT NULL) m;
  IF v_snap_after IS DISTINCT FROM v_snap_before THEN
    RAISE EXCEPTION 'FALHA 4: marcações preservadas mudaram a situação de outro pagamento: %',
      (SELECT string_agg(b.key || ' ' || b.value::text || ' → ' || COALESCE(v_snap_after -> b.key, 'null'::jsonb)::text, '; ')
       FROM jsonb_each(v_snap_before) b
       WHERE (v_snap_after -> b.key) IS DISTINCT FROM b.value);
  END IF;
  -- as receitas apagadas estavam cobertas pelas próprias marcações (fora da
  -- lista): a contagem do checklist não muda em mês nenhum
  IF v_chk_after IS DISTINCT FROM v_chk_before THEN
    RAISE EXCEPTION 'FALHA 4: checklist mudou (antes %, depois %)', v_chk_before, v_chk_after;
  END IF;

  v_err := NULL;
  BEGIN
    PERFORM public.hard_delete_budget(gen_random_uuid());
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'BUDGET_NOT_DELETED%' THEN
    RAISE EXCEPTION 'FALHA 4: orçamento inexistente — esperado BUDGET_NOT_DELETED, veio %', COALESCE(v_err, 'sucesso');
  END IF;

  -- ----------------------------------------------------------
  -- 5) R10 — "excluir parcela com marcação externa por pagamento → marcação fica sem orçamento/dente e as parcelas irmãs continuam pendentes"
  -- ----------------------------------------------------------
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', '{"teeth":[]}', 'approved') RETURNING id INTO v_b;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  SELECT v_clinic, 'income', 'Tratamento', DATE '2021-02-01' + g * 7, 100,
         'Canal (Crédito) - Dente 990471 (' || g || '/3)', v_patient, v_b, 0, 'credit'
  FROM generate_series(1, 3) g;
  SELECT id INTO v_i1 FROM public.financial_transactions WHERE related_entity_id = v_b AND description LIKE '%(1/3)';
  SELECT id INTO v_i2 FROM public.financial_transactions WHERE related_entity_id = v_b AND description LIKE '%(2/3)';
  SELECT id INTO v_i3 FROM public.financial_transactions WHERE related_entity_id = v_b AND description LIKE '%(3/3)';
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, service_description,
                                     status, issued_externally)
  VALUES (v_clinic, v_patient, v_i2, v_b, 0, 'CHECK10-EXT-R10', DATE '2021-02-15', 100, 'Canal - Dente 990471',
          'issued', true)
  RETURNING id INTO v_mark;
  SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 2) w
  WHERE w.transaction_id IN (v_i1, v_i3);
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'FALHA interna 5: parcelas irmãs deveriam começar pendentes (% de 2)', v_cnt;
  END IF;

  DELETE FROM public.financial_transactions WHERE id = v_i2;
  SELECT * INTO v_doc FROM public.nfse_documents WHERE id = v_mark;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FALHA 5: marcação externa foi apagada junto com o pagamento';
  END IF;
  IF v_doc.financial_transaction_id IS NOT NULL OR v_doc.budget_id IS NOT NULL OR v_doc.tooth_index IS NOT NULL
     OR v_doc.status <> 'issued' OR NOT v_doc.issued_externally THEN
    RAISE EXCEPTION 'FALHA 5: marcação não ficou inerte (ft %, orçamento %, dente %, status %)',
      v_doc.financial_transaction_id, v_doc.budget_id, v_doc.tooth_index, v_doc.status;
  END IF;
  SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 2) w
  WHERE w.transaction_id IN (v_i1, v_i3);
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'FALHA 5: parcelas irmãs saíram de "sem NFS-e" depois da exclusão (% de 2 pendentes)', v_cnt;
  END IF;

  -- 5b) exclusão barrada (NFSE_ACTIVE_NOTE) não mexe na marcação
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-02-20', 100, 'Canal - Dente 990472', v_patient, v_b, 1)
  RETURNING id INTO v_i1;
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_i1, v_b, 1, 'CHECK10-EXT-R10B', DATE '2021-02-20', 100, 'issued', true)
  RETURNING id INTO v_mark2;
  INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, invoice_number, issue_date,
                                     service_value, status, environment, issuer_id, dps_id)
  VALUES (v_clinic, v_i1, 'CHECK10-APP-R10B', DATE '2021-02-20', 100, 'processing', 'test', v_issuer,
          'CHECK10' || md5(random()::text));
  v_err := NULL;
  BEGIN
    DELETE FROM public.financial_transactions WHERE id = v_i1;
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_ACTIVE_NOTE%'
     OR NOT EXISTS (SELECT 1 FROM public.nfse_documents
                    WHERE id = v_mark2 AND financial_transaction_id = v_i1 AND budget_id = v_b AND tooth_index = 1) THEN
    RAISE EXCEPTION 'FALHA 5b: exclusão barrada alterou a marcação ou não foi barrada (%)', COALESCE(v_err, 'sucesso');
  END IF;

  -- ----------------------------------------------------------
  -- 6) "marcação órfã não casa com nada: nenhum outro pagamento muda de situação"
  --    (lista "sem NFS-e", checklist do mês e bloqueios)
  --    Paciente com dois orçamentos; descrições no padrão "X - Dente 36"
  --    (o fallback por descrição casaria 'Dente 36' em qualquer receita).
  -- ----------------------------------------------------------
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', '{"teeth":[]}', 'approved') RETURNING id INTO v_b;
  INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
  VALUES (v_clinic, v_patient, 'CHECK10', '{"teeth":[]}', 'approved') RETURNING id INTO v_b2;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index, payment_method)
  SELECT v_clinic, 'income', 'Tratamento', DATE '2021-07-05' + g * 7, 80,
         'Restauração (Crédito) - Dente 36 (' || g || '/3)', v_patient, v_b, 990481, 'credit'
  FROM generate_series(1, 3) g;
  SELECT id INTO v_i2 FROM public.financial_transactions WHERE related_entity_id = v_b AND description LIKE '%(2/3)';
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-07-20', 70, 'Canal - Dente 36', v_patient, v_b, NULL),
         (v_clinic, 'income', 'Tratamento', DATE '2021-07-21', 60, 'Restauração - Dente 36', v_patient, v_b2, 990481),
         (v_clinic, 'income', 'Tratamento', DATE '2021-07-22', 50, 'Canal - Dente 36', v_patient, v_b2, NULL),
         (v_clinic, 'income', 'Tratamento', DATE '2021-07-23', 40, 'Restauração - Dente 36', v_patient, NULL, NULL);
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, service_description,
                                     status, issued_externally)
  VALUES (v_clinic, v_patient, v_i2, v_b, 990481, 'CHECK10-EXT-ORF', DATE '2021-07-19', 80, 'Restauração - Dente 36',
          'issued', true)
  RETURNING id INTO v_mark;

  -- todas as outras receitas do paciente nesta clínica (inclui as reais)
  SELECT jsonb_object_agg(ft.id::text, jsonb_build_object(
           'sem_nfse', EXISTS (SELECT 1 FROM public.get_payments_without_nfse(
                                 v_clinic, extract(year FROM ft.date)::int, extract(month FROM ft.date)::int) w
                               WHERE w.transaction_id = ft.id),
           'bloqueios_producao', public.nfse_payment_blocks(ft.id, 'production'),
           'bloqueios_teste', public.nfse_payment_blocks(ft.id, 'test')))
    INTO v_snap_before
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.id <> v_i2 AND ft.date IS NOT NULL;
  SELECT jsonb_object_agg(m.ym, public.get_accountant_checklist(v_clinic, m.y, m.mo) -> 'items' -> 'nfse' -> 'payments_without_nfse')
    INTO v_chk_before
  FROM (SELECT DISTINCT to_char(ft.date, 'YYYY-MM') AS ym, extract(year FROM ft.date)::int AS y,
               extract(month FROM ft.date)::int AS mo
        FROM public.financial_transactions ft
        WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.date IS NOT NULL) m;
  -- não vazio: há receitas "Dente 36" pendentes que a marcação poderia esconder
  SELECT count(*) INTO v_cnt FROM jsonb_each(v_snap_before) e
  WHERE (e.value ->> 'sem_nfse')::boolean
    AND e.key::uuid IN (SELECT id FROM public.financial_transactions
                        WHERE patient_id = v_patient AND description LIKE '%Dente 36%' AND date >= DATE '2021-07-01'
                          AND date < DATE '2021-08-01');
  IF v_cnt < 6 THEN
    RAISE EXCEPTION 'FALHA interna 6: esperado ≥ 6 receitas "Dente 36" pendentes antes da exclusão, há %', v_cnt;
  END IF;

  DELETE FROM public.financial_transactions WHERE id = v_i2;

  SELECT * INTO v_doc FROM public.nfse_documents WHERE id = v_mark;
  IF NOT FOUND OR v_doc.financial_transaction_id IS NOT NULL OR v_doc.budget_id IS NOT NULL
     OR v_doc.tooth_index IS NOT NULL THEN
    RAISE EXCEPTION 'FALHA 6a: marcação órfã não ficou com pagamento, orçamento e dente nulos';
  END IF;

  SELECT jsonb_object_agg(ft.id::text, jsonb_build_object(
           'sem_nfse', EXISTS (SELECT 1 FROM public.get_payments_without_nfse(
                                 v_clinic, extract(year FROM ft.date)::int, extract(month FROM ft.date)::int) w
                               WHERE w.transaction_id = ft.id),
           'bloqueios_producao', public.nfse_payment_blocks(ft.id, 'production'),
           'bloqueios_teste', public.nfse_payment_blocks(ft.id, 'test')))
    INTO v_snap_after
  FROM public.financial_transactions ft
  WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.id <> v_i2 AND ft.date IS NOT NULL;
  SELECT jsonb_object_agg(m.ym, public.get_accountant_checklist(v_clinic, m.y, m.mo) -> 'items' -> 'nfse' -> 'payments_without_nfse')
    INTO v_chk_after
  FROM (SELECT DISTINCT to_char(ft.date, 'YYYY-MM') AS ym, extract(year FROM ft.date)::int AS y,
               extract(month FROM ft.date)::int AS mo
        FROM public.financial_transactions ft
        WHERE ft.clinic_id = v_clinic AND ft.patient_id = v_patient AND ft.date IS NOT NULL) m;

  IF v_snap_after IS DISTINCT FROM v_snap_before THEN
    RAISE EXCEPTION 'FALHA 6b: marcação órfã mudou a situação de outro pagamento: %',
      (SELECT string_agg(b.key || ' ' || b.value::text || ' → ' || COALESCE(v_snap_after -> b.key, 'null'::jsonb)::text, '; ')
       FROM jsonb_each(v_snap_before) b
       WHERE (v_snap_after -> b.key) IS DISTINCT FROM b.value);
  END IF;
  IF v_chk_after IS DISTINCT FROM v_chk_before THEN
    RAISE EXCEPTION 'FALHA 6b: checklist mudou (antes %, depois %)', v_chk_before, v_chk_after;
  END IF;

  -- ----------------------------------------------------------
  -- 7) RLS: membro sem DELETE em financial_transactions (ft_delete: só
  --    admin/manager) → NFSE_DELETE_INCOMPLETE e NADA muda; admin consegue.
  --    Roda como authenticated (SET LOCAL ROLE + request.jwt.claims). Só roda
  --    se a clínica das fixtures tiver os dois tipos de membro.
  -- ----------------------------------------------------------
  SELECT cu.user_id INTO v_member FROM public.clinic_users cu
  WHERE cu.clinic_id = v_clinic AND NOT public.user_has_any_role(cu.user_id, v_clinic, ARRAY['admin','manager'])
  ORDER BY cu.user_id LIMIT 1;
  SELECT cu.user_id INTO v_admin FROM public.clinic_users cu
  WHERE cu.clinic_id = v_clinic AND public.user_has_any_role(cu.user_id, v_clinic, ARRAY['admin','manager'])
  ORDER BY cu.user_id LIMIT 1;
  IF v_member IS NULL OR v_admin IS NULL THEN
    RAISE NOTICE 'item 7 (RLS) pulado: clínica sem membro admin/manager e não-admin';
  ELSE
    -- 7a) orçamento na lixeira com receitas, item e marcação externa
    INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status, deleted_at)
    VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved', now()) RETURNING id INTO v_b;
    INSERT INTO public.budget_items (budget_id, tooth) VALUES (v_b, '990411');
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                               related_entity_id, tooth_index)
    VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-09-10', 100, 'Canal - Dente 990491', v_patient, v_b, 1),
           (v_clinic, 'income', 'Tratamento', DATE '2021-09-11', 100, 'Canal - Dente 990492', v_patient, v_b, 2);
    INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number, issue_date,
                                       service_value, status, issued_externally)
    VALUES (v_clinic, v_patient, v_b, 1, 'CHECK10-EXT-RLS', DATE '2021-09-10', 100, 'issued', true)
    RETURNING id INTO v_mark;
    SELECT md5(concat_ws('|',
             (SELECT row(b.*)::text FROM public.budgets b WHERE b.id = v_b),
             (SELECT string_agg(row(i.*)::text, ',' ORDER BY i.id) FROM public.budget_items i WHERE i.budget_id = v_b),
             (SELECT string_agg(row(f.*)::text, ',' ORDER BY f.id) FROM public.financial_transactions f WHERE f.related_entity_id = v_b),
             (SELECT row(n.*)::text FROM public.nfse_documents n WHERE n.id = v_mark)))
      INTO v_fp_before;

    PERFORM set_config('request.jwt.claim.sub', v_member::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_member, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_err := NULL;
    BEGIN
      PERFORM public.hard_delete_budget(v_b);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
    END;
    RESET ROLE;
    SELECT md5(concat_ws('|',
             (SELECT row(b.*)::text FROM public.budgets b WHERE b.id = v_b),
             (SELECT string_agg(row(i.*)::text, ',' ORDER BY i.id) FROM public.budget_items i WHERE i.budget_id = v_b),
             (SELECT string_agg(row(f.*)::text, ',' ORDER BY f.id) FROM public.financial_transactions f WHERE f.related_entity_id = v_b),
             (SELECT row(n.*)::text FROM public.nfse_documents n WHERE n.id = v_mark)))
      INTO v_fp_after;
    IF v_err IS NULL OR v_err NOT LIKE 'NFSE_DELETE_INCOMPLETE%' THEN
      RAISE EXCEPTION 'FALHA 7a: membro sem DELETE em receitas — hard_delete_budget esperado NFSE_DELETE_INCOMPLETE, veio %',
        COALESCE(v_err, 'sucesso');
    END IF;
    IF v_fp_after IS DISTINCT FROM v_fp_before THEN
      RAISE EXCEPTION 'FALHA 7a: exclusão recusada mas orçamento/itens/receitas/marcação mudaram';
    END IF;

    -- 7b) grupo de 3 parcelas (orto) e parcela de pagamento dividido
    INSERT INTO public.budgets (clinic_id, patient_id, treatment, notes, status)
    VALUES (v_clinic, v_patient, 'CHECK10', v_teeth, 'approved') RETURNING id INTO v_b2;
    INSERT INTO public.orthodontic_cases (clinic_id, patient_id, dentist_id, status, budget_id)
    VALUES (v_clinic, v_patient, v_dentist, 'active', v_b2) RETURNING id INTO v_o;
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                               related_entity_id, tooth_index, payment_method)
    SELECT v_clinic, 'income', 'Tratamento', DATE '2021-09-01' + g * 30, 100,
           'Aparelho Ortodôntico (Crédito) - Dente 990411 (' || g || '/3)', v_patient, v_b2, 0, 'credit'
    FROM generate_series(1, 3) g;
    SELECT id INTO v_i2 FROM public.financial_transactions WHERE related_entity_id = v_b2 AND description LIKE '%(2/3)';
    v_group := gen_random_uuid();
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                               related_entity_id, tooth_index, payment_method)
    VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-09-15', 100, 'Canal (PIX) - Dente 990412', v_patient, v_b2, 1, 'pix')
    RETURNING id INTO v_i3;
    INSERT INTO public.payment_receivables (clinic_id, patient_id, budget_id, split_group_id, split_index, amount,
                                            payment_method, due_date, status, confirmed_at, financial_transaction_id,
                                            tooth_index, tooth_description)
    VALUES (v_clinic, v_patient, v_b2, v_group, 0, 100, 'pix', DATE '2021-09-15', 'confirmed', now(), v_i3, 1, 'CHECK10')
    RETURNING id INTO v_r0;
    SELECT md5(concat_ws('|',
             (SELECT row(b.*)::text FROM public.budgets b WHERE b.id = v_b2),
             (SELECT string_agg(row(f.*)::text, ',' ORDER BY f.id) FROM public.financial_transactions f WHERE f.related_entity_id = v_b2),
             (SELECT row(o.*)::text FROM public.orthodontic_cases o WHERE o.id = v_o),
             (SELECT row(r.*)::text FROM public.payment_receivables r WHERE r.id = v_r0)))
      INTO v_fp_before;

    SET LOCAL ROLE authenticated;
    v_err := NULL;
    BEGIN
      PERFORM public.delete_income_group(v_i2, 'pause');
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
    END;
    v_status := NULL;
    BEGIN
      PERFORM public.delete_income_group(v_i3, 'pause');
    EXCEPTION WHEN OTHERS THEN v_status := SQLERRM;
    END;
    RESET ROLE;
    SELECT md5(concat_ws('|',
             (SELECT row(b.*)::text FROM public.budgets b WHERE b.id = v_b2),
             (SELECT string_agg(row(f.*)::text, ',' ORDER BY f.id) FROM public.financial_transactions f WHERE f.related_entity_id = v_b2),
             (SELECT row(o.*)::text FROM public.orthodontic_cases o WHERE o.id = v_o),
             (SELECT row(r.*)::text FROM public.payment_receivables r WHERE r.id = v_r0)))
      INTO v_fp_after;
    IF v_err IS NULL OR (v_err NOT LIKE 'NFSE_DELETE_INCOMPLETE%' AND v_err NOT LIKE 'ORTHO_CASE_NOT_CHANGED%') THEN
      RAISE EXCEPTION 'FALHA 7b: membro sem DELETE — grupo de parcelas esperado NFSE_DELETE_INCOMPLETE, veio %',
        COALESCE(v_err, 'sucesso');
    END IF;
    IF v_status IS NULL OR v_status NOT LIKE 'NFSE_DELETE_INCOMPLETE%' THEN
      RAISE EXCEPTION 'FALHA 7b: membro sem DELETE — parcela dividida esperado NFSE_DELETE_INCOMPLETE, veio %',
        COALESCE(v_status, 'sucesso');
    END IF;
    IF v_fp_after IS DISTINCT FROM v_fp_before THEN
      RAISE EXCEPTION 'FALHA 7b: exclusão recusada mas dente/recebível/caso orto/parcelas mudaram';
    END IF;

    -- 7c) admin consegue
    PERFORM set_config('request.jwt.claim.sub', v_admin::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_rows := public.hard_delete_budget(v_b);
    v_cnt := public.delete_income_group(v_i3, 'keep');
    RESET ROLE;
    IF v_rows <> 2 OR v_cnt <> 1 OR EXISTS (SELECT 1 FROM public.budgets WHERE id = v_b)
       OR NOT EXISTS (SELECT 1 FROM public.nfse_documents WHERE id = v_mark AND budget_id IS NULL)
       OR NOT EXISTS (SELECT 1 FROM public.payment_receivables WHERE id = v_r0 AND status = 'pending') THEN
      RAISE EXCEPTION 'FALHA 7c: admin não conseguiu excluir (receitas %, parcela %)', v_rows, v_cnt;
    END IF;
  END IF;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e exclusão tudo-ou-nada OK' AS resultado;
