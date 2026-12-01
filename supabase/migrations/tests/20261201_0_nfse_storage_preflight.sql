-- =====================================================================
-- PREFLIGHT (somente leitura) — rodar no SQL Editor de PRODUÇÃO ANTES de
-- 20261201_0_nfse_storage_clinic_scope.sql. Não altera nada.
--
-- O que conferir:
--  A) public = false. Se vier TRUE, o bucket está público: qualquer pessoa
--     com o link baixa os arquivos, sem login — avisar antes de seguir.
--  B) As políticas atuais do bucket. A migration assume as 4 políticas
--     nfse_storage_select/insert/update/delete que só testam bucket_id.
--     Se aparecer outra política para 'nfse-documents', parar e avisar.
--  C) Objetos cuja 1ª pasta NÃO é o id de uma clínica existente. Depois da
--     migration eles ficariam inacessíveis pelo app. Precisa vir 0 (ou
--     decidir o destino de cada um antes de aplicar).
--  D) Notas cujo arquivo (xml_url/pdf_url) está na pasta de OUTRA clínica.
--     Também precisa vir 0.
--  E) Quantidade de objetos por clínica (só para conferência).
-- =====================================================================

-- A) bucket é privado?
SELECT id, public, file_size_limit, allowed_mime_types
FROM storage.buckets
WHERE id = 'nfse-documents';

-- B) políticas atuais que mencionam o bucket
SELECT policyname, cmd, roles, permissive, qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
  AND (coalesce(qual, '') ILIKE '%nfse-documents%'
       OR coalesce(with_check, '') ILIKE '%nfse-documents%'
       OR policyname ILIKE 'nfse%')
ORDER BY policyname;

-- C) objetos fora de uma pasta de clínica existente
SELECT o.name, o.created_at
FROM storage.objects o
WHERE o.bucket_id = 'nfse-documents'
  AND NOT EXISTS (
    SELECT 1 FROM public.clinics c
    WHERE c.id::text = (storage.foldername(o.name))[1]
  )
ORDER BY o.created_at;

-- D) notas apontando para arquivo na pasta de outra clínica
SELECT n.id, n.clinic_id, n.xml_url, n.pdf_url
FROM public.nfse_documents n
WHERE (n.xml_url IS NOT NULL AND split_part(n.xml_url, '/', 1) <> n.clinic_id::text)
   OR (n.pdf_url IS NOT NULL AND split_part(n.pdf_url, '/', 1) <> n.clinic_id::text);

-- E) objetos por pasta de clínica
SELECT (storage.foldername(o.name))[1] AS pasta, count(*) AS objetos
FROM storage.objects o
WHERE o.bucket_id = 'nfse-documents'
GROUP BY 1
ORDER BY 2 DESC;
