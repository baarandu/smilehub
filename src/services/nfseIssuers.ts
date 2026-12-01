import { supabase } from '@/lib/supabase';
import type {
  NfseIssuer, NfseIssuerInput, NfseApiError, NfseCertificateMeta, NfseTestNoteInput,
} from '@/types/nfseIssuer';

/** Erro de uma edge function NFS-e, com o `code` do servidor. */
export interface NfseTestNote {
  id: string;
  status: string;
  dps_id: string | null;
  access_key: string | null;
  created_at: string;
  rejection_code: string | null;
}

export class NfseFunctionError extends Error {
  constructor(public readonly payload: NfseApiError, public readonly httpStatus?: number) {
    super(payload.code);
    this.name = 'NfseFunctionError';
  }
}

async function invokeNfse<T>(fn: string, body: FormData | Record<string, unknown>): Promise<{ data: T; status: number }> {
  const { data, error } = await supabase.functions.invoke(fn, { body: body as never });
  if (error) {
    let payload: NfseApiError = { code: 'internal_error' };
    let status: number | undefined;
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === 'function') {
      status = ctx.status;
      try {
        const parsed = await ctx.json();
        if (parsed && typeof parsed.code === 'string') payload = parsed;
      } catch { /* corpo ilegível: internal_error */ }
    }
    throw new NfseFunctionError(payload, status);
  }
  // 202 (pending_check) chega aqui como sucesso
  return { data: data as T, status: 200 };
}

export const nfseIssuersService = {
  async get(clinicId: string): Promise<NfseIssuer | null> {
    const { data, error } = await supabase
      .from('nfse_issuers')
      .select('*')
      .eq('clinic_id', clinicId)
      .eq('kind', 'account')
      .maybeSingle();
    if (error) throw error;
    return (data as NfseIssuer | null) ?? null;
  },

  async listTestNotes(issuerId: string): Promise<NfseTestNote[]> {
    // nfse_documents ainda não está em types/database.ts
    const { data, error } = await (supabase as unknown as { from: (t: string) => any })
      .from('nfse_documents')
      .select('id, status, dps_id, access_key, created_at, rejection_code')
      .eq('environment', 'test')
      .eq('issuer_id', issuerId)
      .order('created_at', { ascending: false })
      .limit(5);
    if (error) throw error;
    return (data ?? []) as NfseTestNote[];
  },

  async create(clinicId: string, input: NfseIssuerInput): Promise<NfseIssuer> {
    const { data, error } = await supabase
      .from('nfse_issuers')
      .insert({ ...input, clinic_id: clinicId, kind: 'account' })
      .select()
      .single();
    if (error) throw error;
    return data as NfseIssuer;
  },

  async update(id: string, input: NfseIssuerInput): Promise<NfseIssuer> {
    const { data, error } = await supabase
      .from('nfse_issuers')
      .update(input)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data as NfseIssuer;
  },

  async uploadCertificate(issuerId: string, file: File, password: string): Promise<NfseCertificateMeta> {
    const form = new FormData();
    form.append('issuer_id', issuerId);
    form.append('file', file);
    form.append('password', password);
    const { data } = await invokeNfse<NfseCertificateMeta>('nfse-certificate', form);
    return data;
  },

  async verify(issuerId: string): Promise<{ convenio: boolean; message?: string }> {
    const { data } = await invokeNfse<{ convenio: boolean; message?: string }>('nfse-verify', { issuer_id: issuerId });
    return data;
  },

  async emitTest(input: NfseTestNoteInput): Promise<{ document_id: string; status: string; access_key?: string; codes?: { code: string; message: string }[] }> {
    const { data } = await invokeNfse<{ document_id: string; status: string; access_key?: string; codes?: { code: string; message: string }[] }>('nfse-emit', {
      issuer_id: input.issuerId,
      environment: 'test',
      taker: { cpf: input.takerCpf, name: input.takerName },
      description: input.description,
      amount: input.amount,
      competence: input.competence,
    });
    return data;
  },

  async cancelTest(documentId: string, justificativa: string): Promise<{ status: string }> {
    const { data } = await invokeNfse<{ status: string }>('nfse-cancel', { document_id: documentId, justificativa });
    return data;
  },
};
