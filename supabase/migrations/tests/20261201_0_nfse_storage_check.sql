-- =====================================================================
-- VERIFICAÇÃO — rodar no SQL Editor DEPOIS de aplicar
-- 20261201_0_nfse_storage_clinic_scope.sql. Tudo dentro de uma transação
-- desfeita no final (ROLLBACK): não deixa nada gravado.
-- Termina com "NFS-e storage check OK" ou com uma exceção explicando a falha.
-- =====================================================================
BEGIN;

DO $$
DECLARE
  v_user   uuid;
  v_clinic uuid;
  v_other  uuid := gen_random_uuid();   -- pasta que não é de clínica do usuário
  v_seen   int;
  v_policy int;
BEGIN
  -- 1) bucket privado
  IF EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'nfse-documents' AND public) THEN
    RAISE EXCEPTION 'bucket nfse-documents está público';
  END IF;

  -- 2) as 4 políticas agora usam a função de clínica
  SELECT count(*) INTO v_policy
  FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND policyname IN ('nfse_storage_select','nfse_storage_insert','nfse_storage_update','nfse_storage_delete')
    AND (coalesce(qual,'') || coalesce(with_check,'')) ILIKE '%nfse_storage_path_in_user_clinic%';
  IF v_policy <> 4 THEN
    RAISE EXCEPTION 'esperava 4 políticas com checagem de clínica, achei %', v_policy;
  END IF;

  -- 3) um usuário real e uma clínica dele
  SELECT cu.user_id, cu.clinic_id INTO v_user, v_clinic
  FROM public.clinic_users cu
  LIMIT 1;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'nenhum clinic_users para testar';
  END IF;

  -- garante que a pasta "outra" não é de nenhuma clínica do usuário
  WHILE EXISTS (SELECT 1 FROM public.clinic_users WHERE user_id = v_user AND clinic_id = v_other) LOOP
    v_other := gen_random_uuid();
  END LOOP;

  -- 4) dois objetos de teste (desfeitos no ROLLBACK)
  INSERT INTO storage.objects (bucket_id, name)
  VALUES ('nfse-documents', v_clinic::text || '/__check_propria.xml'),
         ('nfse-documents', v_other::text  || '/__check_alheia.xml');

  -- 5) como esse usuário, só a própria pasta é visível
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  SELECT count(*) INTO v_seen FROM storage.objects
  WHERE bucket_id = 'nfse-documents' AND name = v_clinic::text || '/__check_propria.xml';
  IF v_seen <> 1 THEN
    RESET ROLE;
    RAISE EXCEPTION 'usuário NÃO vê arquivo da própria clínica (viu %)', v_seen;
  END IF;

  SELECT count(*) INTO v_seen FROM storage.objects
  WHERE bucket_id = 'nfse-documents' AND name = v_other::text || '/__check_alheia.xml';
  IF v_seen <> 0 THEN
    RESET ROLE;
    RAISE EXCEPTION 'usuário VÊ arquivo de outra pasta — política não está protegendo';
  END IF;

  -- 6) não consegue gravar em pasta alheia
  BEGIN
    INSERT INTO storage.objects (bucket_id, name)
    VALUES ('nfse-documents', v_other::text || '/__check_invasao.xml');
    RESET ROLE;
    RAISE EXCEPTION 'usuário conseguiu GRAVAR em pasta alheia';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- esperado: bloqueado pela política
  END;

  RESET ROLE;
  RAISE NOTICE 'NFS-e storage check OK';
END $$;

ROLLBACK;
