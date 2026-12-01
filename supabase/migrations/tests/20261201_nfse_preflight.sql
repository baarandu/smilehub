-- ============================================================
-- PRÉ-VOO de 20261201_nfse_issuers.sql — rodar no SQL Editor de prod ANTES
-- de aplicar. Só leitura (SELECTs). Rode cada bloco e compare:
--
-- A) Definição atual das funções que a migration recria
--    (get_payments_without_nfse, get_accountant_checklist,
--    get_nfse_report_by_dentist). Compare o texto com a cópia "anterior"
--    em supabase/migrations/rollback/20261201_nfse_issuers_down.sql.
--    A migration parte dessa versão do repo; se prod estiver diferente
--    (ex.: outra versão do checklist ainda ativa, flag 'debug_v2'/'v3_sync'
--    no retorno, filtro diferente), NÃO aplique — avise para ajustar.
--    Deve haver exatamente 1 linha por função (sem overloads extras).
--
-- B) Propriedades de cada função: prosecdef (esperado true = SECURITY
--    DEFINER), proconfig (esperado {search_path=public}) e grants de
--    EXECUTE (o repo só faz GRANT EXECUTE ... TO authenticated; no Supabase
--    é comum aparecerem também PUBLIC/anon/service_role/postgres pelos
--    privilégios padrão). A migration repete o GRANT a authenticated e o
--    CREATE OR REPLACE mantém os demais grants como estão; anote a lista para
--    comparar depois de aplicar (rode este bloco de novo).
--
-- C) Outras funções/views que leem nfse_documents em prod e que NÃO estão
--    na lista acima. Esperado: só as 3 funções acima. Qualquer outra =
--    consumidor fora do repo que também precisaria do filtro
--    environment='production' — avise antes de aplicar.
--
-- D) Constraints de nfse_documents. Esperado: o CHECK de status chamado
--    nfse_documents_status_check com
--    CHECK (status = ANY (ARRAY['issued','canceled','substituted'])).
--    Se o nome for outro, a migration NÃO o remove (ela faz DROP pelo nome
--    nfse_documents_status_check) e os status novos seriam recusados — avise.
--
-- E) Índices de nfse_documents. Esperado: idx_nfse_invoice_number_per_clinic
--    = UNIQUE (clinic_id, invoice_number) WHERE status <> 'substituted'
--    (a migration troca por um com environment).
--
-- F) Contagem por status. Esperado: só issued / canceled / substituted.
--    "Tem nota" passa de status != 'canceled' para status IN
--    ('issued','substituted') + environment='production' — idêntico enquanto
--    não houver outros status. Se aparecer outro status, avise.
--
-- G) Objetos que a migration cria ainda não existem; helpers existem.
--    Esperado: as 4 tabelas novas e nfse_reserve_dps = NULL / colunas novas
--    ausentes; user_is_clinic_member, user_is_clinic_owner_or_admin e
--    handle_updated_at presentes.
-- ============================================================

-- A) definição atual
SELECT p.oid::regprocedure AS function, pg_get_functiondef(p.oid) AS definition
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('get_payments_without_nfse', 'get_accountant_checklist', 'get_nfse_report_by_dentist')
ORDER BY 1;

-- B) security definer, search_path e grants de EXECUTE
SELECT
  p.oid::regprocedure AS function,
  p.prosecdef AS security_definer,
  p.proconfig AS config,
  pg_get_userbyid(p.proowner) AS owner,
  p.proacl AS raw_acl,
  (
    SELECT string_agg(
      CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, ', '
      ORDER BY 1)
    FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE a.privilege_type = 'EXECUTE'
  ) AS execute_grantees
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('get_payments_without_nfse', 'get_accountant_checklist', 'get_nfse_report_by_dentist')
ORDER BY 1;

-- C) outras funções/views que citam nfse_documents
SELECT 'function' AS kind, p.oid::regprocedure::text AS name
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND p.prosrc ILIKE '%nfse_documents%'
UNION ALL
SELECT 'view', schemaname || '.' || viewname
FROM pg_views
WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  AND definition ILIKE '%nfse_documents%'
UNION ALL
SELECT 'matview', schemaname || '.' || matviewname
FROM pg_matviews
WHERE definition ILIKE '%nfse_documents%'
ORDER BY 1, 2;

-- D) constraints de nfse_documents
SELECT conname, contype, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.nfse_documents'::regclass
ORDER BY contype, conname;

-- E) índices de nfse_documents
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public' AND tablename = 'nfse_documents'
ORDER BY indexname;

-- F) notas por status (e por issued_externally, para referência)
SELECT status, issued_externally, count(*) AS rows
FROM public.nfse_documents
GROUP BY status, issued_externally
ORDER BY status, issued_externally;

-- G) objetos novos ausentes / helpers presentes
SELECT
  to_regclass('public.nfse_issuers') AS nfse_issuers,
  to_regclass('public.nfse_issuer_credentials') AS nfse_issuer_credentials,
  to_regclass('public.nfse_cert_attempts') AS nfse_cert_attempts,
  to_regclass('public.nfse_dps_sequences') AS nfse_dps_sequences,
  to_regprocedure('public.nfse_reserve_dps(uuid,text,uuid,text,text,text,text)') AS nfse_reserve_dps,
  to_regprocedure('public.user_is_clinic_member(uuid,uuid)') AS user_is_clinic_member,
  to_regprocedure('public.user_is_clinic_owner_or_admin(uuid)') AS user_is_clinic_owner_or_admin,
  to_regprocedure('public.handle_updated_at()') AS handle_updated_at,
  (SELECT string_agg(column_name, ', ')
     FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'nfse_documents'
      AND column_name IN ('issuer_id','environment','dps_id','dps_number','access_key',
                          'taker_name','taker_document','rejection_code','rejection_message',
                          'last_attempt_at')) AS new_columns_already_present;
