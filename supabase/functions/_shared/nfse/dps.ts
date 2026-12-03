// Monta o XML mínimo de uma DPS (leiaute nacional v1.01), sem assinatura.
import { DOMImplementation, type Element, XMLSerializer } from "@xmldom/xmldom";
import { sanitizeXmlText } from "./sanitize.ts";

export class DpsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DpsInputError";
  }
}

export const NFSE_NS = "http://www.sped.fazenda.gov.br/nfse";

export type DpsInput = {
  environment: "test" | "production"; // tpAmb 2/1
  cityIbge: string; // 7 dígitos
  issuer: {
    docType: "cnpj" | "cpf";
    doc: string;
    municipalRegistration?: string;
    simplesOption: "1" | "2" | "3"; // opSimpNac: 1 não optante, 2 MEI, 3 ME/EPP
    // regApTribSN (só ME/EPP; obrigatório, E0166): 1 tudo pelo SN (padrão); 2 ISS por fora; 3 tudo por fora
    simplesApuracao?: "1" | "2" | "3";
    // % aproximado de tributos (Lei 12.741). ME/EPP: alíquota efetiva do Simples (pTotTribSN).
    // Obrigatório em produção para ME/EPP; no teste, ausente vira 0.00 (nota sem validade fiscal).
    approxTaxRate?: number;
    specialRegime?: string; // regEspTrib, default "0" (nenhum); "5" = profissional autônomo
  };
  series: string; // até 5 dígitos
  number: number;
  issuedAt: Date; // vira dhEmi em -03:00
  competence: string; // YYYY-MM-DD
  taker: { docType: "cpf" | "cnpj"; doc: string; name: string };
  // Destinatário (pagador ≠ paciente), opcional e desligado por padrão. Só existe no leiaute da produção
  // restrita: em production lança DpsInputError (falha fechada até a virada do leiaute).
  dest?: { cpf: string; name: string };
  // Leiaute de produção (chave `production_layout_v2` em nfse_runtime_flags). Desligada/ausente: leiaute de
  // 09/02/2026 (sem finNFSe/indDest, sem dest). Ligada: leiaute da produção restrita (NT009 Releases 1–2, previstas
  // para a produção em 07/12/2026). Reversível sem deploy. Só muda o leiaute; as regras de produção continuam.
  productionLayoutV2?: boolean;
  service: { nationalCode: string; description: string };
  amount: number; // 2 casas
};

export const SAMPLE: DpsInput = {
  environment: "test",
  cityIbge: "3106200",
  issuer: { docType: "cnpj", doc: "12345678000195", simplesOption: "3" },
  series: "1",
  number: 1,
  issuedAt: new Date("2026-12-01T13:00:00Z"),
  competence: "2026-12-01",
  taker: { docType: "cpf", doc: "12345678909", name: "Maria da Silva" },
  service: { nationalCode: "041201", description: "Tratamento odontológico – manutenção" },
  amount: 150,
};

export function dpsId(i: Pick<DpsInput, "cityIbge" | "issuer" | "series" | "number">): string {
  if (!/^\d{7}$/.test(i.cityIbge)) throw new DpsInputError("cityIbge deve ter 7 dígitos");
  const expected = i.issuer.docType === "cnpj" ? 14 : 11;
  if (!new RegExp(`^\\d{${expected}}$`).test(i.issuer.doc)) {
    throw new DpsInputError(`documento do emitente deve ter ${expected} dígitos`);
  }
  if (!/^\d{1,5}$/.test(i.series)) throw new DpsInputError("série deve ter de 1 a 5 dígitos");
  if (!Number.isInteger(i.number) || i.number < 1 || i.number > 999999999999999) {
    throw new DpsInputError("número da DPS deve ser inteiro entre 1 e 999999999999999");
  }
  const tipo = i.issuer.docType === "cnpj" ? "2" : "1";
  return "DPS" + i.cityIbge + tipo + i.issuer.doc.padStart(14, "0") +
    i.series.padStart(5, "0") + String(i.number).padStart(15, "0");
}

function brasiliaIso(d: Date): string {
  const local = new Date(d.getTime() - 3 * 3600_000);
  return local.toISOString().slice(0, 19) + "-03:00";
}

// totTrib conforme a situação no Simples (Anexo I: E0712 ME/EPP sem indTotTrib; E0713 não optante sem
// indTotTrib/pTotTribSN; E0710 MEI sem pTotTribSN). Produção nunca recebe percentual inventado.
function buildTotTrib(tot: Element, i: DpsInput, el: (p: Element, n: string, t?: string) => Element): void {
  const opt = i.issuer.simplesOption;
  if (opt === "2") {
    el(tot, "indTotTrib", "0");
    return;
  }
  if (opt === "1") {
    if (i.environment === "production") {
      throw new DpsInputError("não optante do Simples: tributos aproximados ainda não suportados em produção");
    }
    const p = el(tot, "pTotTrib");
    for (const n of ["pTotTribFed", "pTotTribEst", "pTotTribMun"]) el(p, n, "0.00");
    return;
  }
  const rate = i.issuer.approxTaxRate;
  if (rate === undefined || rate === null) {
    if (i.environment === "production") {
      throw new DpsInputError("alíquota aproximada do Simples (pTotTribSN) obrigatória em produção");
    }
    el(tot, "pTotTribSN", "0.00");
    return;
  }
  if (!Number.isFinite(rate) || rate < 0 || rate >= 100) {
    throw new DpsInputError("alíquota aproximada do Simples deve estar entre 0 e 99,99");
  }
  el(tot, "pTotTribSN", rate.toFixed(2));
}

export function buildDpsXml(i: DpsInput): string {
  const doc = new DOMImplementation().createDocument(NFSE_NS, "DPS", null);
  const root = doc.documentElement!;
  root.setAttribute("versao", "1.01");

  const el = (parent: Element, name: string, text?: string) => {
    const e = doc.createElementNS(NFSE_NS, name);
    if (text !== undefined) e.appendChild(doc.createTextNode(text));
    parent.appendChild(e);
    return e;
  };

  const inf = el(root, "infDPS");
  inf.setAttribute("Id", dpsId(i));
  el(inf, "tpAmb", i.environment === "production" ? "1" : "2");
  el(inf, "dhEmi", brasiliaIso(i.issuedAt));
  el(inf, "verAplic", "organiza-odonto-1.0");
  el(inf, "serie", i.series);
  el(inf, "nDPS", String(i.number));
  el(inf, "dCompet", i.competence);
  el(inf, "tpEmit", "1");
  // Leiaute novo (produção restrita desde 24/11/2026; produção com a chave production_layout_v2): finNFSe
  // (0 = NFS-e regular) aqui. O leiaute de 09/02/2026 recusa o campo.
  const newLayout = i.environment === "test" || i.productionLayoutV2 === true;
  if (newLayout) el(inf, "finNFSe", "0");
  el(inf, "cLocEmi", i.cityIbge);

  const prest = el(inf, "prest");
  el(prest, i.issuer.docType === "cnpj" ? "CNPJ" : "CPF", i.issuer.doc);
  if (i.issuer.municipalRegistration) el(prest, "IM", i.issuer.municipalRegistration);
  const reg = el(prest, "regTrib");
  el(reg, "opSimpNac", i.issuer.simplesOption);
  if (i.issuer.simplesOption === "3") el(reg, "regApTribSN", i.issuer.simplesApuracao ?? "1");
  el(reg, "regEspTrib", i.issuer.specialRegime ?? "0");

  const toma = el(inf, "toma");
  const takerLen = i.taker.docType === "cnpj" ? 14 : 11;
  if (!new RegExp(`^\\d{${takerLen}}$`).test(i.taker.doc)) {
    throw new DpsInputError(`documento do tomador deve ter ${takerLen} dígitos`);
  }
  el(toma, i.taker.docType === "cnpj" ? "CNPJ" : "CPF", i.taker.doc);
  el(toma, "xNome", sanitizeXmlText(i.taker.name));
  // Produção restrita: indDest obrigatório. 0 = destinatário é o próprio tomador; 1 = grupo dest informado.
  if (i.dest && !newLayout) {
    throw new DpsInputError("destinatário (dest) só existe no leiaute novo (produção restrita / production_layout_v2)");
  }
  if (newLayout) {
    if (i.dest) {
      if (!/^\d{11}$/.test(i.dest.cpf)) throw new DpsInputError("CPF do destinatário deve ter 11 dígitos");
      el(inf, "indDest", "1");
      const dest = el(inf, "dest");
      el(dest, "CPF", i.dest.cpf);
      el(dest, "xNome", sanitizeXmlText(i.dest.name));
    } else {
      el(inf, "indDest", "0");
    }
  }

  const serv = el(inf, "serv");
  el(el(serv, "locPrest"), "cLocPrestacao", i.cityIbge);
  const cServ = el(serv, "cServ");
  el(cServ, "cTribNac", i.service.nationalCode);
  el(cServ, "xDescServ", sanitizeXmlText(i.service.description));

  const valores = el(inf, "valores");
  el(el(valores, "vServPrest"), "vServ", i.amount.toFixed(2));
  const trib = el(valores, "trib");
  const tribMun = el(trib, "tribMun");
  el(tribMun, "tribISSQN", "1");
  el(tribMun, "tpRetISSQN", "1");
  buildTotTrib(el(trib, "totTrib"), i, el);

  return '<?xml version="1.0" encoding="UTF-8"?>' + new XMLSerializer().serializeToString(doc);
}
