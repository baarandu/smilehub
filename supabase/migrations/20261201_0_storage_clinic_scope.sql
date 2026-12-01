-- =====================================================================
-- Correção de segurança (pré-existente desde 17/05/2026): as políticas
-- de três buckets só testavam bucket_id, então qualquer usuário
-- autenticado de QUALQUER clínica podia ler, enviar e apagar arquivos de
-- outras clínicas:
--   nfse-documents          XML/PDF de notas (nome e CPF de pacientes)
--   accountant-submissions  arquivos enviados ao contador
--   expense-receipts        comprovantes de despesa
--
-- Agora cada operação exige que a 1ª pasta do caminho seja o id de uma
-- clínica da qual o usuário é membro. O app já grava nos três buckets em
-- `<clinic_id>/...` e lê por URL assinada (5 min) ou download; o banco
-- guarda só o caminho. Nada muda para o uso legítimo. Edge functions
-- usam service_role e não passam por estas políticas.
--
-- ANTES: rodar tests/20261201_0_storage_preflight.sql.
-- DEPOIS: rodar tests/20261201_0_storage_check.sql.
-- Reverter: rollback/20261201_0_storage_clinic_scope_down.sql.
-- =====================================================================
BEGIN;

-- Garante buckets privados (no repo já são; o preflight confirma prod).
UPDATE storage.buckets SET public = false
WHERE id IN ('nfse-documents', 'accountant-submissions', 'expense-receipts');

-- A 1ª pasta do caminho é uma clínica do usuário logado?
CREATE OR REPLACE FUNCTION public.storage_path_in_user_clinic(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.clinic_users cu
    WHERE cu.user_id = auth.uid()
      AND cu.clinic_id::text = split_part(p_name, '/', 1)
  );
$$;

REVOKE ALL ON FUNCTION public.storage_path_in_user_clinic(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.storage_path_in_user_clinic(text) TO authenticated;

-- ---------- nfse-documents (select/insert/update/delete) ----------
DROP POLICY IF EXISTS "nfse_storage_select" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_insert" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_update" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_delete" ON storage.objects;

CREATE POLICY "nfse_storage_select" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'nfse-documents' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "nfse_storage_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'nfse-documents' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "nfse_storage_update" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'nfse-documents' AND public.storage_path_in_user_clinic(name))
  WITH CHECK (bucket_id = 'nfse-documents' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "nfse_storage_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'nfse-documents' AND public.storage_path_in_user_clinic(name));

-- ---------- accountant-submissions (select/insert/delete) ----------
DROP POLICY IF EXISTS "submission_storage_select" ON storage.objects;
DROP POLICY IF EXISTS "submission_storage_insert" ON storage.objects;
DROP POLICY IF EXISTS "submission_storage_delete" ON storage.objects;

CREATE POLICY "submission_storage_select" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'accountant-submissions' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "submission_storage_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'accountant-submissions' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "submission_storage_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'accountant-submissions' AND public.storage_path_in_user_clinic(name));

-- ---------- expense-receipts (select/insert/delete) ----------
DROP POLICY IF EXISTS "expense_receipts_select" ON storage.objects;
DROP POLICY IF EXISTS "expense_receipts_insert" ON storage.objects;
DROP POLICY IF EXISTS "expense_receipts_delete" ON storage.objects;

CREATE POLICY "expense_receipts_select" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'expense-receipts' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "expense_receipts_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'expense-receipts' AND public.storage_path_in_user_clinic(name));
CREATE POLICY "expense_receipts_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'expense-receipts' AND public.storage_path_in_user_clinic(name));

COMMIT;
