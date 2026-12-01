-- =====================================================================
-- Correção de segurança (pré-existente desde 20260517_nfse_documents.sql):
-- as políticas do bucket 'nfse-documents' só testavam bucket_id, então
-- qualquer usuário autenticado de QUALQUER clínica podia ler, enviar,
-- sobrescrever e apagar arquivos (XML/PDF de notas, com nome e CPF de
-- pacientes) de outras clínicas.
--
-- Agora cada operação exige que a 1ª pasta do caminho seja o id de uma
-- clínica da qual o usuário é membro. O app já grava em `<clinic_id>/...`
-- (src/services/nfseDocuments.ts) e lê por URL assinada/download, então
-- nada muda para o uso legítimo. Edge functions usam service_role
-- (não passam por estas políticas).
--
-- ANTES de aplicar: rodar tests/20261201_0_nfse_storage_preflight.sql.
-- Reverter: rollback/20261201_0_nfse_storage_clinic_scope_down.sql.
-- =====================================================================
BEGIN;

-- Garante bucket privado (no repo já é; o preflight confirma prod).
UPDATE storage.buckets SET public = false WHERE id = 'nfse-documents';

-- Pasta do objeto pertence a uma clínica do usuário?
CREATE OR REPLACE FUNCTION public.nfse_storage_path_in_user_clinic(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clinic_users cu
    WHERE cu.user_id = auth.uid()
      AND cu.clinic_id::text = split_part(p_name, '/', 1)
  );
$$;

REVOKE ALL ON FUNCTION public.nfse_storage_path_in_user_clinic(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.nfse_storage_path_in_user_clinic(text) TO authenticated;

DROP POLICY IF EXISTS "nfse_storage_select" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_insert" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_update" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_delete" ON storage.objects;

CREATE POLICY "nfse_storage_select"
  ON storage.objects FOR SELECT
  TO authenticated
  USING (bucket_id = 'nfse-documents'
         AND public.nfse_storage_path_in_user_clinic(name));

CREATE POLICY "nfse_storage_insert"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (bucket_id = 'nfse-documents'
              AND public.nfse_storage_path_in_user_clinic(name));

CREATE POLICY "nfse_storage_update"
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (bucket_id = 'nfse-documents'
         AND public.nfse_storage_path_in_user_clinic(name))
  WITH CHECK (bucket_id = 'nfse-documents'
              AND public.nfse_storage_path_in_user_clinic(name));

CREATE POLICY "nfse_storage_delete"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (bucket_id = 'nfse-documents'
         AND public.nfse_storage_path_in_user_clinic(name));

COMMIT;
