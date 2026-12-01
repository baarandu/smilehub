-- =====================================================================
-- VERIFICAÇÃO — rodar no SQL Editor depois de 20261201_1_rpc_clinic_check.sql.
-- Transação desfeita no final (ROLLBACK). Resultado esperado: uma linha
-- "rpc check OK". Qualquer falha aparece como ERRO.
-- =====================================================================
BEGIN;

DO $$
DECLARE
  v_member  uuid;
  v_clinic  uuid;
  v_other   uuid;
  v_n       int;
  f         text;
BEGIN
  -- 1) sem acesso anônimo
  FOREACH f IN ARRAY ARRAY[
    'public.get_payments_without_nfse(uuid,integer,integer)',
    'public.get_nfse_report_by_dentist(uuid,integer,integer)',
    'public.get_accountant_checklist(uuid,integer,integer)'] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'anon ainda pode executar %', f;
    END IF;
    IF NOT has_function_privilege('authenticated', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticated perdeu acesso a % (o app quebraria)', f;
    END IF;
  END LOOP;

  -- 2) um membro real e uma clínica da qual ele NÃO é membro
  SELECT cu.user_id, cu.clinic_id INTO v_member, v_clinic FROM public.clinic_users cu LIMIT 1;
  SELECT c.id INTO v_other FROM public.clinics c
  WHERE NOT EXISTS (SELECT 1 FROM public.clinic_users cu WHERE cu.clinic_id = c.id AND cu.user_id = v_member)
  LIMIT 1;
  IF v_member IS NULL OR v_other IS NULL THEN
    RAISE EXCEPTION 'não achei membro e clínica alheia para testar';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_member::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_member, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;

  -- 3) clínica alheia: nada volta
  SELECT count(*) INTO v_n FROM public.get_nfse_report_by_dentist(v_other, extract(year from now())::int, NULL);
  IF v_n <> 0 THEN RESET ROLE; RAISE EXCEPTION 'relatório por dentista devolveu % linhas de clínica alheia', v_n; END IF;

  FOR v_n IN 1..12 LOOP
    IF EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_other, extract(year from now())::int, v_n)) THEN
      RESET ROLE; RAISE EXCEPTION 'pagamentos sem NFS-e devolveu linhas de clínica alheia (mês %)', v_n;
    END IF;
  END LOOP;

  -- 4) própria clínica: a chamada funciona (pode vir vazia se não houver dados)
  PERFORM * FROM public.get_nfse_report_by_dentist(v_clinic, extract(year from now())::int, NULL);
  PERFORM * FROM public.get_payments_without_nfse(v_clinic, extract(year from now())::int, extract(month from now())::int);

  RESET ROLE;
END $$;

ROLLBACK;

SELECT 'rpc check OK' AS resultado;
