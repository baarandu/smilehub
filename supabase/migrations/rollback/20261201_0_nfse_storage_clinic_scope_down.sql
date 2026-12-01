-- Reverte 20261201_0_nfse_storage_clinic_scope.sql para o estado de
-- 20260517_nfse_documents.sql (políticas só por bucket_id — INSEGURO;
-- usar apenas se a correção quebrar algo e reaplicar logo em seguida).
-- Não altera storage.buckets.public (continua privado).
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

DROP FUNCTION IF EXISTS public.nfse_storage_path_in_user_clinic(text);

COMMIT;
