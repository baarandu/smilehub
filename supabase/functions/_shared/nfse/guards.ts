// Regras comuns às funções que falam com o governo (verify/emit/cancel).
import type { ApiResult } from "./client.ts";

/** Certificado vencido segundo os metadados gravados no upload (cert_valid_until). Sem data: não bloqueia. */
export function certExpired(issuer: { cert_valid_until?: string | null }, now: Date): boolean {
  if (!issuer.cert_valid_until) return false;
  const until = new Date(issuer.cert_valid_until);
  return !Number.isNaN(until.getTime()) && until.getTime() < now.getTime();
}

/** Diagnóstico seguro para audit_logs: status HTTP e só os NOMES das chaves de topo da resposta. */
export function auditMeta(
  r: ApiResult<unknown>,
): { http_status: number; response_keys: string[]; net_error?: string; kind?: string; codes?: string[] } {
  const m: { http_status: number; response_keys: string[]; net_error?: string; kind?: string; codes?: string[] } = {
    http_status: r.meta?.httpStatus ?? r.status,
    response_keys: r.meta?.responseKeys ?? [],
  };
  if (r.meta?.netError) m.net_error = r.meta.netError;
  // Só os códigos (ex.: RELAY_401, E1234) — nunca a mensagem, que pode ecoar dados.
  if (!r.ok && r.codes.length > 0) {
    m.kind = r.kind;
    m.codes = r.codes.map((c) => c.code).slice(0, 10);
  }
  return m;
}
