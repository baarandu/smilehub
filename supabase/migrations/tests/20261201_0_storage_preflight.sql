-- =====================================================================
-- PREFLIGHT (somente leitura) — rodar no SQL Editor de PRODUÇÃO ANTES de
-- 20261201_0_storage_clinic_scope.sql. Não altera nada.
-- Correção 1: nfse-documents, accountant-submissions, expense-receipts
-- (ler/gravar/apagar) e clinic-logos, clinic-assets (gravar/alterar/apagar).
--
-- Rode bloco por bloco e confira:
--  A) public deve ser false nos 3. Se algum vier TRUE, o bucket está
--     público (qualquer pessoa com o link baixa sem login) — avisar.
--  B) Políticas atuais desses buckets. A migration substitui exatamente:
--     nfse_storage_select/insert/update/delete,
--     submission_storage_select/insert/delete,
--     expense_receipts_select/insert/delete.
--     Se aparecer OUTRA política para esses buckets, parar e avisar.
--  C) Políticas de storage.objects SEM filtro de bucket. Esperado em prod
--     (01/12/2026): só as 4 "Clinic members full access mun0q1_0..3" — são
--     por clínica (não abrem acesso entre clínicas) e saem na CORREÇÃO 2.
--     Qualquer OUTRA linha aqui: parar e avisar.
--  D) Objetos cuja 1ª pasta NÃO é uma clínica existente. Ficariam
--     inacessíveis pelo app depois da correção. Precisa vir 0 linhas
--     (ou decidir o destino de cada um antes de aplicar).
--  E) Notas / comprovantes / envios cujo arquivo está na pasta de OUTRA
--     clínica (ou guardam URL completa em vez de caminho). Precisa vir 0.
--  F) Quantidade de objetos por bucket e pasta (conferência).
-- =====================================================================

-- A) buckets privados?
SELECT id, public
FROM storage.buckets
WHERE id IN ('nfse-documents', 'accountant-submissions', 'expense-receipts')
ORDER BY id;

-- B) políticas atuais que mencionam esses buckets
SELECT policyname, cmd, roles, permissive, qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
  AND (coalesce(qual, '') || coalesce(with_check, '')) ~* '(nfse-documents|accountant-submissions|expense-receipts)'
ORDER BY policyname;

-- C) políticas de storage.objects sem filtro de bucket (deve vir vazio)
SELECT policyname, cmd, roles, permissive, qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
  AND (coalesce(qual, '') || coalesce(with_check, '')) NOT ILIKE '%bucket_id%'
ORDER BY policyname;

-- C2) políticas RESTRICTIVE em storage.objects (só para conhecimento)
SELECT policyname, cmd, roles, qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'RESTRICTIVE';

-- D) objetos fora de uma pasta de clínica existente
SELECT o.bucket_id, o.name, o.created_at
FROM storage.objects o
WHERE o.bucket_id IN ('nfse-documents', 'accountant-submissions', 'expense-receipts')
  AND NOT EXISTS (
    SELECT 1 FROM public.clinics c
    WHERE c.id::text = split_part(o.name, '/', 1)
  )
ORDER BY o.bucket_id, o.created_at;

-- E1) notas fiscais com arquivo na pasta de outra clínica (ou URL completa)
SELECT 'nfse_documents' AS origem, n.id, n.clinic_id, n.xml_url AS arquivo
FROM public.nfse_documents n
WHERE n.xml_url IS NOT NULL AND split_part(n.xml_url, '/', 1) <> n.clinic_id::text
UNION ALL
SELECT 'nfse_documents', n.id, n.clinic_id, n.pdf_url
FROM public.nfse_documents n
WHERE n.pdf_url IS NOT NULL AND split_part(n.pdf_url, '/', 1) <> n.clinic_id::text;

-- E2) arquivos enviados ao contador fora da pasta da clínica
SELECT 'accountant_submission_files' AS origem, f.id, f.clinic_id, f.file_url AS arquivo
FROM public.accountant_submission_files f
WHERE split_part(f.file_url, '/', 1) <> f.clinic_id::text;

-- E3) comprovantes de despesa fora da pasta da clínica
SELECT 'financial_transactions' AS origem, t.id, t.clinic_id, t.receipt_attachment_url AS arquivo
FROM public.financial_transactions t
WHERE t.receipt_attachment_url IS NOT NULL
  AND split_part(t.receipt_attachment_url, '/', 1) <> t.clinic_id::text;

-- F) objetos por bucket e pasta
SELECT o.bucket_id, split_part(o.name, '/', 1) AS pasta, count(*) AS objetos
FROM storage.objects o
WHERE o.bucket_id IN ('nfse-documents', 'accountant-submissions', 'expense-receipts')
GROUP BY 1, 2
ORDER BY 1, 3 DESC;

-- =====================================================================
-- G) TODOS os buckets do projeto (inclusive os criados pelo painel, que
--    não aparecem nas migrations — ex.: patient-documents, clinic-files).
--    Para cada um: se é público e quantos arquivos tem.
--    Qualquer bucket com dados de paciente que seja público, ou cujas
--    regras em G2 só testem bucket_id, precisa entrar nesta correção.
-- =====================================================================
SELECT b.id, b.public,
       (SELECT count(*) FROM storage.objects o WHERE o.bucket_id = b.id) AS objetos
FROM storage.buckets b
ORDER BY b.public DESC, b.id;

-- G2) todas as regras de storage.objects, com o bucket que cada uma cita.
--     "so_bucket" = a regra só confere o nome do bucket (sem clínica/usuário).
SELECT coalesce(substring(coalesce(qual,'') || coalesce(with_check,'') FROM $$bucket_id\s*=\s*'([^']+)'$$), '(nenhum)') AS bucket,
       policyname, cmd, roles, permissive,
       (regexp_replace(coalesce(qual,'') || coalesce(with_check,''), $$'[^']*'$$, '', 'g')
          !~* '(clinic_users|auth\.uid|owner|foldername|split_part|storage_path_in_user_clinic)') AS so_bucket,
       qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
ORDER BY 1, policyname;
