-- Reverte 20261201_0_storage_clinic_scope.sql para as políticas originais
-- de 17/05/2026 (só por bucket_id — INSEGURAS; usar apenas se a correção
-- quebrar algo, e reaplicar a correção logo em seguida).
-- Não altera storage.buckets.public (os buckets continuam privados).
BEGIN;

DROP POLICY IF EXISTS "nfse_storage_select" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_insert" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_update" ON storage.objects;
DROP POLICY IF EXISTS "nfse_storage_delete" ON storage.objects;
CREATE POLICY "nfse_storage_select" ON storage.objects FOR SELECT
  TO authenticated USING (bucket_id = 'nfse-documents');
CREATE POLICY "nfse_storage_insert" ON storage.objects FOR INSERT
  TO authenticated WITH CHECK (bucket_id = 'nfse-documents');
CREATE POLICY "nfse_storage_update" ON storage.objects FOR UPDATE
  TO authenticated USING (bucket_id = 'nfse-documents');
CREATE POLICY "nfse_storage_delete" ON storage.objects FOR DELETE
  TO authenticated USING (bucket_id = 'nfse-documents');

DROP POLICY IF EXISTS "submission_storage_select" ON storage.objects;
DROP POLICY IF EXISTS "submission_storage_insert" ON storage.objects;
DROP POLICY IF EXISTS "submission_storage_delete" ON storage.objects;
CREATE POLICY "submission_storage_select" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'accountant-submissions');
CREATE POLICY "submission_storage_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'accountant-submissions');
CREATE POLICY "submission_storage_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'accountant-submissions');

DROP POLICY IF EXISTS "expense_receipts_select" ON storage.objects;
DROP POLICY IF EXISTS "expense_receipts_insert" ON storage.objects;
DROP POLICY IF EXISTS "expense_receipts_delete" ON storage.objects;
CREATE POLICY "expense_receipts_select" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'expense-receipts');
CREATE POLICY "expense_receipts_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'expense-receipts');
CREATE POLICY "expense_receipts_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'expense-receipts');

-- clinic-logos: recria as regras amplas antigas (texto lido de prod em 01/12/2026)
DROP POLICY IF EXISTS "Users can upload clinic logos" ON storage.objects;
DROP POLICY IF EXISTS "Users can update clinic logos" ON storage.objects;
DROP POLICY IF EXISTS "Users can delete clinic logos" ON storage.objects;
CREATE POLICY "Users can upload clinic logos" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'clinic-logos');
CREATE POLICY "Users can update clinic logos" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'clinic-logos');
CREATE POLICY "Users can delete clinic logos" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'clinic-logos');

-- clinic-assets: recria as regras de escrita antigas (texto lido de prod em 01/12/2026)
DROP POLICY IF EXISTS "clinic_assets_insert" ON storage.objects;
DROP POLICY IF EXISTS "clinic_assets_update" ON storage.objects;
DROP POLICY IF EXISTS "clinic_assets_delete" ON storage.objects;
CREATE POLICY "clinic_assets_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'clinic-assets');
CREATE POLICY "clinic_assets_update" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'clinic-assets') WITH CHECK (bucket_id = 'clinic-assets');
CREATE POLICY "clinic_assets_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'clinic-assets');

DROP FUNCTION IF EXISTS public.storage_path_in_user_clinic(text);

COMMIT;
