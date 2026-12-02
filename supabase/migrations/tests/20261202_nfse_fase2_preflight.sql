-- ============================================================
-- PRÉ-VOO de 20261202_nfse_fase2.sql — rodar no SQL Editor de prod ANTES
-- de aplicar. Só leitura. O SQL Editor mostra só o último resultado: o
-- SELECT-resumo do final. Esperado:
--
--   duplicatas_ativas = 0
--     pagamentos (financial_transaction_id + ambiente) com mais de uma nota
--     ativa (processing/pending_check/queued/issued). Se > 0 a migration
--     ABORTA: rode sozinho o SELECT comentado logo abaixo, que lista as
--     duplicatas, e decida caso a caso (nada é apagado automaticamente).
--   externas_ativas
--     marcações externas reais (produção, issued_externally, issued ou
--     substituted). Referência (~600). Bloqueiam a emissão pelo app.
--   externas_com_ft
--     quantas dessas têm financial_transaction_id (o normal é ligar por
--     orçamento + dente, sem pagamento). Só referência.
--   pagamentos_com_externa_e_manual
--     receitas que têm marcação externa (por pagamento ou orçamento + dente)
--     E também uma nota de produção não-externa (upload) ligada ao pagamento.
--     Possível duplicidade antiga a conferir com o usuário; não bloqueia.
--   notas_por_status_env (json)
--     contagem por ambiente/status. Esperado: sem queued/withdrawn.
--   triggers_delete_ft (json)
--     triggers de DELETE em financial_transactions já existentes. Esperado:
--     sem trg_nfse_block_payment_delete; anote os demais (ex.: auditoria).
--   pagamentos_orcamento_sem_dente (json) — ajuda a escolher a data de corte
--     receitas ligadas a orçamento (related_entity_id) mas SEM tooth_index
--     (legado). Para elas a única ligação com a marcação externa é o
--     fallback pela descrição ("Dente 36" no texto), que pode falhar.
--       qtd / ultima_data: todas essas receitas (exceto crédito do paciente);
--       casadas_so_por_descricao / ultima_data_casada: as que hoje só são
--         reconhecidas como "com nota" pelo fallback da descrição.
--     Escolha app_emission_start_date DEPOIS de ultima_data: aí nenhum
--     pagamento desse tipo pode ser emitido pelo app (corte bloqueia).
--   def_reserve_dps_md5
--     md5 da definição atual de nfse_reserve_dps (assinatura da fase 1).
--     Deve existir uma única função; NULL = fase 1 não aplicada → NÃO
--     aplique. Compare com o md5 do texto da fase 1 (rollback desta fase
--     recria exatamente ele).
-- ============================================================

-- Lista das duplicatas (rode SOZINHO se duplicatas_ativas > 0):
-- SELECT n.financial_transaction_id,
--        n.environment,
--        array_agg(n.id ORDER BY n.created_at) AS ids,
--        array_agg(n.invoice_number ORDER BY n.created_at) AS invoice_numbers,
--        array_agg(n.issued_externally ORDER BY n.created_at) AS issued_externally
-- FROM public.nfse_documents n
-- WHERE n.financial_transaction_id IS NOT NULL
--   AND n.status IN ('processing', 'pending_check', 'queued', 'issued')
-- GROUP BY n.financial_transaction_id, n.environment
-- HAVING count(*) > 1
-- ORDER BY 1, 2;

SELECT
  (SELECT count(*)
     FROM (SELECT 1
             FROM public.nfse_documents n
            WHERE n.financial_transaction_id IS NOT NULL
              AND n.status IN ('processing', 'pending_check', 'queued', 'issued')
            GROUP BY n.financial_transaction_id, n.environment
           HAVING count(*) > 1) d
  ) AS duplicatas_ativas,

  (SELECT count(*)
     FROM public.nfse_documents n
    WHERE n.environment = 'production'
      AND n.issued_externally
      AND n.status IN ('issued', 'substituted')
  ) AS externas_ativas,

  (SELECT count(*)
     FROM public.nfse_documents n
    WHERE n.environment = 'production'
      AND n.issued_externally
      AND n.status IN ('issued', 'substituted')
      AND n.financial_transaction_id IS NOT NULL
  ) AS externas_com_ft,

  (SELECT count(*)
     FROM public.financial_transactions ft
    WHERE ft.type = 'income'
      AND EXISTS (
        SELECT 1 FROM public.nfse_documents e
        WHERE e.clinic_id = ft.clinic_id
          AND e.environment = 'production'
          AND e.issued_externally
          AND e.status IN ('issued', 'substituted')
          AND (e.financial_transaction_id = ft.id
               OR (e.budget_id = ft.related_entity_id
                   AND e.tooth_index IS NOT NULL AND ft.tooth_index IS NOT NULL
                   AND e.tooth_index = ft.tooth_index))
      )
      AND EXISTS (
        SELECT 1 FROM public.nfse_documents m
        WHERE m.financial_transaction_id = ft.id
          AND m.environment = 'production'
          AND NOT m.issued_externally
          AND m.status IN ('issued', 'substituted')
      )
  ) AS pagamentos_com_externa_e_manual,

  (SELECT COALESCE(json_agg(json_build_object('environment', s.environment, 'status', s.status, 'rows', s.rows)
                            ORDER BY s.environment, s.status), '[]'::json)
     FROM (SELECT n.environment, n.status, count(*) AS rows
             FROM public.nfse_documents n
            GROUP BY n.environment, n.status) s
  ) AS notas_por_status_env,

  (SELECT COALESCE(json_agg(json_build_object('trigger', t.tgname,
                                              'function', t.tgfoid::regprocedure::text,
                                              'enabled', t.tgenabled)
                            ORDER BY t.tgname), '[]'::json)
     FROM pg_trigger t
    WHERE t.tgrelid = 'public.financial_transactions'::regclass
      AND NOT t.tgisinternal
      AND (t.tgtype & 8) <> 0           -- TRIGGER_TYPE_DELETE
  ) AS triggers_delete_ft,

  (SELECT json_build_object(
            'qtd', count(*),
            'ultima_data', max(ft.date),
            'casadas_so_por_descricao', count(*) FILTER (WHERE x.casada),
            'ultima_data_casada', max(ft.date) FILTER (WHERE x.casada))
     FROM public.financial_transactions ft
     CROSS JOIN LATERAL (
       SELECT EXISTS (
         SELECT 1 FROM public.nfse_documents n
         WHERE n.clinic_id = ft.clinic_id
           AND n.environment = 'production'
           AND n.status IN ('issued', 'substituted')
           AND n.issued_externally = true
           AND n.service_description IS NOT NULL
           AND n.budget_id = ft.related_entity_id
           AND ft.description LIKE '%' || split_part(n.service_description, ' - ', 2) || '%'
           AND n.financial_transaction_id IS DISTINCT FROM ft.id
       ) AS casada
     ) x
    WHERE ft.type = 'income'
      AND ft.category IS DISTINCT FROM 'Crédito do Paciente'
      AND ft.related_entity_id IS NOT NULL
      AND ft.tooth_index IS NULL
  ) AS pagamentos_orcamento_sem_dente,

  (SELECT CASE WHEN count(*) = 1 THEN md5(min(pg_get_functiondef(p.oid)))
               WHEN count(*) > 1 THEN 'MAIS DE UMA: ' || string_agg(p.oid::regprocedure::text, ' | ')
          END
     FROM pg_proc p
     JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public' AND p.proname = 'nfse_reserve_dps'
  ) AS def_reserve_dps_md5;
