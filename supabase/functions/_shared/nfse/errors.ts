export type ErrorCode = { code: string; message: string };

const FRIENDLY: Record<string, string> = {
  E0129: 'Dados da DPS inválidos ou incompletos. Revise os campos e tente novamente.',
  E1282: 'O emitente do certificado é diferente do prestador cadastrado.',
  E1285: 'O emitente do certificado é diferente do prestador cadastrado.',
};
for (let i = 1200; i <= 1209; i++) {
  FRIENDLY[`E${i}`] = 'Problema com o certificado digital (inválido, expirado ou não aceito). Verifique o certificado A1.';
}

export function friendlyMessage(code: string): string {
  return FRIENDLY[code] ?? `Erro ${code} retornado pela Receita/Prefeitura`;
}

function toCode(o: unknown): ErrorCode | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  const code = r.Codigo ?? r.codigo;
  if (code === undefined || code === null || code === '') return null;
  const msg = r.Descricao ?? r.descricao;
  return { code: String(code), message: typeof msg === 'string' ? msg : '' };
}

/** Parse defensivo: nunca lança; devolve [] se não reconhecer. */
export function parseErrorBody(body: unknown): ErrorCode[] {
  try {
    if (!body || typeof body !== 'object') return [];
    const b = body as Record<string, unknown>;
    const out: ErrorCode[] = [];
    for (const k of ['erros', 'Erros']) {
      if (Array.isArray(b[k])) for (const e of b[k] as unknown[]) { const c = toCode(e); if (c) out.push(c); }
    }
    for (const k of ['erro', 'Erro']) {
      const c = toCode(b[k]);
      if (c) out.push(c);
    }
    return out;
  } catch {
    return [];
  }
}
