import { assert, assertEquals, assertFalse, assertStringIncludes, assertThrows } from "@std/assert";
import { parsePfx } from "./pfx.ts";
import { makeTestCert } from "./testing/fixtures.ts";
import { signXml } from "./sign.ts";
import { validateXsd } from "./testing/xsd.ts";
import { verifyXmlsec } from "./testing/xmlsec.ts";
import {
  buildCancelEventXml,
  cancelEventId,
  type CancelEventInput,
  EventoInputError,
  normalizeJustificativa,
} from "./evento.ts";

const CHAVE = "3106200" + "2".repeat(43);
const BASE: CancelEventInput = {
  chaveAcesso: CHAVE,
  cnpjOrCpf: { type: "cnpj", value: "12345678000195" },
  environment: "test",
  seq: 1,
  motivo: "1",
  justificativa: "Nota emitida com valor errado – teste",
  at: new Date("2026-12-01T13:00:00Z"),
};

const fx = await makeTestCert({ cn: "CLINICA TESTE", cnpj: "12345678000195" });
const { keyPem, certPem } = parsePfx(fx.pfx, fx.password);

Deno.test("evento de cancelamento sem assinatura é válido no XSD pedRegEvento", async () => {
  const r = await validateXsd(buildCancelEventXml(BASE), "pedRegEvento");
  assert(r.ok, r.stderr);
});

Deno.test("evento assinado: válido no XSD e verificado pelo xmlsec1", async () => {
  const signed = signXml(buildCancelEventXml(BASE), "infPedReg", keyPem, certPem);
  const x = await validateXsd(signed, "pedRegEvento");
  assert(x.ok, x.stderr);
  const s = await verifyXmlsec(signed, fx.certPemPath, "infPedReg");
  assert(s.ok, s.stderr);
  assertStringIncludes(signed, `URI="#${cancelEventId(CHAVE)}"`);
});

Deno.test("evento adulterado falha no xmlsec1", async () => {
  const signed = signXml(buildCancelEventXml(BASE), "infPedReg", keyPem, certPem);
  const tampered = signed.replace("<cMotivo>1</cMotivo>", "<cMotivo>2</cMotivo>");
  assert(tampered !== signed);
  assertFalse((await verifyXmlsec(tampered, fx.certPemPath, "infPedReg")).ok);
});

Deno.test("estrutura: Id PRE+chave+101101, tpAmb 2, CNPJAutor, dhEvento em -03:00, e101101", () => {
  const xml = buildCancelEventXml(BASE);
  assertEquals(cancelEventId(CHAVE), "PRE" + CHAVE + "101101");
  assertStringIncludes(xml, `<infPedReg Id="PRE${CHAVE}101101">`);
  assertStringIncludes(xml, "<tpAmb>2</tpAmb>");
  assertStringIncludes(xml, "<dhEvento>2026-12-01T10:00:00-03:00</dhEvento>");
  assertStringIncludes(xml, "<CNPJAutor>12345678000195</CNPJAutor>");
  assertStringIncludes(xml, `<chNFSe>${CHAVE}</chNFSe>`);
  assertStringIncludes(xml, "<e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>1</cMotivo>");
  assertStringIncludes(xml, "<xMotivo>Nota emitida com valor errado - teste</xMotivo>");
  assertStringIncludes(xml, 'versao="1.01"');
});

Deno.test("autor CPF e motivo 9 válidos no XSD", async () => {
  const xml = buildCancelEventXml({ ...BASE, cnpjOrCpf: { type: "cpf", value: "12345678909" }, motivo: "9" });
  assertStringIncludes(xml, "<CPFAutor>12345678909</CPFAutor>");
  const r = await validateXsd(xml, "pedRegEvento");
  assert(r.ok, r.stderr);
});

Deno.test("justificativa: controle removido, quebras viram espaço, aspas tipográficas normalizadas", async () => {
  const j = "  Serviço\u0001 não\r\n prestado “de fato”  ";
  assertEquals(normalizeJustificativa(j), 'Serviço não prestado "de fato"');
  const xml = buildCancelEventXml({ ...BASE, justificativa: j });
  assertFalse(xml.includes("\u0001"));
  const r = await validateXsd(xml, "pedRegEvento");
  assert(r.ok, r.stderr);
});

Deno.test("entradas inválidas lançam EventoInputError", () => {
  const bad: Partial<CancelEventInput>[] = [
    { chaveAcesso: "123" },
    { cnpjOrCpf: { type: "cnpj", value: "123" } },
    { cnpjOrCpf: { type: "cpf", value: "12345678000195" } },
    { justificativa: "curta demais" },
    { justificativa: "x".repeat(256) },
    { justificativa: "Emoji não é aceito 😀 aqui" },
    // deno-lint-ignore no-explicit-any
    { motivo: "3" as any },
    { seq: 0 },
  ];
  for (const b of bad) assertThrows(() => buildCancelEventXml({ ...BASE, ...b }), EventoInputError);
});
