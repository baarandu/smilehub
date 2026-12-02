import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { buildDpsXml, dpsId, DpsInputError, SAMPLE } from "./dps.ts";
import { validateXsd } from "./testing/xsd.ts";

Deno.test("dpsId com CNPJ tem 45 caracteres e segue a regra de formação", () => {
  const id = dpsId(SAMPLE);
  assertEquals(id, "DPS3106200" + "2" + "12345678000195" + "00001" + "000000000000001");
  assertEquals(id.length, 45);
});

Deno.test("dpsId com CPF (zero à esquerda) completa com 000", () => {
  const id = dpsId({ ...SAMPLE, issuer: { ...SAMPLE.issuer, docType: "cpf", doc: "01234567890" } });
  assertStringIncludes(id, "1" + "00001234567890");
  assertEquals(id.length, 45);
});

Deno.test("dpsId rejeita entradas inválidas", () => {
  assertThrows(() => dpsId({ ...SAMPLE, series: "123456" }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, series: "" }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, series: "1a" }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, issuer: { ...SAMPLE.issuer, doc: "1234567800019" } }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, issuer: { ...SAMPLE.issuer, docType: "cpf", doc: "12345678000195" } }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, number: 0 }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, number: 1.5 }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, number: 1e15 }), DpsInputError);
  assertThrows(() => dpsId({ ...SAMPLE, cityIbge: "310620" }), DpsInputError);
});

Deno.test("DPS mínima é válida no XSD oficial v1.01", async () => {
  const r = await validateXsd(buildDpsXml(SAMPLE));
  assert(r.ok, r.stderr);
});

Deno.test("environment define tpAmb (production=1, test=2)", () => {
  assertStringIncludes(buildDpsXml({ ...SAMPLE, environment: "production", issuer: { ...SAMPLE.issuer, approxTaxRate: 6 } }), "<tpAmb>1</tpAmb>");
  assertStringIncludes(buildDpsXml({ ...SAMPLE, environment: "test" }), "<tpAmb>2</tpAmb>");
});

Deno.test("inscrição municipal e regime especial saem na DPS e validam no XSD", async () => {
  const xml = buildDpsXml({
    ...SAMPLE,
    issuer: { ...SAMPLE.issuer, municipalRegistration: "12345", specialRegime: "5" },
  });
  assertStringIncludes(xml, "<IM>12345</IM>");
  assertStringIncludes(xml, "<regEspTrib>5</regEspTrib>");
  const r = await validateXsd(xml);
  assert(r.ok, r.stderr);
});

Deno.test("tomador com & < \" é escapado e continua válido", async () => {
  const xml = buildDpsXml({ ...SAMPLE, taker: { ...SAMPLE.taker, name: 'Silva & Filhos <Ltda> "X"' } });
  const r = await validateXsd(xml);
  assert(r.ok, r.stderr);
  assertStringIncludes(xml, "&amp;");
  assertStringIncludes(xml, "&lt;");
});

Deno.test("dhEmi sai com fuso -03:00 e sem milissegundos", () => {
  const xml = buildDpsXml({ ...SAMPLE, issuedAt: new Date("2026-12-01T13:30:05Z") });
  assertStringIncludes(xml, "<dhEmi>2026-12-01T10:30:05-03:00</dhEmi>");
});

Deno.test("DPS de teste (tpAmb=2) valida no XSD da produção restrita e traz finNFSe=0 logo após tpEmit", async () => {
  const xml = buildDpsXml({ ...SAMPLE, environment: "test" });
  const r = await validateXsd(xml, "dpsProdRest");
  assertEquals(r.ok, true, r.stderr);
  assertEquals(/<tpEmit>1<\/tpEmit><finNFSe>0<\/finNFSe><cLocEmi>/.test(xml), true);
});

Deno.test("DPS de produção (tpAmb=1) segue o leiaute atual: sem finNFSe e valida no XSD de produção", async () => {
  const xml = buildDpsXml({ ...SAMPLE, environment: "production", issuer: { ...SAMPLE.issuer, approxTaxRate: 6 } });
  assertEquals(xml.includes("finNFSe"), false);
  const r = await validateXsd(xml, "dps");
  assertEquals(r.ok, true, r.stderr);
});

Deno.test("Simples ME/EPP (opSimpNac 3): regApTribSN entre opSimpNac e regEspTrib (padrão 1; E0166)", async () => {
  for (const environment of ["test", "production"] as const) {
    const xml = buildDpsXml({ ...SAMPLE, environment, issuer: { ...SAMPLE.issuer, approxTaxRate: 6 } });
    assert(/<opSimpNac>3<\/opSimpNac><regApTribSN>1<\/regApTribSN><regEspTrib>0<\/regEspTrib>/.test(xml));
    assertEquals((await validateXsd(xml)).ok, true);
  }
  const x2 = buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, simplesApuracao: "2" } });
  assert(x2.includes("<regApTribSN>2</regApTribSN>"));
  const naoOptante = buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, simplesOption: "1" } });
  assertEquals(naoOptante.includes("regApTribSN"), false);
});

Deno.test("totTrib por situação no Simples (E0712/E0713/E0710)", async () => {
  // ME/EPP: pTotTribSN, nunca indTotTrib
  const me = buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, approxTaxRate: 15.5 } });
  assert(me.includes("<totTrib><pTotTribSN>15.50</pTotTribSN></totTrib>"));
  assertEquals(me.includes("indTotTrib"), false);
  assertEquals((await validateXsd(me)).ok, true);
  // ME/EPP no teste sem alíquota: 0.00 (nota sem validade fiscal)
  assert(buildDpsXml(SAMPLE).includes("<pTotTribSN>0.00</pTotTribSN>"));
  // MEI: indTotTrib, nunca pTotTribSN
  const mei = buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, simplesOption: "2" } });
  assert(mei.includes("<totTrib><indTotTrib>0</indTotTrib></totTrib>"));
  assertEquals((await validateXsd(mei)).ok, true);
  // Não optante: nem indTotTrib nem pTotTribSN -> pTotTrib
  const no = buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, simplesOption: "1" } });
  assert(no.includes("<pTotTrib><pTotTribFed>0.00</pTotTribFed><pTotTribEst>0.00</pTotTribEst><pTotTribMun>0.00</pTotTribMun></pTotTrib>"));
  assertEquals(/indTotTrib|pTotTribSN/.test(no), false);
  assertEquals((await validateXsd(no)).ok, true);
});

Deno.test("produção nunca declara tributos inventados: ME/EPP sem alíquota e não optante lançam", () => {
  assertThrows(() => buildDpsXml({ ...SAMPLE, environment: "production" }), DpsInputError);
  assertThrows(() => buildDpsXml({ ...SAMPLE, environment: "production", issuer: { ...SAMPLE.issuer, simplesOption: "1", approxTaxRate: 10 } }), DpsInputError);
  assertThrows(() => buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, approxTaxRate: 100 } }), DpsInputError);
});
