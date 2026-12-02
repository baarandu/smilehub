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
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e valor zero check OK' AS resultado;
