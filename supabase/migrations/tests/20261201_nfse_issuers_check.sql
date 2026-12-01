-- ============================================================
-- Verificação de 20261201_nfse_issuers.sql (rodar no SQL Editor de prod
-- DEPOIS de aplicar a migration).
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado. Termina com
-- NOTICE 'NFS-e check OK' ou para no primeiro RAISE EXCEPTION, cuja
-- mensagem diz o que falhou. Rodado ANTES da migration, falha logo no
-- primeiro item (tabela nfse_issuers inexistente).
--
-- Observação: o SQL Editor roda como postgres (ignora RLS e grants), por isso
-- policies/privilégios são checados pelo catálogo (pg_policies,
-- has_*_privilege), não por queries "como usuário".
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_user uuid;
  v_issuer uuid;
  v_status text;
  v_cnt int;
  v_ft record;
  v_found boolean := false;
  v_year int;
  v_month int;
  v_pending_before int;
  v_pending_after int;
  v_chk_before jsonb;
  v_chk_after jsonb;
  v_rep_before numeric;
  v_rep_after numeric;
  v_res record;
  v_res2 record;
  v_doc record;
  v_failed boolean;
  v_note uuid;
  v_rows int;
  v_flag_existed boolean;
  v_clinic2 uuid;
  v_issuer2 uuid;
  v_res3 record;
  v_srv_note uuid;
  v_fn text;
  v_val_before numeric;
  v_val_after numeric;
BEGIN
  -- ----------------------------------------------------------
  -- 1) Objetos existem
  -- ----------------------------------------------------------
  IF to_regclass('public.nfse_issuers') IS NULL THEN
    RAISE EXCEPTION 'FALHA: tabela nfse_issuers não existe (migration não aplicada?)';
  END IF;
  IF to_regclass('public.nfse_issuer_credentials') IS NULL THEN
    RAISE EXCEPTION 'FALHA: tabela nfse_issuer_credentials não existe';
  END IF;
  IF to_regclass('public.nfse_cert_attempts') IS NULL THEN
    RAISE EXCEPTION 'FALHA: tabela nfse_cert_attempts não existe';
  END IF;
  IF to_regclass('public.nfse_dps_sequences') IS NULL THEN
    RAISE EXCEPTION 'FALHA: tabela nfse_dps_sequences não existe';
  END IF;
  IF to_regprocedure('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text)') IS NULL THEN
    RAISE EXCEPTION 'FALHA: função nfse_reserve_dps não existe com a assinatura esperada';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.nfse_issuers'::regclass
      AND tgname = 'nfse_issuers_status_guard' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'FALHA: trigger nfse_issuers_status_guard não existe';
  END IF;
  SELECT count(*) INTO v_cnt
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'nfse_documents'
    AND column_name IN ('issuer_id','environment','dps_id','dps_number','access_key',
                        'taker_name','taker_document','rejection_code','rejection_message',
                        'last_attempt_at');
  IF v_cnt <> 10 THEN
    RAISE EXCEPTION 'FALHA: nfse_documents tem % das 10 colunas novas', v_cnt;
  END IF;
  -- notas manuais (sem emissor) são todas de produção
  IF EXISTS (SELECT 1 FROM public.nfse_documents
             WHERE issuer_id IS NULL AND environment IS DISTINCT FROM 'production') THEN
    RAISE EXCEPTION 'FALHA: nota manual com environment diferente de production';
  END IF;

  -- ----------------------------------------------------------
  -- 2) RLS / policies / privilégios
  -- ----------------------------------------------------------
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.nfse_issuer_credentials'::regclass) THEN
    RAISE EXCEPTION 'FALHA: RLS desligada em nfse_issuer_credentials';
  END IF;
  SELECT count(*) INTO v_cnt FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'nfse_issuer_credentials';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA: nfse_issuer_credentials tem % policies (esperado 0)', v_cnt;
  END IF;
  SELECT count(*) INTO v_cnt FROM pg_policies
  WHERE schemaname = 'public' AND tablename IN ('nfse_cert_attempts','nfse_dps_sequences');
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA: nfse_cert_attempts/nfse_dps_sequences têm % policies (esperado 0)', v_cnt;
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.nfse_cert_attempts'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.nfse_dps_sequences'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.nfse_issuers'::regclass) THEN
    RAISE EXCEPTION 'FALHA: RLS desligada em nfse_issuers/nfse_cert_attempts/nfse_dps_sequences';
  END IF;
  SELECT count(*) INTO v_cnt FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'nfse_issuers';
  IF v_cnt <> 3 THEN
    RAISE EXCEPTION 'FALHA: nfse_issuers tem % policies (esperado 3: select/insert/update)', v_cnt;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'nfse_issuers'
             AND cmd IN ('DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'FALHA: nfse_issuers tem policy de DELETE';
  END IF;
  IF has_table_privilege('authenticated', 'public.nfse_issuers', 'DELETE')
     OR has_table_privilege('anon', 'public.nfse_issuers', 'DELETE') THEN
    RAISE EXCEPTION 'FALHA: authenticated/anon têm DELETE em nfse_issuers (emissor não se apaga pelo app)';
  END IF;

  -- numeração por emitente (tipo + documento + ambiente + série), sem FK para o emissor
  SELECT count(*) INTO v_cnt FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'nfse_dps_sequences'
    AND column_name IN ('document_type', 'document', 'environment', 'series', 'last_number');
  IF v_cnt <> 5 OR EXISTS (SELECT 1 FROM information_schema.columns
                           WHERE table_schema = 'public' AND table_name = 'nfse_dps_sequences'
                             AND column_name = 'issuer_id') THEN
    RAISE EXCEPTION 'FALHA: nfse_dps_sequences não está chaveada por (document_type, document, environment, series)';
  END IF;
  IF (SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum))
        FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
       WHERE i.indrelid = 'public.nfse_dps_sequences'::regclass AND i.indisprimary)
     IS DISTINCT FROM ARRAY['document_type', 'document', 'environment', 'series'] THEN
    RAISE EXCEPTION 'FALHA: PK de nfse_dps_sequences diferente de (document_type, document, environment, series)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.nfse_dps_sequences'::regclass AND contype = 'f') THEN
    RAISE EXCEPTION 'FALHA: nfse_dps_sequences tem FK (a sequência não pode depender da linha do emissor)';
  END IF;

  IF has_table_privilege('authenticated', 'public.nfse_issuer_credentials', 'SELECT')
     OR has_table_privilege('anon', 'public.nfse_issuer_credentials', 'SELECT') THEN
    RAISE EXCEPTION 'FALHA: authenticated/anon têm SELECT em nfse_issuer_credentials';
  END IF;

  IF has_function_privilege('authenticated', 'public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text)', 'execute') THEN
    RAISE EXCEPTION 'FALHA: authenticated pode executar nfse_reserve_dps';
  END IF;
  IF has_function_privilege('anon', 'public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text)', 'execute') THEN
    RAISE EXCEPTION 'FALHA: anon pode executar nfse_reserve_dps';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text)', 'execute') THEN
    RAISE EXCEPTION 'FALHA: service_role não pode executar nfse_reserve_dps';
  END IF;

  -- privilégio por coluna em nfse_issuers
  IF has_column_privilege('authenticated', 'public.nfse_issuers', 'status', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'production_approved_at', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'production_approved_by', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'cert_subject', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'cert_valid_until', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'clinic_id', 'UPDATE') THEN
    RAISE EXCEPTION 'FALHA: authenticated pode dar UPDATE em status/production_approved_*/cert_*/clinic_id';
  END IF;
  IF has_column_privilege('authenticated', 'public.nfse_issuers', 'status', 'INSERT')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'cert_document', 'INSERT')
     OR has_column_privilege('authenticated', 'public.nfse_issuers', 'production_approved_at', 'INSERT') THEN
    RAISE EXCEPTION 'FALHA: authenticated pode definir status/cert_*/production_approved_* no INSERT';
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'legal_name', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'iss_rate', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'city_ibge_code', 'UPDATE')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'document', 'INSERT')
     OR NOT has_column_privilege('authenticated', 'public.nfse_issuers', 'clinic_id', 'INSERT') THEN
    RAISE EXCEPTION 'FALHA: authenticated sem privilégio nas colunas de dados fiscais';
  END IF;

  -- ----------------------------------------------------------
  -- 2b) clinic_features — recurso liberado por clínica
  --     RLS ligada, só a policy de SELECT para membros, nenhuma de
  --     escrita; anon/authenticated sem INSERT/UPDATE/DELETE.
  -- ----------------------------------------------------------
  IF to_regclass('public.clinic_features') IS NULL THEN
    RAISE EXCEPTION 'FALHA: tabela clinic_features não existe';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.clinic_features'::regclass) THEN
    RAISE EXCEPTION 'FALHA: RLS desligada em clinic_features';
  END IF;
  SELECT count(*) INTO v_cnt FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'clinic_features' AND cmd <> 'SELECT';
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FALHA: clinic_features tem % policies de escrita (esperado 0)', v_cnt;
  END IF;
  SELECT count(*) INTO v_cnt FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'clinic_features' AND cmd = 'SELECT';
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'FALHA: clinic_features tem % policies de SELECT (esperado 1)', v_cnt;
  END IF;
  IF has_table_privilege('authenticated', 'public.clinic_features', 'INSERT')
     OR has_table_privilege('authenticated', 'public.clinic_features', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.clinic_features', 'DELETE')
     OR has_table_privilege('anon', 'public.clinic_features', 'INSERT')
     OR has_table_privilege('anon', 'public.clinic_features', 'UPDATE')
     OR has_table_privilege('anon', 'public.clinic_features', 'DELETE') THEN
    RAISE EXCEPTION 'FALHA: anon/authenticated podem escrever em clinic_features';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.clinic_features', 'SELECT') THEN
    RAISE EXCEPTION 'FALHA: authenticated sem SELECT em clinic_features';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'clinic_features'
               AND column_name = 'clinic_id' AND column_default IS NOT NULL) THEN
    RAISE EXCEPTION 'FALHA: clinic_features.clinic_id tem DEFAULT';
  END IF;
  -- sem função SECURITY DEFINER que revele a flag de qualquer clínica
  IF to_regprocedure('public.clinic_has_feature(uuid,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'FALHA: função clinic_has_feature ainda existe (ignora a RLS de clinic_features)';
  END IF;

  -- ----------------------------------------------------------
  -- 3) Escolhe clínica/membro e um pagamento hoje listado como "sem NFS-e"
  -- ----------------------------------------------------------
  FOR v_ft IN
    SELECT ft.id, ft.clinic_id, ft.date, cu.user_id
    FROM public.financial_transactions ft
    JOIN LATERAL (
      SELECT c.user_id FROM public.clinic_users c
      WHERE c.clinic_id = ft.clinic_id ORDER BY c.user_id LIMIT 1
    ) cu ON true
    WHERE ft.type = 'income'
      AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
    ORDER BY ft.date DESC
    LIMIT 200
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_ft.user_id::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ft.user_id, 'role', 'authenticated')::text, true);
    v_year := EXTRACT(YEAR FROM v_ft.date)::int;
    v_month := EXTRACT(MONTH FROM v_ft.date)::int;
    IF EXISTS (
      SELECT 1 FROM public.get_payments_without_nfse(v_ft.clinic_id, v_year, v_month) g
      WHERE g.transaction_id = v_ft.id
    ) THEN
      v_found := true;
      v_clinic := v_ft.clinic_id;
      v_user := v_ft.user_id;
      EXIT;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    -- sem pagamento pendente para testar: usa qualquer clínica para o resto
    SELECT clinic_id, user_id INTO v_clinic, v_user FROM public.clinic_users LIMIT 1;
    PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
    RAISE NOTICE 'AVISO: nenhum pagamento "sem NFS-e" encontrado; teste de invisibilidade da nota de teste PULADO';
  END IF;

  -- ----------------------------------------------------------
  -- 3b) clinic_features na prática (tudo desfeito pelo ROLLBACK final)
  -- ----------------------------------------------------------
  v_flag_existed := EXISTS (SELECT 1 FROM public.clinic_features
                            WHERE clinic_id = v_clinic AND feature = 'nfse');
  DELETE FROM public.clinic_features WHERE clinic_id = v_clinic AND feature = 'nfse';
  INSERT INTO public.clinic_features (clinic_id, feature) VALUES (v_clinic, 'nfse');
  v_failed := false;
  BEGIN
    INSERT INTO public.clinic_features (clinic_id, feature) VALUES (v_clinic, 'outra');
  EXCEPTION WHEN check_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: clinic_features aceitou feature fora da lista'; END IF;

  -- como o app (membro autenticado): lê a própria flag, não escreve
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  SELECT count(*) INTO v_cnt FROM public.clinic_features WHERE clinic_id = v_clinic AND feature = 'nfse';
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'FALHA: membro não enxerga a flag da própria clínica'; END IF;
  -- e não enxerga a de outra clínica da qual não é membro
  SELECT count(*) INTO v_cnt FROM public.clinic_features f
  WHERE NOT EXISTS (SELECT 1 FROM public.clinic_users cu WHERE cu.clinic_id = f.clinic_id AND cu.user_id = v_user);
  IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA: membro enxerga flag de clínica alheia'; END IF;
  v_failed := false;
  BEGIN
    INSERT INTO public.clinic_features (clinic_id, feature) VALUES (v_clinic, 'nfse')
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated conseguiu INSERT em clinic_features'; END IF;
  v_failed := false;
  BEGIN
    DELETE FROM public.clinic_features WHERE clinic_id = v_clinic;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated conseguiu DELETE em clinic_features'; END IF;
  v_failed := false;
  BEGIN
    UPDATE public.clinic_features SET enabled_at = now() WHERE clinic_id = v_clinic;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated conseguiu UPDATE em clinic_features'; END IF;
  EXECUTE 'RESET ROLE';

  IF NOT v_flag_existed THEN
    DELETE FROM public.clinic_features WHERE clinic_id = v_clinic AND feature = 'nfse';
  END IF;

  -- ----------------------------------------------------------
  -- 4) Emissor de teste (reaproveita o da clínica se já existir)
  -- ----------------------------------------------------------
  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK SCRIPT LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;

  -- ----------------------------------------------------------
  -- 5) CHECKs de nfse_issuers (cada insert inválido precisa falhar)
  -- ----------------------------------------------------------
  -- segundo emissor 'account' na mesma clínica
  v_failed := false;
  BEGIN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'X', 'simples');
  EXCEPTION WHEN unique_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou 2 emissores account na mesma clínica'; END IF;

  -- Para os inserts inválidos não esbarrarem no índice único (1 emissor por
  -- clínica), o emissor é apagado temporariamente dentro de um sub-bloco que
  -- sempre termina em exceção — e por isso é desfeito.
  BEGIN
    UPDATE public.nfse_documents SET issuer_id = NULL WHERE issuer_id = v_issuer;
    DELETE FROM public.nfse_issuers WHERE id = v_issuer;

    -- documento CNPJ com 13 dígitos
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'cnpj', '1122233300018', 'pj', 'X', 'simples');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou CNPJ com 13 dígitos'; END IF;

    -- CPF com 14 dígitos
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'cpf', '11222333000181', 'pf', 'X', 'pf_nao_contribuinte');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou CPF com 14 dígitos'; END IF;

    -- pfae sem holder_cpf
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'cnpj', '11222333000181', 'pfae', 'X', 'pf_contribuinte');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou pfae sem holder_cpf'; END IF;

    -- pfae com regime diferente de pf_contribuinte
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, holder_cpf, legal_name, tax_regime)
      VALUES (v_clinic, 'cnpj', '11222333000181', 'pfae', '12345678909', 'X', 'simples');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou pfae com regime simples'; END IF;

    -- pf com regime diferente de pf_nao_contribuinte
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'cpf', '12345678909', 'pf', 'X', 'pf_contribuinte');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou pf com regime pf_contribuinte'; END IF;

    -- pj com regime de pessoa física
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'X', 'pf_contribuinte');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou pj com regime pf_contribuinte'; END IF;
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'X', 'pf_nao_contribuinte');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou pj com regime pf_nao_contribuinte'; END IF;

    -- kind = 'dentist' ainda não permitido
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, kind, document_type, document, person_kind, legal_name, tax_regime)
      VALUES (v_clinic, 'dentist', 'cnpj', '11222333000181', 'pj', 'X', 'simples');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou kind=dentist'; END IF;

    -- status fora da lista
    v_failed := false;
    BEGIN
      INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, legal_name, tax_regime, status)
      VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'X', 'simples', 'approved');
    EXCEPTION WHEN check_violation THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou status=approved'; END IF;

    -- casos válidos passam
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind, holder_cpf, legal_name, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pfae', '12345678909', 'X', 'pf_contribuinte');

    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = '__undo_checks__';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> '__undo_checks__' THEN RAISE; END IF;
  END;

  -- o emissor voltou (sub-bloco desfeito)
  IF NOT EXISTS (SELECT 1 FROM public.nfse_issuers WHERE id = v_issuer) THEN
    RAISE EXCEPTION 'FALHA interna do script: emissor não restaurado';
  END IF;

  -- ----------------------------------------------------------
  -- 6) Trigger nfse_issuers_status_guard
  -- ----------------------------------------------------------
  -- município com test_ok → draft (credencial mantida)
  UPDATE public.nfse_issuers SET status = 'test_ok' WHERE id = v_issuer;
  INSERT INTO public.nfse_issuer_credentials (issuer_id, key_ciphertext, key_iv, cert_chain_ciphertext, chain_iv, key_version)
  VALUES (v_issuer, 'k', 'i', 'c', 'j', 1)
  ON CONFLICT (issuer_id) DO NOTHING;
  UPDATE public.nfse_issuers
     SET city_ibge_code = CASE WHEN city_ibge_code = '3550308' THEN '3106200' ELSE '3550308' END
   WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'FALHA: mudar city_ibge_code em test_ok deu % (esperado draft)', v_status;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.nfse_issuer_credentials WHERE issuer_id = v_issuer) THEN
    RAISE EXCEPTION 'FALHA: mudar município apagou a credencial (devia manter)';
  END IF;

  -- alíquota com test_ok → verified
  UPDATE public.nfse_issuers SET status = 'test_ok' WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET iss_rate = COALESCE(iss_rate, 0) + 0.5 WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'verified' THEN
    RAISE EXCEPTION 'FALHA: mudar iss_rate em test_ok deu % (esperado verified)', v_status;
  END IF;

  -- descrição com production → test_ok e zera aprovação
  UPDATE public.nfse_issuers
     SET status = 'production', production_approved_at = now(), production_approved_by = v_user
   WHERE id = v_issuer;
  UPDATE public.nfse_issuers
     SET default_description = COALESCE(default_description, '') || ' (check)'
   WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'test_ok' THEN
    RAISE EXCEPTION 'FALHA: mudar descrição em production deu % (esperado test_ok)', v_status;
  END IF;
  IF EXISTS (SELECT 1 FROM public.nfse_issuers WHERE id = v_issuer
             AND (production_approved_at IS NOT NULL OR production_approved_by IS NOT NULL)) THEN
    RAISE EXCEPTION 'FALHA: production_approved_* não foi zerado';
  END IF;

  -- mudança que não é de dado fiscal (legal_name) não mexe no status
  UPDATE public.nfse_issuers SET legal_name = legal_name || ' ' WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'test_ok' THEN
    RAISE EXCEPTION 'FALHA: mudar legal_name alterou status para %', v_status;
  END IF;

  -- documento → draft, apaga credencial e metadados do certificado
  UPDATE public.nfse_issuers
     SET cert_subject = 'CN=check', cert_document = document, cert_document_type = document_type,
         cert_valid_until = now() + interval '1 year'
   WHERE id = v_issuer;
  UPDATE public.nfse_issuers
     SET document_type = 'cnpj', person_kind = 'pj', tax_regime = 'simples', holder_cpf = NULL,
         document = CASE WHEN document = '11444777000161' THEN '11222333000181' ELSE '11444777000161' END
   WHERE id = v_issuer;
  SELECT status INTO v_status FROM public.nfse_issuers WHERE id = v_issuer;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'FALHA: mudar documento deu % (esperado draft)', v_status;
  END IF;
  IF EXISTS (SELECT 1 FROM public.nfse_issuer_credentials WHERE issuer_id = v_issuer) THEN
    RAISE EXCEPTION 'FALHA: mudar documento não apagou a credencial';
  END IF;
  IF EXISTS (SELECT 1 FROM public.nfse_issuers WHERE id = v_issuer
             AND (cert_subject IS NOT NULL OR cert_document IS NOT NULL OR cert_valid_until IS NOT NULL)) THEN
    RAISE EXCEPTION 'FALHA: mudar documento não limpou cert_*';
  END IF;

  -- ----------------------------------------------------------
  -- 7) nfse_reserve_dps
  -- ----------------------------------------------------------
  UPDATE public.nfse_issuers SET city_ibge_code = '3106200' WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified' WHERE id = v_issuer;  -- o trigger põe draft ao mudar a cidade

  SELECT * INTO v_res FROM public.nfse_reserve_dps(
    v_issuer, 'test', NULL, '3106200',
    (SELECT document_type FROM public.nfse_issuers WHERE id = v_issuer),
    (SELECT document FROM public.nfse_issuers WHERE id = v_issuer),
    '1');
  IF length(v_res.dps_id) <> 45 OR left(v_res.dps_id, 10) <> 'DPS3106200' THEN
    RAISE EXCEPTION 'FALHA: dps_id mal formado: %', v_res.dps_id;
  END IF;
  IF right(v_res.dps_id, 15) <> lpad(v_res.dps_number::text, 15, '0') THEN
    RAISE EXCEPTION 'FALHA: dps_id não termina com o número: %', v_res.dps_id;
  END IF;
  SELECT * INTO v_doc FROM public.nfse_documents WHERE id = v_res.document_id;
  IF v_doc.status <> 'processing' OR v_doc.environment <> 'test' OR v_doc.issuer_id <> v_issuer
     OR v_doc.clinic_id <> v_clinic OR v_doc.dps_id <> v_res.dps_id OR v_doc.last_attempt_at IS NULL THEN
    RAISE EXCEPTION 'FALHA: linha reservada errada: %', row_to_json(v_doc);
  END IF;

  -- '00001' é a mesma série que '1' (mesmo Id de DPS) → mesma sequência
  SELECT * INTO v_res2 FROM public.nfse_reserve_dps(
    v_issuer, 'test', NULL, '3106200',
    (SELECT document_type FROM public.nfse_issuers WHERE id = v_issuer),
    (SELECT document FROM public.nfse_issuers WHERE id = v_issuer),
    '00001');
  IF v_res2.dps_number <> v_res.dps_number + 1 THEN
    RAISE EXCEPTION 'FALHA: segunda reserva deu % (esperado %)', v_res2.dps_number, v_res.dps_number + 1;
  END IF;

  -- mesmo CNPJ em OUTRA clínica (outro emissor): continua a numeração do
  -- emitente — nunca recomeça em 1 nem repete o Id da DPS
  SELECT c.id INTO v_clinic2 FROM public.clinics c
  WHERE c.id <> v_clinic
    AND NOT EXISTS (SELECT 1 FROM public.nfse_issuers i WHERE i.clinic_id = c.id AND i.kind = 'account')
  ORDER BY c.created_at LIMIT 1;
  IF v_clinic2 IS NULL THEN
    RAISE NOTICE 'AVISO: nenhuma segunda clínica sem emissor; teste de numeração entre emissores PULADO';
  ELSE
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    SELECT v_clinic2, document_type, document, 'pj', 'CHECK SCRIPT 2 LTDA', city_ibge_code, '456', 'simples'
    FROM public.nfse_issuers WHERE id = v_issuer
    RETURNING id INTO v_issuer2;
    UPDATE public.nfse_issuers SET status = 'verified' WHERE id = v_issuer2;
    BEGIN
      SELECT * INTO v_res3 FROM public.nfse_reserve_dps(
        v_issuer2, 'test', NULL, '3106200',
        (SELECT document_type FROM public.nfse_issuers WHERE id = v_issuer2),
        (SELECT document FROM public.nfse_issuers WHERE id = v_issuer2),
        '1');
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'FALHA: segundo emissor com o mesmo CNPJ gerou Id de DPS duplicado (numeração por emissor)';
    END;
    IF v_res3.dps_number <> v_res2.dps_number + 1 OR v_res3.dps_id = v_res2.dps_id THEN
      RAISE EXCEPTION 'FALHA: segundo emissor com o mesmo CNPJ deu número % (esperado %)',
        v_res3.dps_number, v_res2.dps_number + 1;
    END IF;
    -- e o primeiro continua depois dele
    SELECT * INTO v_res FROM public.nfse_reserve_dps(
      v_issuer, 'test', NULL, '3106200',
      (SELECT document_type FROM public.nfse_issuers WHERE id = v_issuer),
      (SELECT document FROM public.nfse_issuers WHERE id = v_issuer),
      '1');
    IF v_res.dps_number <> v_res3.dps_number + 1 THEN
      RAISE EXCEPTION 'FALHA: numeração do emitente não é contínua entre emissores (% depois de %)',
        v_res.dps_number, v_res3.dps_number;
    END IF;
  END IF;

  -- produção com emissor fora de 'production' é recusada
  v_failed := false;
  BEGIN
    PERFORM public.nfse_reserve_dps(
      v_issuer, 'production', NULL, '3106200',
      (SELECT document_type FROM public.nfse_issuers WHERE id = v_issuer),
      (SELECT document FROM public.nfse_issuers WHERE id = v_issuer),
      '1');
  EXCEPTION WHEN raise_exception THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: reservou DPS de produção com emissor fora de production'; END IF;

  -- documento divergente do emissor é recusado
  v_failed := false;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', NULL, '3106200', 'cnpj', '99999999000191', '1');
  EXCEPTION WHEN raise_exception THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: reservou DPS com documento diferente do emissor'; END IF;

  -- UNIQUE (environment, dps_id)
  v_failed := false;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value,
                                       environment, dps_id, status, issuer_id)
    VALUES (v_clinic, 'CHECK-DUP', current_date, 0, 'test', v_res.dps_id, 'rejected', v_issuer);
  EXCEPTION WHEN unique_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou dps_id duplicado no mesmo ambiente'; END IF;

  -- status inválido continua barrado
  v_failed := false;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, status)
    VALUES (v_clinic, 'CHECK-BADSTATUS', current_date, 0, 'foo');
  EXCEPTION WHEN check_violation THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: aceitou status=foo em nfse_documents'; END IF;

  -- ----------------------------------------------------------
  -- 7b) Só o servidor altera ambiente e campos da emissão
  --     (simula o app: SET ROLE authenticated + JWT do membro)
  -- ----------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.nfse_documents'::regclass
      AND tgname = 'trg_nfse_documents_server_fields_guard' AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'FALHA: trigger trg_nfse_documents_server_fields_guard não existe';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  -- upload manual normal continua funcionando
  INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, created_by)
  VALUES (v_clinic, 'CHECK-MANUAL-1', current_date, 10, v_user)
  RETURNING id INTO v_note;
  UPDATE public.nfse_documents SET notes = 'check' WHERE id = v_note;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'FALHA: membro não conseguiu editar a própria nota manual'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.nfse_documents SET environment = 'test' WHERE id = v_note;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated alterou environment'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.nfse_documents SET dps_id = 'CHECKDPS' WHERE id = v_note;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated alterou dps_id'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.nfse_documents SET status = 'rejected' WHERE id = v_note;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated pôs status rejected'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, environment)
    VALUES (v_clinic, 'CHECK-MANUAL-TEST', current_date, 10, 'test');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated inseriu nota com environment=test'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, status)
    VALUES (v_clinic, 'CHECK-MANUAL-PROC', current_date, 10, 'processing');
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated inseriu nota em processing'; END IF;

  -- cancelar nota manual continua funcionando
  UPDATE public.nfse_documents SET status = 'canceled', canceled_at = now() WHERE id = v_note;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'FALHA: membro não conseguiu cancelar a nota manual'; END IF;

  -- nota manual continua apagável pelo membro
  INSERT INTO public.nfse_documents (clinic_id, invoice_number, issue_date, service_value, created_by)
  VALUES (v_clinic, 'CHECK-MANUAL-DEL', current_date, 10, v_user)
  RETURNING id INTO v_srv_note;
  DELETE FROM public.nfse_documents WHERE id = v_srv_note;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'FALHA: membro não conseguiu apagar a nota manual'; END IF;

  -- nota emitida pelo servidor (issuer_id preenchido): o membro ENXERGA a
  -- linha (probe válido), mas não altera nenhuma coluna nem apaga
  v_srv_note := v_res.document_id;
  SELECT count(*) INTO v_cnt FROM public.nfse_documents WHERE id = v_srv_note;
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'FALHA interna do script: membro não enxerga a nota reservada'; END IF;
  v_failed := false;
  BEGIN
    UPDATE public.nfse_documents SET notes = 'check' WHERE id = v_srv_note;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated alterou coluna livre (notes) de nota emitida pelo servidor'; END IF;
  v_failed := false;
  BEGIN
    UPDATE public.nfse_documents SET status = 'canceled', canceled_at = now() WHERE id = v_srv_note;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated cancelou nota emitida pelo servidor'; END IF;
  v_failed := false;
  BEGIN
    DELETE FROM public.nfse_documents WHERE id = v_srv_note;
  EXCEPTION WHEN insufficient_privilege THEN v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: authenticated apagou nota emitida pelo servidor'; END IF;

  -- servidor (service_role, sem JWT de usuário) pode
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  EXECUTE 'SET LOCAL ROLE service_role';
  UPDATE public.nfse_documents SET environment = 'test', dps_id = 'CHECKDPS-SRV' WHERE id = v_note;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'FALHA: service_role não conseguiu alterar environment'; END IF;
  EXECUTE 'RESET ROLE';

  DELETE FROM public.nfse_documents WHERE id = v_note;
  -- volta às claims do membro (usadas pelas RPCs da seção 8)
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  -- ----------------------------------------------------------
  -- 8) Nota de TESTE não aparece em nenhum relatório/pendência/checklist
  -- ----------------------------------------------------------
  IF v_found THEN
    SELECT count(*) INTO v_pending_before FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    v_chk_before := public.get_accountant_checklist(v_clinic, v_year, v_month);
    SELECT COALESCE(sum(note_count), 0) INTO v_rep_before
      FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);

    -- nota de teste emitida, ligada ao pagamento, com dentista
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, dentist_id, invoice_number,
                                       issue_date, service_value, status, environment, issuer_id,
                                       dps_id)
    VALUES (v_clinic, v_ft.id, v_user, 'CHECK-TEST-1', v_ft.date, 1, 'issued', 'test', v_issuer,
            'CHECKTEST' || replace(gen_random_uuid()::text, '-', ''));
    -- nota de produção rejeitada também não conta
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, dentist_id, invoice_number,
                                       issue_date, service_value, status, environment)
    VALUES (v_clinic, v_ft.id, v_user, 'CHECK-REJ-1', v_ft.date, 1, 'rejected', 'production');

    SELECT count(*) INTO v_pending_after FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    v_chk_after := public.get_accountant_checklist(v_clinic, v_year, v_month);
    SELECT COALESCE(sum(note_count), 0) INTO v_rep_after
      FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);

    IF v_pending_after <> v_pending_before
       OR NOT EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, v_year, v_month) g
                      WHERE g.transaction_id = v_ft.id) THEN
      RAISE EXCEPTION 'FALHA: nota de teste/rejeitada tirou o pagamento de get_payments_without_nfse';
    END IF;
    IF v_chk_after #> '{items,nfse}' IS DISTINCT FROM v_chk_before #> '{items,nfse}' THEN
      RAISE EXCEPTION 'FALHA: nota de teste/rejeitada mudou o checklist: antes % depois %',
        v_chk_before #> '{items,nfse}', v_chk_after #> '{items,nfse}';
    END IF;
    IF v_rep_after <> v_rep_before THEN
      RAISE EXCEPTION 'FALHA: nota de teste/rejeitada apareceu em get_nfse_report_by_dentist';
    END IF;

    -- controle positivo: nota de produção emitida tira o pagamento da lista
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, dentist_id, invoice_number,
                                       issue_date, service_value, status, environment)
    VALUES (v_clinic, v_ft.id, v_user, 'CHECK-PROD-1', v_ft.date, 1, 'issued', 'production');
    SELECT count(*) INTO v_pending_after FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    IF v_pending_after <> v_pending_before - 1 THEN
      RAISE EXCEPTION 'FALHA (controle): nota de produção não tirou o pagamento da lista (% → %)',
        v_pending_before, v_pending_after;
    END IF;
    SELECT COALESCE(sum(note_count), 0) INTO v_rep_after
      FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);
    IF v_rep_after <> v_rep_before + 1 THEN
      RAISE EXCEPTION 'FALHA (controle): nota de produção não apareceu no relatório por dentista';
    END IF;
    v_chk_after := public.get_accountant_checklist(v_clinic, v_year, v_month);
    IF (v_chk_after #>> '{items,nfse,count}')::int <> (v_chk_before #>> '{items,nfse,count}')::int + 1 THEN
      RAISE EXCEPTION 'FALHA (controle): nota de produção não contou no checklist';
    END IF;

    -- ------------------------------------------------------------
    -- 8b) Nota substituída + substituta = um serviço: "tem nota" para a
    --     pendência, mas conta/soma uma vez só em relatório e checklist
    -- ------------------------------------------------------------
    DELETE FROM public.nfse_documents WHERE clinic_id = v_clinic AND invoice_number = 'CHECK-PROD-1';
    SELECT count(*) INTO v_pending_before FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    v_chk_before := public.get_accountant_checklist(v_clinic, v_year, v_month);
    SELECT COALESCE(sum(note_count), 0), COALESCE(sum(total_service_value), 0)
      INTO v_rep_before, v_val_before
      FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);

    -- só a substituída: o pagamento já tem nota (sai da pendência), mas não conta nem soma
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, dentist_id, invoice_number,
                                       issue_date, service_value, status, environment)
    VALUES (v_clinic, v_ft.id, v_user, 'CHECK-SUBST-1', v_ft.date, 7, 'substituted', 'production');
    SELECT count(*) INTO v_pending_after FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    IF v_pending_after <> v_pending_before - 1 THEN
      RAISE EXCEPTION 'FALHA: nota substituída não tirou o pagamento da lista de pendentes (% → %)',
        v_pending_before, v_pending_after;
    END IF;

    -- a substituta emitida para o mesmo serviço
    INSERT INTO public.nfse_documents (clinic_id, financial_transaction_id, dentist_id, invoice_number,
                                       issue_date, service_value, status, environment)
    VALUES (v_clinic, v_ft.id, v_user, 'CHECK-SUBST-2', v_ft.date, 7, 'issued', 'production');

    SELECT COALESCE(sum(note_count), 0), COALESCE(sum(total_service_value), 0)
      INTO v_rep_after, v_val_after
      FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);
    IF v_rep_after <> v_rep_before + 1 THEN
      RAISE EXCEPTION 'FALHA: par substituída+emitida contou % notas no relatório por dentista (esperado 1)',
        v_rep_after - v_rep_before;
    END IF;
    IF v_val_after <> v_val_before + 7 THEN
      RAISE EXCEPTION 'FALHA: par substituída+emitida somou % no relatório por dentista (esperado 7, uma vez)',
        v_val_after - v_val_before;
    END IF;
    v_chk_after := public.get_accountant_checklist(v_clinic, v_year, v_month);
    IF (v_chk_after #>> '{items,nfse,count}')::int <> (v_chk_before #>> '{items,nfse,count}')::int + 1 THEN
      RAISE EXCEPTION 'FALHA: par substituída+emitida contou % no checklist (esperado 1)',
        (v_chk_after #>> '{items,nfse,count}')::int - (v_chk_before #>> '{items,nfse,count}')::int;
    END IF;
    SELECT count(*) INTO v_pending_after FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    IF v_pending_after <> v_pending_before - 1 THEN
      RAISE EXCEPTION 'FALHA: com o par substituída+emitida o pagamento voltou à pendência (% → %)',
        v_pending_before, v_pending_after;
    END IF;

    -- ------------------------------------------------------------
    -- 8c) Segurança: sem EXECUTE para PUBLIC/anon; só membro da clínica
    -- ------------------------------------------------------------
    FOREACH v_fn IN ARRAY ARRAY['public.get_payments_without_nfse(uuid,int,int)',
                                'public.get_accountant_checklist(uuid,int,int)',
                                'public.get_nfse_report_by_dentist(uuid,int,int)'] LOOP
      IF has_function_privilege('anon', v_fn, 'execute') THEN
        RAISE EXCEPTION 'FALHA: anon tem EXECUTE em %', v_fn;
      END IF;
      IF has_function_privilege('public'::name, v_fn, 'execute') THEN
        RAISE EXCEPTION 'FALHA: PUBLIC tem EXECUTE em %', v_fn;
      END IF;
      IF NOT has_function_privilege('authenticated', v_fn, 'execute') THEN
        RAISE EXCEPTION 'FALHA: authenticated sem EXECUTE em %', v_fn;
      END IF;
    END LOOP;
    -- membro ainda enxerga (as sondas acima já provam); não-membro e anônimo não
    SELECT count(*) INTO v_cnt FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);
    IF v_cnt = 0 THEN RAISE EXCEPTION 'FALHA: membro não vê o relatório por dentista'; END IF;
    SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    IF v_cnt = 0 THEN RAISE EXCEPTION 'FALHA: membro não vê pagamentos sem NFS-e'; END IF;
    PERFORM set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);  -- não-membro
    SELECT count(*) INTO v_cnt FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);
    IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA: não-membro leu o relatório por dentista de outra clínica'; END IF;
    SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA: não-membro leu pagamentos sem NFS-e de outra clínica'; END IF;
    v_failed := false;
    BEGIN
      PERFORM public.get_accountant_checklist(v_clinic, v_year, v_month);
    EXCEPTION WHEN OTHERS THEN v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FALHA: não-membro leu o checklist de outra clínica'; END IF;
    PERFORM set_config('request.jwt.claim.sub', '', true);  -- anônimo (auth.uid() nulo)
    PERFORM set_config('request.jwt.claims', '', true);     -- auth.uid() do Supabase também lê daqui
    SELECT count(*) INTO v_cnt FROM public.get_nfse_report_by_dentist(v_clinic, v_year, v_month);
    IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA: auth.uid() nulo leu o relatório por dentista'; END IF;
    SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, v_year, v_month);
    IF v_cnt <> 0 THEN RAISE EXCEPTION 'FALHA: auth.uid() nulo leu pagamentos sem NFS-e'; END IF;
    PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  END IF;

  RAISE NOTICE 'NFS-e check OK';
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA: …" aparece na tela.
SELECT 'NFS-e check OK' AS resultado;
