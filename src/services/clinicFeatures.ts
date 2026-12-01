import { supabase } from '@/lib/supabase';

/** Recursos liberados por clínica (tabela clinic_features; escrita só pelo SQL Editor/service role). */
export type ClinicFeature = 'nfse';

export const clinicFeaturesService = {
  /** true só se a clínica tem a flag. Erro de leitura é propagado (nunca vira "liberado"). */
  async has(clinicId: string, feature: ClinicFeature): Promise<boolean> {
    const { data, error } = await supabase
      .from('clinic_features')
      .select('feature')
      .eq('clinic_id', clinicId)
      .eq('feature', feature)
      .maybeSingle();
    if (error) throw error;
    return !!data;
  },
};
