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

export async function invokeNfse<T>(fn: string, body: FormData | Record<string, unknown>): Promise<{ data: T; status: number }> {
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
  // functions.invoke trata todo 2xx como sucesso: um 202 (queued, pending_check, cancel_unconfirmed) chega
  // aqui como `data`. Quem chama NUNCA deve ler isso como "feito": use os normalizadores abaixo (R8).
  return { data: data as T, status: 200 };
}

type Codes = { code: string; message: string }[];

/** Resultado normalizado de emissão. `issued` só quando o corpo diz `issued`; qualquer outra coisa nunca é "emitida". */
export type NfseEmitOutcome = 'issued' | 'queued' | 'pending_check' | 'processing' | 'rejected';
export interface NfseEmitResult {
  outcome: NfseEmitOutcome;
  documentId: string;
  accessKey?: string;
  nextAttemptAt?: string;
  codes?: Codes;
  /** A nota do app já existia para este pagamento (nada novo foi enviado). */
  existing?: boolean;
}

/** Resultado normalizado de cancelamento. `canceled` só com `status: 'canceled'` e sem `cancel_unconfirmed`. */
export type NfseCancelOutcome = 'canceled' | 'unconfirmed';
export interface NfseCancelResult {
  outcome: NfseCancelOutcome;
  documentId?: string;
  retryAfterSeconds?: number;
}

export function normalizeEmit(data: unknown): NfseEmitResult {
  const d = (data ?? {}) as Record<string, unknown>;
  const status = typeof d.status === 'string' ? d.status : '';
  const outcome: NfseEmitOutcome =
    status === 'issued' || status === 'queued' || status === 'rejected' || status === 'processing'
      ? status
      // pending_check ou qualquer valor desconhecido: nunca "emitida"
      : 'pending_check';
  return {
    outcome,
    documentId: String(d.document_id ?? ''),
    ...(typeof d.access_key === 'string' ? { accessKey: d.access_key } : {}),
    ...(typeof d.next_attempt_at === 'string' ? { nextAttemptAt: d.next_attempt_at } : {}),
    ...(Array.isArray(d.codes) ? { codes: d.codes as Codes } : {}),
    ...(d.existing === true ? { existing: true } : {}),
  };
}

export function normalizeCancel(data: unknown): NfseCancelResult {
  const d = (data ?? {}) as Record<string, unknown>;
  const confirmed = d.status === 'canceled' && d.code !== 'cancel_unconfirmed';
  return {
    outcome: confirmed ? 'canceled' : 'unconfirmed',
    ...(typeof d.document_id === 'string' ? { documentId: d.document_id } : {}),
    ...(typeof d.retryAfterSeconds === 'number' ? { retryAfterSeconds: d.retryAfterSeconds } : {}),
  };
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

  /** Chave única de produção, lida do servidor. Qualquer falha conta como desligada. */
  async productionEnabled(): Promise<boolean> {
    const { data, error } = await (supabase as unknown as { rpc: (f: string) => Promise<{ data: unknown; error: unknown }> })
      .rpc('nfse_production_enabled');
    if (error) return false;
    return data === true;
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

  /** `convenio` só é true quando o servidor confirmou (corpo `convenio: true`). */
  async verify(issuerId: string): Promise<{ convenio: boolean; message?: string }> {
    const { data } = await invokeNfse<{ convenio?: unknown; message?: string }>('nfse-verify', { issuer_id: issuerId });
    return { convenio: data?.convenio === true, ...(data?.message ? { message: data.message } : {}) };
  },

  /**
   * Nota de teste. `outcome` é o resultado normalizado; `status` repete o outcome (nunca 'issued' sem
   * confirmação do corpo) e `document_id`/`access_key`/`codes` seguem o formato antigo.
   */
  async emitTest(input: NfseTestNoteInput): Promise<{
    document_id: string; status: NfseEmitOutcome; outcome: NfseEmitOutcome; access_key?: string; codes?: Codes;
  }> {
    const { data } = await invokeNfse<unknown>('nfse-emit', {
      issuer_id: input.issuerId,
      environment: 'test',
      taker: { cpf: input.takerCpf, name: input.takerName },
      description: input.description,
      amount: input.amount,
      competence: input.competence,
    });
    const r = normalizeEmit(data);
    return {
      document_id: r.documentId,
      status: r.outcome,
      outcome: r.outcome,
      ...(r.accessKey ? { access_key: r.accessKey } : {}),
      ...(r.codes ? { codes: r.codes } : {}),
    };
  },

  /** `status`/`outcome`: 'canceled' só com confirmação; um 202 cancel_unconfirmed volta 'unconfirmed'. */
  async cancelTest(documentId: string, justificativa: string): Promise<{
    status: NfseCancelOutcome; outcome: NfseCancelOutcome; retryAfterSeconds?: number;
  }> {
    const { data } = await invokeNfse<unknown>('nfse-cancel', { document_id: documentId, justificativa });
    const r = normalizeCancel(data);
    return {
      status: r.outcome,
      outcome: r.outcome,
      ...(r.retryAfterSeconds !== undefined ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
    };
  },
};
