export type ErrorCode = { code: string; message: string };

const FRIENDLY: Record<string, string> = {
  E0129: 'Dados da DPS inválidos ou incompletos. Revise os campos e tente novamente.',
  E1282: 'O emitente do certificado é diferente do prestador cadastrado.',
  E1285: 'O emitente do certificado é diferente do prestador cadastrado.',
  // Itacaré (03/12/2026): IM preenchida sem cadastro no CNC NFS-e do município.
  E0120: 'A prefeitura não tem a inscrição municipal cadastrada no sistema nacional (CNC NFS-e). Deixe o campo "Inscrição municipal" do emissor em branco e emita de novo.',
};
for (let i = 1200; i <= 1209; i++) {
  FRIENDLY[`E${i}`] = 'Problema com o certificado digital (inválido, expirado ou não aceito). Verifique o certificado A1.';
}

export function friendlyMessage(code: string): string {
  return FRIENDLY[code] ?? `Erro ${code} retornado pela Receita/Prefeitura`;
}

/**
 * Texto para o usuário: o amigável quando o código é conhecido; senão a descrição do próprio governo
 * (sem caracteres de controle, ≤ 500); senão o genérico.
 */
export function displayMessage(c: ErrorCode): string {
  if (FRIENDLY[c.code]) return FRIENDLY[c.code];
  // deno-lint-ignore no-control-regex
  const t = (c.message ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return friendlyMessage(c.code);
  return `${c.code}: ${t}`.slice(0, 500);
}

// Formato não reconhecido: chaves de 1º nível + textos até 2 níveis (para diagnóstico), ≤ 500.
function describeUnknown(v: object): string {
  const texts: string[] = [];
  const walk = (o: unknown, depth: number) => {
    if (typeof o === 'string' && o.trim()) texts.push(o.trim());
    else if (o && typeof o === 'object' && depth < 2) {
      for (const [k, x] of Object.entries(o as Record<string, unknown>)) {
        if (typeof x === 'string' && x.trim()) texts.push(`${k}=${x.trim()}`);
        else if (x && typeof x === 'object') {
          texts.push(`${k}:`);
          walk(x, depth + 1);
        }
      }
    }
  };
  walk(v, 0);
  const keys = Array.isArray(v) ? `lista(${v.length})` : Object.keys(v).join(',');
  return `[${keys}] ${texts.join(' | ')}`.slice(0, 500);
}

function toCode(o: unknown): ErrorCode | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  const code = r.Codigo ?? r.codigo;
  if (code === undefined || code === null || code === '') return null;
  const desc = r.Descricao ?? r.descricao;
  const comp = r.Complemento ?? r.complemento;
  const parts = [desc, comp].filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  return { code: String(code), message: parts.join(' — ') };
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
      const v = b[k];
      if (Array.isArray(v)) {
        // Respostas de eventos trazem "erro" como lista.
        const before = out.length;
        for (const e of v) { const c = toCode(e); if (c) out.push(c); }
        if (out.length === before && v.length) out.push({ code: 'SEM_CODIGO', message: describeUnknown(v) });
      } else if (typeof v === 'string' && v.trim()) {
        // Texto sem código: não prova rejeição (o cliente não o usa para classificar), só explica.
        out.push({ code: 'SEM_CODIGO', message: v.trim().slice(0, 500) });
      } else {
        const c = toCode(v);
        if (c) out.push(c);
        else if (v && typeof v === 'object') out.push({ code: 'SEM_CODIGO', message: describeUnknown(v) });
      }
    }
    return out;
  } catch {
    return [];
  }
}
