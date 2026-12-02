import type { Database } from '@/types/database';

export type NfseIssuer = Database['public']['Tables']['nfse_issuers']['Row'];

export type NfseIssuerStatus = 'draft' | 'verified' | 'test_ok' | 'production' | 'inactive';
export type NfsePersonKind = 'pj' | 'pfae' | 'pf';

/** Só as colunas que o cliente pode gravar (GRANT de coluna em nfse_issuers). */
export interface NfseIssuerInput {
  document_type: 'cnpj' | 'cpf';
  document: string;
  person_kind: NfsePersonKind;
  holder_cpf: string | null;
  legal_name: string;
  municipal_registration: string | null;
  city_ibge_code: string | null;
  address_uf: string | null;
  tax_regime: string;
  simples_anexo: string | null;
  special_regime: string;
  service_code: string;
  iss_rate: number | null;
  default_description: string | null;
  approx_tax_rate: number | null;
  simples_apuracao: '1' | '2' | '3' | null;
  send_patient_as_dest: boolean;
  app_emission_start_date: string | null;
}

export interface NfseApiError {
  code: string;
  message?: string;
  retryAfterSeconds?: number;
  retry_at?: string;
  codes?: { code: string; message: string }[];
}

export interface NfseCertificateMeta {
  cert_subject: string;
  cert_document: string | null;
  cert_document_type: string | null;
  cert_valid_until: string;
}

export interface NfseTestNoteInput {
  issuerId: string;
  takerCpf: string;
  takerName: string;
  description: string;
  amount: number;
  competence: string; // YYYY-MM-DD
}
