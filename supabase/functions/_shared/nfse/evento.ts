// Monta o pedido de registro de evento de cancelamento (pedRegEvento v1.01, e101101), sem assinatura.
// Assinar depois com signXml(xml, "infPedReg", keyPem, certPem).
import { DOMImplementation, type Element, XMLSerializer } from "@xmldom/xmldom";
import { NFSE_NS } from "./dps.ts";
import { sanitizeXmlText } from "./sanitize.ts";
import type { NfseEnv } from "./client.ts";

export class EventoInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventoInputError";
  }
}

export const CANCEL_EVENT_CODE = "101101";

export type CancelEventInput = {
  chaveAcesso: string; // 50 dígitos
  cnpjOrCpf: { type: "cnpj" | "cpf"; value: string }; // autor do evento
  environment: NfseEnv; // tpAmb 1/2
  // nPedRegEvento. No leiaute v1.01 não há elemento próprio e o Id (TSIdPedRegEvt = PRE[0-9]{56})
  // comporta só chave(50) + tipo(6): o número não entra no XML. Mantido na interface e validado.
  seq: number;
  motivo: "1" | "2" | "9"; // TSCodJustCanc: 1 erro na emissão, 2 serviço não prestado, 9 outros
  justificativa: string; // xMotivo (TSMotivo): 15 a 255 caracteres
  at: Date; // vira dhEvento em -03:00
};

/** "PRE" + chave de acesso (50) + tipo do evento (6) — TSIdPedRegEvt. */
export function cancelEventId(chaveAcesso: string): string {
  return "PRE" + chaveAcesso + CANCEL_EVENT_CODE;
}

// TSString: [!-ÿ] nas pontas e [ -ÿ] no meio — só Latin-1 imprimível, sem quebra de linha.
const TYPOGRAPHIC: [RegExp, string][] = [
  [/[‘’‚′]/g, "'"],
  [/[“”„″]/g, '"'],
  [/[‐-―−]/g, "-"],
  [/…/g, "..."],
  [/[  -​  　]/g, " "],
];

/** Sanitiza e normaliza a justificativa para TSMotivo (não valida tamanho). */
export function normalizeJustificativa(s: string): string {
  let out = sanitizeXmlText(String(s ?? "")).normalize("NFC");
  for (const [re, rep] of TYPOGRAPHIC) out = out.replace(re, rep);
  return out.replace(/\s+/g, " ").trim();
}

/** Justificativa normalizada e válida para TSMotivo, ou lança EventoInputError. */
export function validJustificativa(s: string): string {
  const j = normalizeJustificativa(s);
  if (j.length < 15 || j.length > 255) throw new EventoInputError("justificativa deve ter de 15 a 255 caracteres");
  if (!/^[\x20-\xFF]+$/.test(j)) throw new EventoInputError("justificativa tem caracteres não aceitos");
  return j;
}

function brasiliaIso(d: Date): string {
  const local = new Date(d.getTime() - 3 * 3600_000);
  return local.toISOString().slice(0, 19) + "-03:00";
}

export function buildCancelEventXml(i: CancelEventInput): string {
  if (!/^\d{50}$/.test(i.chaveAcesso)) throw new EventoInputError("chave de acesso deve ter 50 dígitos");
  const expected = i.cnpjOrCpf.type === "cnpj" ? 14 : 11;
  if (!["cnpj", "cpf"].includes(i.cnpjOrCpf.type) || !new RegExp(`^\\d{${expected}}$`).test(i.cnpjOrCpf.value)) {
    throw new EventoInputError(`documento do autor deve ter ${expected} dígitos`);
  }
  if (!["1", "2", "9"].includes(i.motivo)) throw new EventoInputError("motivo deve ser 1, 2 ou 9");
  if (!Number.isInteger(i.seq) || i.seq < 1 || i.seq > 999) throw new EventoInputError("seq deve ser de 1 a 999");
  if (!(i.at instanceof Date) || Number.isNaN(i.at.getTime())) throw new EventoInputError("data do evento inválida");
  const justificativa = validJustificativa(i.justificativa);

  const doc = new DOMImplementation().createDocument(NFSE_NS, "pedRegEvento", null);
  const root = doc.documentElement!;
  root.setAttribute("versao", "1.01");

  const el = (parent: Element, name: string, text?: string) => {
    const e = doc.createElementNS(NFSE_NS, name);
    if (text !== undefined) e.appendChild(doc.createTextNode(text));
    parent.appendChild(e);
    return e;
  };

  const inf = el(root, "infPedReg");
  inf.setAttribute("Id", cancelEventId(i.chaveAcesso));
  el(inf, "tpAmb", i.environment === "production" ? "1" : "2");
  el(inf, "verAplic", "organiza-odonto-1.0");
  el(inf, "dhEvento", brasiliaIso(i.at));
  el(inf, i.cnpjOrCpf.type === "cnpj" ? "CNPJAutor" : "CPFAutor", i.cnpjOrCpf.value);
  el(inf, "chNFSe", i.chaveAcesso);
  const ev = el(inf, "e101101");
  el(ev, "xDesc", "Cancelamento de NFS-e");
  el(ev, "cMotivo", i.motivo);
  el(ev, "xMotivo", justificativa);

  return '<?xml version="1.0" encoding="UTF-8"?>' + new XMLSerializer().serializeToString(doc);
}
