import { assert, assertEquals } from "@std/assert";
import { applyTakerOverride, resolveTaker, validCnpj, validCpf } from "./taker.ts";

// Valores fictícios com DV válido.
const CPF_A = "52998224725";
const CPF_B = "11144477735";
const CNPJ = "11222333000181";

const PATIENT = { name: "Paciente Teste", cpf: CPF_B };
const PAYER = { payer_is_patient: false, payer_type: "PF", payer_name: "Pagador Teste", payer_cpf: CPF_A };

Deno.test("validCpf / validCnpj conferem dígitos verificadores", () => {
  assert(validCpf(CPF_A) && validCpf(CPF_B));
  assert(!validCpf("52998224724") && !validCpf("11111111111") && !validCpf("123"));
  assert(validCnpj(CNPJ));
  assert(!validCnpj("11222333000182") && !validCnpj("11111111111111") && !validCnpj(CPF_A));
});

Deno.test("pagador ≠ paciente com setting false (padrão): dest null", () => {
  const r = resolveTaker({ payment: PAYER, patient: PATIENT, sendPatientAsDest: false });
  assertEquals(r.source, "payer");
  assertEquals(r.taker, { docType: "cpf", doc: CPF_A, name: "Pagador Teste" });
  assertEquals(r.dest, null);
  assertEquals(r.problems, []);
});

Deno.test("setting true + paciente com CPF: dest = paciente", () => {
  const r = resolveTaker({ payment: PAYER, patient: PATIENT, sendPatientAsDest: true });
  assertEquals(r.dest, { cpf: CPF_B, name: "Paciente Teste" });
});

Deno.test("setting true sem CPF do paciente: dest null", () => {
  const r = resolveTaker({ payment: PAYER, patient: { name: "P", cpf: null }, sendPatientAsDest: true });
  assertEquals(r.dest, null);
  assertEquals(r.taker?.doc, CPF_A);
});

Deno.test("payer_is_patient=true: tomador = paciente, dest null mesmo com setting true", () => {
  const r = resolveTaker({
    payment: { ...PAYER, payer_is_patient: true },
    patient: PATIENT,
    sendPatientAsDest: true,
  });
  assertEquals(r.source, "patient");
  assertEquals(r.taker, { docType: "cpf", doc: CPF_B, name: "Paciente Teste" });
  assertEquals(r.dest, null);
});

Deno.test("sem pagador nem CPF do paciente: problems=['taker_document_missing']", () => {
  const r = resolveTaker({
    payment: { payer_is_patient: null, payer_type: null, payer_name: null, payer_cpf: null },
    patient: { name: "P", cpf: null },
    sendPatientAsDest: false,
  });
  assertEquals(r.problems, ["taker_document_missing"]);
  assertEquals(r.taker, null);
});

Deno.test("CPF com DV errado: taker_document_invalid", () => {
  const r = resolveTaker({
    payment: { ...PAYER, payer_cpf: "52998224724" },
    patient: PATIENT,
    sendPatientAsDest: false,
  });
  assertEquals(r.problems, ["taker_document_invalid"]);
});

Deno.test("sem nome: taker_name_missing", () => {
  const r = resolveTaker({
    payment: { payer_is_patient: true, payer_type: null, payer_name: null, payer_cpf: null },
    patient: { name: "  ", cpf: CPF_B },
    sendPatientAsDest: false,
  });
  assertEquals(r.problems, ["taker_name_missing"]);
});

Deno.test("payer_type 'PJ' com 14 dígitos: docType cnpj", () => {
  const r = resolveTaker({
    payment: { ...PAYER, payer_type: "PJ", payer_name: "Empresa Teste Ltda", payer_cpf: "11.222.333/0001-81" },
    patient: PATIENT,
    sendPatientAsDest: false,
  });
  assertEquals(r.taker, { docType: "cnpj", doc: CNPJ, name: "Empresa Teste Ltda" });
  assertEquals(r.problems, []);
});

Deno.test("pagador = paciente pelo mesmo CPF (payer_is_patient false): dest null", () => {
  const r = resolveTaker({
    payment: { ...PAYER, payer_cpf: CPF_B },
    patient: PATIENT,
    sendPatientAsDest: true,
  });
  assertEquals(r.taker?.doc, CPF_B);
  assertEquals(r.dest, null);
});

Deno.test("applyTakerOverride revalida e preserva o formato", () => {
  const base = resolveTaker({ payment: PAYER, patient: PATIENT, sendPatientAsDest: true });
  assertEquals(applyTakerOverride(base, undefined), base);
  const ok = applyTakerOverride(base, { docType: "cnpj", doc: CNPJ, name: "Empresa" });
  assertEquals(ok.taker, { docType: "cnpj", doc: CNPJ, name: "Empresa" });
  assertEquals(ok.problems, []);
  assertEquals(ok.dest, base.dest);
  const bad = applyTakerOverride(base, { docType: "cpf", doc: "123", name: "X" });
  assertEquals(bad.taker, null);
  assertEquals(bad.problems, ["taker_document_invalid"]);
  // override igual ao paciente: dest redundante some
  assertEquals(applyTakerOverride(base, { docType: "cpf", doc: CPF_B, name: "Paciente" }).dest, null);
});

Deno.test("tomador inválido: candidate traz o documento/nome selecionados (DV errado) com taker null", () => {
  const r = resolveTaker({
    payment: { ...PAYER, payer_cpf: "529.982.247-24" },
    patient: PATIENT,
    sendPatientAsDest: false,
  });
  assertEquals(r.taker, null);
  assertEquals(r.source, "payer");
  assertEquals(r.candidate, { docType: "cpf", doc: "52998224724", name: "Pagador Teste" });
});

Deno.test("sem pagador nem paciente: candidate com strings vazias", () => {
  const r = resolveTaker({
    payment: { payer_is_patient: null, payer_type: null, payer_name: null, payer_cpf: null },
    patient: null,
    sendPatientAsDest: false,
  });
  assertEquals(r.taker, null);
  assertEquals(r.candidate, { docType: "cpf", doc: "", name: "" });
});

Deno.test("payer_type PJ: candidate.docType cnpj mesmo com problema", () => {
  const r = resolveTaker({
    payment: { ...PAYER, payer_type: "PJ", payer_cpf: "52998224725" },
    patient: PATIENT,
    sendPatientAsDest: false,
  });
  assertEquals(r.problems, ["taker_document_invalid"]);
  assertEquals(r.candidate.docType, "cnpj");
  assertEquals(r.candidate.doc, "52998224725");
});
