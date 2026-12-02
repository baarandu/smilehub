-- ============================================================
-- Verificação de 20261202_nfse_fase2_credit_deposit.sql (rodar no SQL Editor de
-- prod DEPOIS de aplicar a migration).
--
-- Regra (Task 7c, decisão do usuário de 02/12/2026): depósito de 'Crédito do
-- Paciente' gera nota a partir da data de corte do emissor da clínica; antes
-- do corte, ou sem corte, fica fora da lista "sem NFS-e" e da contagem do
-- checklist. Receita de tratamento não muda.
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado. Termina com a linha
-- 'NFS-e crédito no depósito check OK' ou para no primeiro RAISE EXCEPTION,
-- cuja mensagem diz o que falhou. Rodado ANTES da migration, falha no item 1.
--
-- Fixtures: clínica real com membro e paciente; emissor da clínica
-- reaproveitado (ou criado) com corte em 2021-06-15; pagamentos fictícios em
-- jun/2021 com clinic_id explícito. O SQL Editor roda como postgres (ignora
-- RLS e grants): privilégios checados pelo catálogo; as RPCs do app rodam com
-- auth.uid() de um membro (request.jwt.claims).
-- Os checks da fase 2 e dos bloqueios (tests/20261202_nfse_fase2_check.sql e
-- tests/20261202_nfse_fase2_blocks_check.sql) continuam valendo depois desta
-- migration, já com o caso de crédito atualizado.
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
  v_ft_credit_after uuid;
  v_ft_credit_before uuid;
  v_ft_treat_before uuid;
  v_ft_treat_after uuid;
  v_ft_credit_nocut uuid;
  v_ft_credit_other uuid;
  v_orig_cutoff date;
  v_other_clinic uuid;
  v_other_user uuid;
  v_r record;
  v_blocks text[];
  v_err text;
  v_list uuid[];
  v_cnt int;
  v_chk int;
  v_fn text;
  v_cfg text[];
  v_month record;
  v_cutoff constant date := DATE '2021-06-15';
BEGIN
  -- ----------------------------------------------------------
  -- 0) Catálogo: mesmas propriedades de antes (acesso e search_path)
  -- ----------------------------------------------------------
  FOREACH v_fn IN ARRAY ARRAY['public.get_payments_without_nfse(uuid,integer,integer)',
                              'public.get_accountant_checklist(uuid,integer,integer)'] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      RAISE EXCEPTION 'FALHA: % não existe', v_fn;
    END IF;
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::regprocedure) THEN
      RAISE EXCEPTION 'FALHA: % não é SECURITY DEFINER', v_fn;
    END IF;
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_fn::regprocedure;
    IF v_cfg IS NULL OR NOT ('search_path=public' = ANY (v_cfg)) THEN
      RAISE EXCEPTION 'FALHA: % sem search_path fixo (%)', v_fn, v_cfg;
    END IF;
    IF has_function_privilege('anon', v_fn, 'execute')
       OR has_function_privilege('public'::name, v_fn, 'execute') THEN
      RAISE EXCEPTION 'FALHA: anon/PUBLIC pode executar %', v_fn;
    END IF;
    IF NOT has_function_privilege('authenticated', v_fn, 'execute')
       OR NOT has_function_privilege('service_role', v_fn, 'execute') THEN
      RAISE EXCEPTION 'FALHA: authenticated/service_role perdeu EXECUTE em %', v_fn;
    END IF;
  END LOOP;
  v_fn := 'public.nfse_payment_blocks_for_issuer(uuid,uuid,text)';
  IF to_regprocedure(v_fn) IS NULL THEN
    RAISE EXCEPTION 'FALHA: % não existe (migration dos bloqueios não aplicada?)', v_fn;
  END IF;
  SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_fn::regprocedure;
  IF v_cfg IS NULL OR NOT ('search_path=""' = ANY (v_cfg)) THEN
    RAISE EXCEPTION 'FALHA: % sem search_path fixo (%)', v_fn, v_cfg;
  END IF;
  IF has_function_privilege('anon', v_fn, 'execute') OR has_function_privilege('authenticated', v_fn, 'execute')
     OR has_function_privilege('public'::name, v_fn, 'execute')
     OR has_function_privilege('service_role', v_fn, 'execute') THEN
    RAISE EXCEPTION 'FALHA: algum papel da API executa % direto', v_fn;
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures
  -- ----------------------------------------------------------
  SELECT p.clinic_id, p.id INTO v_clinic, v_patient
  FROM public.patients p
  WHERE EXISTS (SELECT 1 FROM public.clinic_users c WHERE c.clinic_id = p.clinic_id)
  ORDER BY (EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = p.clinic_id)) DESC, p.id
  LIMIT 1;
  IF v_clinic IS NULL THEN
    RAISE EXCEPTION 'FALHA interna do script: nenhuma clínica com membro e paciente para as fixtures';
  END IF;
  SELECT user_id INTO v_user FROM public.clinic_users WHERE clinic_id = v_clinic ORDER BY user_id LIMIT 1;
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SELECT id, app_emission_start_date INTO v_issuer, v_orig_cutoff
  FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK CREDITO LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET city_ibge_code = COALESCE(city_ibge_code, '3106200') WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = v_cutoff WHERE id = v_issuer;
  SELECT document_type, document, city_ibge_code INTO v_doc_type, v_doc, v_city
  FROM public.nfse_issuers WHERE id = v_issuer;

  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Crédito do Paciente', DATE '2021-06-20', 10, 'CHECK7C crédito depois do corte', v_patient)
  RETURNING id INTO v_ft_credit_after;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Crédito do Paciente', v_cutoff, 10, 'CHECK7C crédito no dia do corte', v_patient)
  RETURNING id INTO v_ft_credit_nocut;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Crédito do Paciente', DATE '2021-06-10', 10, 'CHECK7C crédito antes do corte', v_patient)
  RETURNING id INTO v_ft_credit_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-10', 10, 'CHECK7C tratamento antes do corte', v_patient)
  RETURNING id INTO v_ft_treat_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-20', 10, 'CHECK7C tratamento depois do corte', v_patient)
  RETURNING id INTO v_ft_treat_after;

  -- ----------------------------------------------------------
  -- 1) Depósito a partir do corte: na lista, sem bloqueio, reserva número
  -- ----------------------------------------------------------
  SELECT array_agg(transaction_id) INTO v_list FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  IF v_list IS NULL OR NOT (v_ft_credit_after = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 1: depósito de crédito depois do corte fora da lista "sem NFS-e"';
  END IF;
  IF NOT (v_ft_credit_nocut = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 1: depósito de crédito NO DIA do corte fora da lista (corte é inclusivo)';
  END IF;
  -- checklist conta igual à lista (as duas consultas andam juntas)
  SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
  IF v_chk IS DISTINCT FROM v_cnt THEN
    RAISE EXCEPTION 'FALHA 1: checklist conta % pendências e a lista tem % (jun/2021, com corte)', v_chk, v_cnt;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_ft_credit_after, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 1: depósito de crédito depois do corte ainda bloqueado: %', v_blocks;
  END IF;
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_ft_credit_after, v_city, v_doc_type, v_doc, '1',
                                                 current_date);
  IF v_r.created IS DISTINCT FROM true OR v_r.document_id IS NULL THEN
    RAISE EXCEPTION 'FALHA 1: reserva do depósito de crédito não criou nota (%)', row_to_json(v_r);
  END IF;

  -- ----------------------------------------------------------
  -- 2) Depósito antes do corte: fora da lista, reserva recusa NFSE_BEFORE_CUTOFF
  -- ----------------------------------------------------------
  IF v_ft_credit_before = ANY (v_list) THEN
    RAISE EXCEPTION 'FALHA 2: depósito de crédito ANTES do corte apareceu na lista';
  END IF;
  -- o corte só vale em PRODUÇÃO desde a revisão final (I3, decisão de
  -- 02/12/2026; em teste não vale): prévia de produção e reserva em produção
  -- simulada num subbloco desfeito no fim
  v_blocks := public.nfse_payment_blocks(v_ft_credit_before, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['before_cutoff'] THEN
    RAISE EXCEPTION 'FALHA 2: depósito antes do corte deveria dar {before_cutoff}, veio %', v_blocks;
  END IF;
  v_err := NULL;
  BEGIN
    UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
    UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;
    BEGIN
      PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_ft_credit_before, v_city, v_doc_type, v_doc, '1',
                                      current_date);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
    END;
    RAISE EXCEPTION 'CHECK_SIMULACAO_DESFEITA';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'CHECK_SIMULACAO_DESFEITA' THEN RAISE; END IF;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_BEFORE_CUTOFF%' THEN
    RAISE EXCEPTION 'FALHA 2: esperado NFSE_BEFORE_CUTOFF, veio %', COALESCE(v_err, 'sucesso');
  END IF;

  -- ----------------------------------------------------------
  -- 4) Receita de tratamento: igual a antes (antes e depois do corte)
  -- ----------------------------------------------------------
  IF NOT (v_ft_treat_before = ANY (v_list)) OR NOT (v_ft_treat_after = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 4: receita de tratamento sumiu da lista';
  END IF;

  -- ----------------------------------------------------------
  -- 3) Emissor sem corte: nenhum depósito de crédito na lista
  -- ----------------------------------------------------------
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  SELECT array_agg(transaction_id) INTO v_list FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  IF v_ft_credit_after = ANY (v_list) OR v_ft_credit_nocut = ANY (v_list) OR v_ft_credit_before = ANY (v_list) THEN
    RAISE EXCEPTION 'FALHA 3: emissor sem corte e depósito de crédito na lista';
  END IF;
  IF NOT (v_ft_treat_before = ANY (v_list)) OR NOT (v_ft_treat_after = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 4: receita de tratamento sumiu da lista (emissor sem corte)';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
  IF v_chk IS DISTINCT FROM v_cnt THEN
    RAISE EXCEPTION 'FALHA 3: checklist conta % pendências e a lista tem % (jun/2021, sem corte)', v_chk, v_cnt;
  END IF;
  -- sem corte o depósito também não reserva em produção (em teste o corte não vale: revisão final, I3)
  v_blocks := public.nfse_payment_blocks(v_ft_credit_nocut, 'production');
  IF v_blocks IS DISTINCT FROM ARRAY['cutoff_not_set'] THEN
    RAISE EXCEPTION 'FALHA 3: depósito com emissor sem corte deveria dar {cutoff_not_set}, veio %', v_blocks;
  END IF;

  -- clínica SEM emissor (se houver outra com membro): depósito fora da lista
  SELECT c.clinic_id, min(c.user_id::text)::uuid INTO v_other_clinic, v_other_user
  FROM public.clinic_users c
  WHERE c.clinic_id <> v_clinic
    AND NOT EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = c.clinic_id)
  GROUP BY c.clinic_id
  ORDER BY c.clinic_id
  LIMIT 1;
  IF v_other_clinic IS NULL THEN
    RAISE NOTICE 'AVISO: nenhuma clínica sem emissor; caso "sem emissor" PULADO';
  ELSE
    INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description)
    VALUES (v_other_clinic, 'income', 'Crédito do Paciente', DATE '2021-06-20', 10, 'CHECK7C crédito sem emissor')
    RETURNING id INTO v_ft_credit_other;
    PERFORM set_config('request.jwt.claim.sub', v_other_user::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_other_user, 'role', 'authenticated')::text, true);
    IF EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_other_clinic, 2021, 6) g
               WHERE g.transaction_id = v_ft_credit_other) THEN
      RAISE EXCEPTION 'FALHA 3: clínica sem emissor e depósito de crédito na lista';
    END IF;
    PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  END IF;

  -- ----------------------------------------------------------
  -- 5) Histórico: em todo mês inteiro ANTES do corte real de cada clínica
  --    (ou de qualquer mês, se a clínica não tem corte) com depósito de
  --    crédito, a lista não traz depósito nenhum — igual a antes da migration.
  --    Dados reais; o emissor das fixtures volta ao corte que tinha.
  -- ----------------------------------------------------------
  UPDATE public.nfse_issuers SET app_emission_start_date = v_orig_cutoff WHERE id = v_issuer;
  v_cnt := 0;
  FOR v_month IN
    SELECT DISTINCT ft.clinic_id,
           EXTRACT(YEAR FROM ft.date)::int AS y, EXTRACT(MONTH FROM ft.date)::int AS m,
           (SELECT min(c.user_id::text)::uuid FROM public.clinic_users c WHERE c.clinic_id = ft.clinic_id) AS member
    FROM public.financial_transactions ft
    LEFT JOIN public.nfse_issuers i ON i.clinic_id = ft.clinic_id AND i.kind = 'account'
    WHERE ft.type = 'income'
      AND ft.category = 'Crédito do Paciente'
      AND ft.date IS NOT NULL
      AND (i.app_emission_start_date IS NULL
           OR (date_trunc('month', ft.date) + interval '1 month')::date <= i.app_emission_start_date)
  LOOP
    CONTINUE WHEN v_month.member IS NULL;
    PERFORM set_config('request.jwt.claim.sub', v_month.member::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_month.member, 'role', 'authenticated')::text, true);
    IF EXISTS (
      SELECT 1 FROM public.get_payments_without_nfse(v_month.clinic_id, v_month.y, v_month.m) g
      JOIN public.financial_transactions ft ON ft.id = g.transaction_id
      WHERE ft.category = 'Crédito do Paciente'
    ) THEN
      RAISE EXCEPTION 'FALHA 5: mês %/% (antes do corte) da clínica % passou a listar depósito de crédito',
        v_month.m, v_month.y, v_month.clinic_id;
    END IF;
    v_cnt := v_cnt + 1;
  END LOOP;
  RAISE NOTICE 'histórico: % meses com depósito de crédito antes do corte conferidos', v_cnt;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e crédito no depósito check OK' AS resultado;
