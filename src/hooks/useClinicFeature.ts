import { useQuery } from '@tanstack/react-query';
import { useClinic } from '@/contexts/ClinicContext';
import { clinicFeaturesService, type ClinicFeature } from '@/services/clinicFeatures';

/**
 * Recurso liberado para a clínica ativa? `enabled` só é true quando a flag foi lida e existe;
 * carregando, sem clínica ou com erro → false (a tela esconde o recurso).
 * O servidor checa a mesma flag; isto aqui só evita mostrar o que não funcionaria.
 */
export function useClinicFeature(feature: ClinicFeature) {
  const { clinicId } = useClinic();
  const q = useQuery({
    queryKey: ['clinic-feature', clinicId, feature],
    queryFn: () => clinicFeaturesService.has(clinicId!, feature),
    enabled: !!clinicId,
    staleTime: 5 * 60_000,
  });
  return { enabled: q.data === true, isLoading: q.isLoading };
}
