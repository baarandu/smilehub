/**
 * POST /api/nfse-relay — relé mTLS da NFS-e (Vercel, Node, região gru1, maxDuration 60 s).
 *
 * A Sefin (IIS) pede o certificado do cliente por renegociação TLS; o rustls do Deno (Supabase) não
 * suporta, o OpenSSL do Node sim. A Supabase continua com toda a lógica; este relé só faz o HTTPS com
 * certificado.
 *
 * Segurança: a edge function decifra a chave A1 e envia `certPem` + `keyPem` no corpo deste POST
 * (HTTPS), assinado com HMAC-SHA256 (x-nfse-ts / x-nfse-sig, janela de 60 s) com NFSE_RELAY_SECRET.
 * O relé usa cert/chave só em memória para UMA chamada ao governo e descarta. Não há segunda camada de
 * cifra (seria mais um segredo na Vercel). Só hosts sefin/adn do governo; nunca segue redirecionamento.
 * Nada de corpo, chave, URL ou mensagem de exceção nos logs. Contrato completo em ./_lib/nfseRelayCore.ts.
 */
import { MAX_BODY_BYTES, handleRelay, nodeHttpsRequest, readRawBody } from './_lib/nfseRelayCore.js';

// Tipos mínimos (sem dependência de @vercel/node).
type Req = NodeJS.ReadableStream & {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  readableEnded?: boolean;
  body?: unknown;
};
type Res = {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(chunk?: string): unknown;
};

export default async function handler(req: Req, res: Res): Promise<void> {
  let out: { status: number; body: Record<string, unknown> };
  try {
    const rawBody = await readRawBody(req, MAX_BODY_BYTES);
    out = await handleRelay({
      method: req.method,
      headers: req.headers,
      rawBody,
      secret: process.env.NFSE_RELAY_SECRET,
      request: nodeHttpsRequest,
    });
  } catch {
    console.error('nfse-relay', 'internal');
    out = { status: 500, body: { code: 'internal' } };
  }
  res.statusCode = out.status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(out.body));
}
