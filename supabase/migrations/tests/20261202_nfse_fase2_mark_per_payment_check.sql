-- ============================================================
-- Verificação de 20261202_nfse_fase2_mark_per_payment.sql (rodar no SQL Editor
-- de prod DEPOIS de aplicar a migration).
--
-- Regras (Task 7b + R12, decisões do usuário de 02/12/2026):
--   * marcação "emitida fora do sistema" COM pagamento cobre só aquele
--     pagamento (lista "sem NFS-e", checklist e bloqueio external_note);
--   * marcação antiga (sem pagamento) cobre o dente inteiro só para
--     pagamento ANTES do corte do emissor; do corte em diante vale só o
--     vínculo por pagamento; sem corte, igual a antes;
--   * marcação externa e nota do app nunca convivem como notas fiscais no
--     mesmo pagamento (produção: índice "uma ativa por pagamento"; fase 2,
--     emissões em teste: bloqueio external_note).
--
-- Tudo roda dentro de BEGIN … ROLLBACK: nada fica gravado (inclusive a chave
-- de produção ligada no item 5). Termina com a linha
-- 'NFS-e marcação por pagamento check OK' ou para no primeiro RAISE EXCEPTION.
-- Rodado ANTES da migration, falha no item 1.
--
-- Fixtures: clínica real com membro e orçamento; emissor da clínica
-- reaproveitado (ou criado) com corte em 2021-06-15; pagamentos fictícios de
-- jun–ago/2021 com clinic_id explícito e dentes fictícios (990301/990302).
-- Os checks da fase 2, dos bloqueios e do crédito continuam valendo.
-- ============================================================

BEGIN;

DO $check$
DECLARE
  v_clinic uuid;
  v_user uuid;
  v_patient uuid;
  v_budget uuid;
  v_issuer uuid;
  v_doc_type text;
  v_doc text;
  v_city text;
  v_i1 uuid; v_i2 uuid; v_i3 uuid; v_i4 uuid; v_i5 uuid;
  v_l_before uuid; v_l_after uuid;
  v_r record;
  v_blocks text[];
  v_err text;
  v_state text;
  v_list uuid[];
  v_cnt int;
  v_cnt_before int;
  v_chk int;
  v_seq_before bigint;
  v_seq_after bigint;
  v_m int;
  v_cutoff constant date := DATE '2021-06-15';
  c_tooth constant int := 990301;
  c_legacy_tooth constant int := 990302;
BEGIN
  IF to_regprocedure('public.nfse_payment_blocks_for_issuer(uuid,uuid,text)') IS NULL
     OR position('financial_transaction_id IS NOT NULL' IN
                 pg_get_functiondef('public.get_payments_without_nfse(uuid,integer,integer)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'FALHA 0: migration 20261202_nfse_fase2_mark_per_payment.sql não aplicada';
  END IF;

  -- ----------------------------------------------------------
  -- Fixtures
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
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SELECT id INTO v_issuer FROM public.nfse_issuers WHERE clinic_id = v_clinic AND kind = 'account';
  IF v_issuer IS NULL THEN
    INSERT INTO public.nfse_issuers (clinic_id, document_type, document, person_kind,
                                     legal_name, city_ibge_code, municipal_registration, tax_regime)
    VALUES (v_clinic, 'cnpj', '11222333000181', 'pj', 'CHECK 7B LTDA', '3106200', '123', 'simples')
    RETURNING id INTO v_issuer;
  END IF;
  UPDATE public.nfse_issuers SET city_ibge_code = COALESCE(city_ibge_code, '3106200') WHERE id = v_issuer;
  UPDATE public.nfse_issuers SET status = 'verified', app_emission_start_date = v_cutoff WHERE id = v_issuer;
  SELECT document_type, document, city_ibge_code INTO v_doc_type, v_doc, v_city
  FROM public.nfse_issuers WHERE id = v_issuer;

  -- dente com 3 parcelas, todas depois do corte (jun, jul, ago/2021)
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-20', 10, 'Canal (PIX) - CHECK7B (1/3)', v_patient, v_budget, c_tooth)
  RETURNING id INTO v_i1;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-07-20', 10, 'Canal (PIX) - CHECK7B (2/3)', v_patient, v_budget, c_tooth)
  RETURNING id INTO v_i2;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-08-20', 10, 'Canal (PIX) - CHECK7B (3/3)', v_patient, v_budget, c_tooth)
  RETURNING id INTO v_i3;
  -- pagamentos avulsos para os casos de produção/teste
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-21', 10, 'CHECK7B avulso 4', v_patient)
  RETURNING id INTO v_i4;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-22', 10, 'CHECK7B avulso 5', v_patient)
  RETURNING id INTO v_i5;
  -- dente com marcação antiga: uma parcela antes do corte e uma depois
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-01', 10, 'Coroa (PIX) - CHECK7B antigo (1/2)', v_patient, v_budget, c_legacy_tooth)
  RETURNING id INTO v_l_before;
  INSERT INTO public.financial_transactions (clinic_id, type, category, date, amount, description, patient_id,
                                             related_entity_id, tooth_index)
  VALUES (v_clinic, 'income', 'Tratamento', DATE '2021-06-25', 10, 'Coroa (PIX) - CHECK7B antigo (2/2)', v_patient, v_budget, c_legacy_tooth)
  RETURNING id INTO v_l_after;

  -- ----------------------------------------------------------
  -- 1) Marcação por pagamento na parcela 2: só ela sai da lista
  --    (gravada como o app grava: pagamento + orçamento + dente)
  -- ----------------------------------------------------------
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, service_description,
                                     status, issued_externally)
  VALUES (v_clinic, v_patient, v_i2, v_budget, c_tooth, 'CHECK7B-EXT-I2', DATE '2021-07-20', 10,
          'Canal - CHECK7B', 'issued', true);

  SELECT array_agg(transaction_id) INTO v_list FROM (
    SELECT transaction_id FROM public.get_payments_without_nfse(v_clinic, 2021, 6)
    UNION ALL SELECT transaction_id FROM public.get_payments_without_nfse(v_clinic, 2021, 7)
    UNION ALL SELECT transaction_id FROM public.get_payments_without_nfse(v_clinic, 2021, 8)) x;
  IF v_list IS NULL OR NOT (v_i1 = ANY (v_list)) OR NOT (v_i3 = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 1: marcar a parcela 2 tirou a parcela 1 ou 3 da lista "sem NFS-e"';
  END IF;
  IF v_i2 = ANY (v_list) THEN
    RAISE EXCEPTION 'FALHA 1: parcela 2 marcada continua na lista';
  END IF;
  IF cardinality(public.nfse_payment_blocks(v_i1, 'test')) <> 0
     OR cardinality(public.nfse_payment_blocks(v_i3, 'test')) <> 0 THEN
    RAISE EXCEPTION 'FALHA 1: parcela 1/3 bloqueada pela marcação da 2 (% / %)',
      public.nfse_payment_blocks(v_i1, 'test'), public.nfse_payment_blocks(v_i3, 'test');
  END IF;
  -- checklist conta igual à lista, mês a mês
  FOR v_m IN 6..8 LOOP
    SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, v_m);
    v_chk := (public.get_accountant_checklist(v_clinic, 2021, v_m) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
    IF v_chk IS DISTINCT FROM v_cnt THEN
      RAISE EXCEPTION 'FALHA 1: checklist conta % pendências e a lista tem % (%/2021)', v_chk, v_cnt, v_m;
    END IF;
  END LOOP;

  -- 1a) reservar a parcela 2 (marcada): NFSE_EXTERNAL_NOTE, sequência parada
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_before;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'test', v_i2, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_EXTERNAL_NOTE%' THEN
    RAISE EXCEPTION 'FALHA 1a: parcela marcada deveria dar NFSE_EXTERNAL_NOTE, veio %', COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'test' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA 1a: reserva recusada consumiu número (% → %)', v_seq_before, v_seq_after;
  END IF;

  -- 1b) emitir a parcela 3 (reserva de teste OK); parcela 1 continua livre
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_i3, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true OR v_r.document_id IS NULL THEN
    RAISE EXCEPTION 'FALHA 1b: reserva da parcela 3 não criou nota (%)', row_to_json(v_r);
  END IF;
  IF cardinality(public.nfse_payment_blocks(v_i1, 'test')) <> 0 THEN
    RAISE EXCEPTION 'FALHA 1b: parcela 1 bloqueada: %', public.nfse_payment_blocks(v_i1, 'test');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, 2021, 6) g WHERE g.transaction_id = v_i1) THEN
    RAISE EXCEPTION 'FALHA 1b: parcela 1 saiu da lista';
  END IF;

  -- ----------------------------------------------------------
  -- 2) Marcação antiga (sem pagamento) e o corte (R12)
  -- ----------------------------------------------------------
  SELECT count(*) INTO v_cnt_before FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  INSERT INTO public.nfse_documents (clinic_id, patient_id, budget_id, tooth_index, invoice_number,
                                     issue_date, service_value, service_description, status, issued_externally)
  VALUES (v_clinic, v_patient, v_budget, c_legacy_tooth, 'CHECK7B-EXT-ANTIGA', DATE '2021-06-01', 10,
          'Coroa - CHECK7B antigo', 'issued', true);
  SELECT array_agg(transaction_id), count(*) INTO v_list, v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  -- parcela antes do corte: coberta (como antes), bloqueada
  IF v_l_before = ANY (v_list) THEN
    RAISE EXCEPTION 'FALHA 2: parcela antes do corte com marcação antiga apareceu na lista';
  END IF;
  v_blocks := public.nfse_payment_blocks(v_l_before, 'test');
  IF NOT ('external_note' = ANY (v_blocks)) THEN
    RAISE EXCEPTION 'FALHA 2: parcela antes do corte com marcação antiga sem external_note: %', v_blocks;
  END IF;
  -- parcela depois do corte: na lista, sem bloqueio, reserva OK
  IF NOT (v_l_after = ANY (v_list)) THEN
    RAISE EXCEPTION 'FALHA 2 (R12): parcela depois do corte engolida pela marcação antiga do dente';
  END IF;
  IF v_cnt <> v_cnt_before - 1 THEN
    RAISE EXCEPTION 'FALHA 2: marcação antiga deveria tirar só 1 pagamento da lista (% → %)', v_cnt_before, v_cnt;
  END IF;
  v_blocks := public.nfse_payment_blocks(v_l_after, 'test');
  IF cardinality(v_blocks) <> 0 THEN
    RAISE EXCEPTION 'FALHA 2 (R12): parcela depois do corte bloqueada: %', v_blocks;
  END IF;
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
  IF v_chk IS DISTINCT FROM v_cnt THEN
    RAISE EXCEPTION 'FALHA 2: checklist conta % pendências e a lista tem %', v_chk, v_cnt;
  END IF;
  -- cada nota conta uma vez: a antiga conta 1 em jun/2021 (as outras deste
  -- mês, se houver, são de dados reais e não mudam)
  SELECT count(*) INTO v_cnt_before FROM public.nfse_documents
  WHERE clinic_id = v_clinic AND environment = 'production' AND status = 'issued'
    AND issue_date BETWEEN DATE '2021-06-01' AND DATE '2021-06-30';
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'count')::int;
  IF v_chk IS DISTINCT FROM v_cnt_before THEN
    RAISE EXCEPTION 'FALHA 2: checklist conta % notas em jun/2021, existem %', v_chk, v_cnt_before;
  END IF;
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_l_after, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FALHA 2 (R12): reserva da parcela depois do corte recusada (%)', row_to_json(v_r);
  END IF;
  -- nota de teste não conta: continua pendente até ter a própria nota/marcação
  IF NOT EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, 2021, 6) g WHERE g.transaction_id = v_l_after) THEN
    RAISE EXCEPTION 'FALHA 2: nota de teste tirou a parcela depois do corte da lista';
  END IF;
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                     invoice_number, issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_l_after, v_budget, c_legacy_tooth, 'CHECK7B-EXT-LAFTER', DATE '2021-06-25', 10,
          'issued', true);
  IF EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, 2021, 6) g WHERE g.transaction_id = v_l_after) THEN
    RAISE EXCEPTION 'FALHA 2: parcela depois do corte com a própria marcação continua na lista';
  END IF;
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'count')::int;
  IF v_chk IS DISTINCT FROM v_cnt_before + 1 THEN
    RAISE EXCEPTION 'FALHA 2: checklist deveria contar % notas (antiga + nova), veio %', v_cnt_before + 1, v_chk;
  END IF;

  -- 3) sem corte: vínculo amplo igual a antes (a parcela depois do "corte"
  --    volta a ser coberta pela marcação antiga). Remove antes a marcação
  --    própria da parcela, para ver só o efeito da antiga.
  DELETE FROM public.nfse_documents WHERE clinic_id = v_clinic AND invoice_number = 'CHECK7B-EXT-LAFTER';
  UPDATE public.nfse_issuers SET app_emission_start_date = NULL WHERE id = v_issuer;
  IF EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, 2021, 6) g
             WHERE g.transaction_id IN (v_l_before, v_l_after)) THEN
    RAISE EXCEPTION 'FALHA 3: sem corte, a marcação antiga deixou de cobrir o dente inteiro';
  END IF;
  -- e a marcação por pagamento continua cobrindo só o próprio pagamento
  IF NOT EXISTS (SELECT 1 FROM public.get_payments_without_nfse(v_clinic, 2021, 6) g WHERE g.transaction_id = v_i1) THEN
    RAISE EXCEPTION 'FALHA 3: sem corte, a parcela 1 sumiu pela marcação da parcela 2';
  END IF;
  SELECT count(*) INTO v_cnt FROM public.get_payments_without_nfse(v_clinic, 2021, 6);
  v_chk := (public.get_accountant_checklist(v_clinic, 2021, 6) -> 'items' -> 'nfse' ->> 'payments_without_nfse')::int;
  IF v_chk IS DISTINCT FROM v_cnt THEN
    RAISE EXCEPTION 'FALHA 3: checklist conta % pendências e a lista tem % (sem corte)', v_chk, v_cnt;
  END IF;
  UPDATE public.nfse_issuers SET app_emission_start_date = v_cutoff WHERE id = v_issuer;

  -- ----------------------------------------------------------
  -- 4) Em TESTE, marcar fora do sistema depois de uma nota de teste do app no
  --    mesmo pagamento é permitido: nota de teste (produção restrita) não tem
  --    validade fiscal, então não há duas notas fiscais no pagamento. O índice
  --    é por (pagamento, ambiente) e a marcação é 'production'.
  -- ----------------------------------------------------------
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'test', v_i5, v_city, v_doc_type, v_doc, '1', current_date);
  IF v_r.created IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FALHA 4: reserva de teste do pagamento 5 recusada (%)', row_to_json(v_r);
  END IF;
  v_state := NULL;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, invoice_number,
                                       issue_date, service_value, status, issued_externally)
    VALUES (v_clinic, v_patient, v_i5, 'CHECK7B-EXT-I5', DATE '2021-06-22', 10, 'issued', true);
  EXCEPTION WHEN OTHERS THEN v_state := SQLSTATE || ' ' || SQLERRM;
  END;
  IF v_state IS NOT NULL THEN
    RAISE EXCEPTION 'FALHA 4: marcação externa depois de nota de TESTE foi recusada: %', v_state;
  END IF;

  -- ----------------------------------------------------------
  -- 5) Produção simulada (chave ligada só dentro desta transação, que termina
  --    em ROLLBACK): marcação externa e nota do app não convivem no pagamento
  -- ----------------------------------------------------------
  UPDATE public.nfse_runtime_flags SET enabled = true WHERE key = 'production_emission';
  IF NOT FOUND THEN
    INSERT INTO public.nfse_runtime_flags (key, enabled) VALUES ('production_emission', true);
  END IF;
  UPDATE public.nfse_issuers SET status = 'production' WHERE id = v_issuer;

  -- 5a) nota ativa de produção do app na parcela 3 → marcar a parcela 3 dá unique_violation
  SELECT * INTO v_r FROM public.nfse_reserve_dps(v_issuer, 'production', v_i3, v_city, v_doc_type, v_doc, '1',
                                                 current_date);
  IF v_r.created IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FALHA 5a: reserva de produção da parcela 3 não criou nota (%)', row_to_json(v_r);
  END IF;
  v_state := NULL;
  BEGIN
    INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, budget_id, tooth_index,
                                       invoice_number, issue_date, service_value, status, issued_externally)
    VALUES (v_clinic, v_patient, v_i3, v_budget, c_tooth, 'CHECK7B-EXT-I3', DATE '2021-08-20', 10, 'issued', true);
  EXCEPTION WHEN unique_violation THEN v_state := '23505';
  END;
  IF v_state IS DISTINCT FROM '23505' THEN
    RAISE EXCEPTION 'FALHA 5a: marcação externa sobre nota de produção do app — esperado unique_violation, veio %',
      COALESCE(v_state, 'sucesso');
  END IF;

  -- 5b) marcação na parcela avulsa 4 → reserva de produção dela recusada, sem consumir número
  INSERT INTO public.nfse_documents (clinic_id, patient_id, financial_transaction_id, invoice_number,
                                     issue_date, service_value, status, issued_externally)
  VALUES (v_clinic, v_patient, v_i4, 'CHECK7B-EXT-I4', DATE '2021-06-21', 10, 'issued', true);
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_before;
  v_err := NULL;
  BEGIN
    PERFORM public.nfse_reserve_dps(v_issuer, 'production', v_i4, v_city, v_doc_type, v_doc, '1', current_date);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM;
  END;
  IF v_err IS NULL OR v_err NOT LIKE 'NFSE_EXTERNAL_NOTE%' THEN
    RAISE EXCEPTION 'FALHA 5b: reserva de produção sobre marcação externa — esperado NFSE_EXTERNAL_NOTE, veio %',
      COALESCE(v_err, 'sucesso');
  END IF;
  SELECT COALESCE((SELECT last_number FROM public.nfse_dps_sequences
                   WHERE document_type = v_doc_type AND document = v_doc
                     AND environment = 'production' AND series = '00001'), 0) INTO v_seq_after;
  IF v_seq_after <> v_seq_before THEN
    RAISE EXCEPTION 'FALHA 5b: reserva recusada consumiu número de produção (% → %)', v_seq_before, v_seq_after;
  END IF;
END
$check$;

ROLLBACK;

-- Linha visível no SQL Editor (que não mostra RAISE NOTICE). Se o bloco acima
-- falhar, nada depois dele roda e o erro "FALHA …" aparece na tela.
SELECT 'NFS-e marcação por pagamento check OK' AS resultado;
