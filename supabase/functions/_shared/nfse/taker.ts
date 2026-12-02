// Resolução do tomador da NFS-e: pagador (CPF/CNPJ) ou, sem pagador, o paciente.
// O destinatário (dest) é opcional e só sai com a configuração do emissor ligada.
import { sanitizeXmlText } from "./sanitize.ts";

export type TakerProblem = "taker_document_missing" | "taker_document_invalid" | "taker_name_missing";
export type Taker = { docType: "cpf" | "cnpj"; doc: string; name: string };
export type Dest = { cpf: string; name: string };
export type ResolvedTaker = {
  taker: Taker | null; // só não nulo quando válido
  candidate: Taker; // o que foi selecionado (só dígitos, sem validar); strings vazias se nada disponível
  dest: Dest | null;
  source: "payer" | "patient";
  problems: TakerProblem[];
};

const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");

export function validCpf(s: string): boolean {
  if (!/^\d{11}$/.test(s) || /^(\d)\1{10}$/.test(s)) return false;
  for (const n of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(s[i]) * (n + 1 - i);
    const dv = (sum * 10) % 11 % 10;
    if (dv !== Number(s[n])) return false;
  }
  return true;
}

export function validCnpj(s: string): boolean {
  if (!/^\d{14}$/.test(s) || /^(\d)\1{13}$/.test(s)) return false;
  for (const n of [12, 13]) {
    let sum = 0;
    let w = n - 7;
    for (let i = 0; i < n; i++) {
      sum += Number(s[i]) * w;
      w = w === 2 ? 9 : w - 1;
    }
    const r = sum % 11;
    const dv = r < 2 ? 0 : 11 - r;
    if (dv !== Number(s[n])) return false;
  }
  return true;
}

function build(docType: "cpf" | "cnpj", rawDoc: string | null | undefined, rawName: string | null | undefined) {
  const doc = digits(rawDoc);
  const name = sanitizeXmlText(rawName ?? "");
  const problems: TakerProblem[] = [];
  if (!doc) problems.push("taker_document_missing");
  else if (!(docType === "cnpj" ? validCnpj(doc) : validCpf(doc))) problems.push("taker_document_invalid");
  if (!name) problems.push("taker_name_missing");
  const candidate: Taker = { docType, doc, name };
  return { taker: problems.length ? null : candidate, candidate, problems };
}

export function resolveTaker(input: {
  payment: {
    payer_is_patient: boolean | null;
    payer_type: string | null;
    payer_name: string | null;
    payer_cpf: string | null; // já decifrado
  };
  patient: { name: string; cpf: string | null } | null;
  sendPatientAsDest: boolean;
}): ResolvedTaker {
  const { payment: p, patient } = input;
  const hasPayer = p.payer_is_patient !== true && (!!p.payer_name?.trim() || !!digits(p.payer_cpf));
  if (!hasPayer) {
    const { taker, candidate, problems } = build("cpf", patient?.cpf, patient?.name);
    return { taker, candidate, dest: null, source: "patient", problems };
  }
  const payerDoc = digits(p.payer_cpf);
  const docType = p.payer_type === "PJ" || payerDoc.length === 14 ? "cnpj" : "cpf";
  const { taker, candidate, problems } = build(docType, payerDoc, p.payer_name);
  let dest: Dest | null = null;
  const patientCpf = digits(patient?.cpf);
  if (input.sendPatientAsDest && patient && validCpf(patientCpf) && patientCpf !== payerDoc) {
    const name = sanitizeXmlText(patient.name);
    if (name) dest = { cpf: patientCpf, name };
  }
  return { taker, candidate, dest, source: "payer", problems };
}

export function applyTakerOverride(
  resolved: ResolvedTaker,
  override: { docType: "cpf" | "cnpj"; doc: string; name: string } | undefined,
): ResolvedTaker {
  if (!override) return resolved;
  const { taker, problems } = build(override.docType, override.doc, override.name);
  // Se o tomador editado passa a ser a própria pessoa do dest, o dest some (seria redundante).
  const dest = resolved.dest && taker && taker.doc === resolved.dest.cpf ? null : resolved.dest;
  return { ...resolved, taker, dest, problems };
}
