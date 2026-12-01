-- =====================================================================
-- VERIFICAÇÃO — rodar no SQL Editor DEPOIS de aplicar
-- 20261201_0_storage_clinic_scope.sql. Tudo numa transação desfeita no
-- final (ROLLBACK): não deixa nada gravado.
--
-- Resultado esperado: uma linha "storage check OK" no final.
-- Qualquer falha aparece como ERRO com a explicação.
-- =====================================================================
BEGIN;

DO $$
DECLARE
  v_user    uuid;
  v_clinic  uuid;
  v_other   uuid := gen_random_uuid();   -- pasta que não é de clínica do usuário
  v_bucket  text;
  v_n       int;
  v_blocked boolean;
BEGIN
  -- 1) buckets privados e 10 políticas com checagem de clínica
  IF EXISTS (SELECT 1 FROM storage.buckets
             WHERE id IN ('nfse-documents','accountant-submissions','expense-receipts') AND public) THEN
    RAISE EXCEPTION 'há bucket público entre os 3';
  END IF;

  SELECT count(*) INTO v_n
  FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND policyname IN ('nfse_storage_select','nfse_storage_insert','nfse_storage_update','nfse_storage_delete',
                       'submission_storage_select','submission_storage_insert','submission_storage_delete',
                       'expense_receipts_select','expense_receipts_insert','expense_receipts_delete')
    AND (coalesce(qual,'') || coalesce(with_check,'')) ILIKE '%storage_path_in_user_clinic%';
  IF v_n <> 10 THEN
    RAISE EXCEPTION 'esperava 10 políticas com checagem de clínica, achei %', v_n;
  END IF;

  -- nenhuma política ampla (sem filtro de bucket) em storage.objects
  SELECT count(*) INTO v_n
  FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND (coalesce(qual,'') || coalesce(with_check,'')) NOT ILIKE '%bucket_id%';
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'existem % políticas em storage.objects sem filtro de bucket (mantêm acesso amplo)', v_n;
  END IF;

  -- 2) um usuário real e uma clínica dele; pasta "outra" fora das clínicas dele
  SELECT cu.user_id, cu.clinic_id INTO v_user, v_clinic FROM public.clinic_users cu LIMIT 1;
  IF v_user IS NULL THEN RAISE EXCEPTION 'nenhum clinic_users para testar'; END IF;
  WHILE EXISTS (SELECT 1 FROM public.clinic_users WHERE user_id = v_user AND clinic_id = v_other) LOOP
    v_other := gen_random_uuid();
  END LOOP;

  FOREACH v_bucket IN ARRAY ARRAY['nfse-documents','accountant-submissions','expense-receipts'] LOOP
    -- objetos de teste criados como postgres (desfeitos no ROLLBACK)
    INSERT INTO storage.objects (bucket_id, name)
    VALUES (v_bucket, v_clinic::text || '/__check_propria.xml'),
           (v_bucket, v_other::text  || '/__check_alheia.xml');

    PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    -- vê a própria, não vê a alheia
    SELECT count(*) INTO v_n FROM storage.objects WHERE bucket_id = v_bucket AND name = v_clinic::text || '/__check_propria.xml';
    IF v_n <> 1 THEN RESET ROLE; RAISE EXCEPTION '[%] usuário NÃO vê arquivo da própria clínica', v_bucket; END IF;
    SELECT count(*) INTO v_n FROM storage.objects WHERE bucket_id = v_bucket AND name = v_other::text || '/__check_alheia.xml';
    IF v_n <> 0 THEN RESET ROLE; RAISE EXCEPTION '[%] usuário VÊ arquivo de outra pasta', v_bucket; END IF;

    -- grava na própria pasta (controle positivo: sem isso o bloqueio abaixo não prova nada)
    BEGIN
      INSERT INTO storage.objects (bucket_id, name) VALUES (v_bucket, v_clinic::text || '/__check_ok.xml');
    EXCEPTION WHEN others THEN
      RESET ROLE; RAISE EXCEPTION '[%] usuário NÃO consegue gravar na própria pasta: %', v_bucket, SQLERRM;
    END;

    -- não grava em pasta alheia
    v_blocked := false;
    BEGIN
      INSERT INTO storage.objects (bucket_id, name) VALUES (v_bucket, v_other::text || '/__check_invasao.xml');
    EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
    END;
    IF NOT v_blocked THEN RESET ROLE; RAISE EXCEPTION '[%] usuário conseguiu GRAVAR em pasta alheia', v_bucket; END IF;

    -- não altera arquivo alheio (só nfse-documents tem política de UPDATE; nos outros nenhum UPDATE passa)
    UPDATE storage.objects SET name = name WHERE bucket_id = v_bucket AND name = v_other::text || '/__check_alheia.xml';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> 0 THEN RESET ROLE; RAISE EXCEPTION '[%] usuário conseguiu ALTERAR arquivo alheio', v_bucket; END IF;

    -- não move arquivo próprio para pasta alheia
    IF v_bucket = 'nfse-documents' THEN
      v_blocked := false;
      BEGIN
        UPDATE storage.objects SET name = v_other::text || '/__check_movido.xml'
        WHERE bucket_id = v_bucket AND name = v_clinic::text || '/__check_propria.xml';
      EXCEPTION WHEN insufficient_privilege THEN v_blocked := true;
      END;
      IF NOT v_blocked THEN RESET ROLE; RAISE EXCEPTION '[%] usuário conseguiu MOVER arquivo para pasta alheia', v_bucket; END IF;
    END IF;

    -- não apaga arquivo alheio (se o storage bloquear DELETE direto por trigger, também conta como bloqueado)
    v_n := 0;
    BEGIN
      DELETE FROM storage.objects WHERE bucket_id = v_bucket AND name = v_other::text || '/__check_alheia.xml';
      GET DIAGNOSTICS v_n = ROW_COUNT;
    EXCEPTION WHEN others THEN v_n := 0;
    END;
    IF v_n <> 0 THEN RESET ROLE; RAISE EXCEPTION '[%] usuário conseguiu APAGAR arquivo alheio', v_bucket; END IF;

    -- usuário sem login não vê nada
    RESET ROLE;
    SET LOCAL ROLE anon;
    BEGIN
      SELECT count(*) INTO v_n FROM storage.objects WHERE bucket_id = v_bucket;
    EXCEPTION WHEN insufficient_privilege THEN v_n := 0;  -- sem permissão na tabela = também não vê
    END;
    RESET ROLE;
    IF v_n <> 0 THEN RAISE EXCEPTION '[%] anon vê % arquivos', v_bucket, v_n; END IF;
  END LOOP;
END $$;

-- ROLLBACK antes do SELECT: o SQL Editor mostra só o resultado do último comando.
-- Se o DO acima falhar, nada depois dele roda e o erro aparece na tela.
ROLLBACK;

SELECT 'storage check OK' AS resultado;
