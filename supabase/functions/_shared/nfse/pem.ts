// Utilitário de PEM sem dependências (usado no runtime de nfse-verify/emit/cancel).
const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/;

/** Primeiro bloco CERTIFICATE de um PEM (cadeia gravada = titular primeiro). Nunca ecoa o conteúdo em erro. */
export function firstCertPem(pem: string): string {
  const m = pem.match(CERT_BLOCK);
  if (!m) throw new Error("no_certificate_pem");
  return m[0];
}
