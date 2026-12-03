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

const TAKER_CNPJ = { docType: "cnpj" as const, doc: "11222333000181", name: "Empresa Teste Ltda" };
const DEST = { cpf: "52998224725", name: "Paciente Teste" };

Deno.test("tomador CNPJ sai em toma/CNPJ e valida no XSD (produção e prodrest)", async () => {
  const test = buildDpsXml({ ...SAMPLE, taker: TAKER_CNPJ });
  assertStringIncludes(test, "<toma><CNPJ>11222333000181</CNPJ><xNome>Empresa Teste Ltda</xNome></toma>");
  assertEquals((await validateXsd(test, "dpsProdRest")).ok, true);
  const prod = buildDpsXml({
    ...SAMPLE,
    environment: "production",
    issuer: { ...SAMPLE.issuer, approxTaxRate: 6 },
    taker: TAKER_CNPJ,
  });
  assertStringIncludes(prod, "<toma><CNPJ>11222333000181</CNPJ>");
  const r = await validateXsd(prod, "dps");
  assertEquals(r.ok, true, r.stderr);
});

Deno.test("documento do tomador com tamanho errado para o tipo lança DpsInputError", () => {
  assertThrows(() => buildDpsXml({ ...SAMPLE, taker: { ...TAKER_CNPJ, doc: "12345678909" } }), DpsInputError);
  assertThrows(() => buildDpsXml({ ...SAMPLE, taker: { docType: "cpf", doc: "11222333000181", name: "X" } }), DpsInputError);
});

Deno.test("sem dest: indDest=0 e nenhum <dest>", () => {
  const xml = buildDpsXml(SAMPLE);
  assertStringIncludes(xml, "<indDest>0</indDest><serv>");
  assertEquals(xml.includes("<dest>"), false);
});

Deno.test("com dest em teste: indDest=1 seguido de <dest><CPF>…</CPF><xNome>…</xNome></dest>, válido em xsd/prodrest", async () => {
  const xml = buildDpsXml({ ...SAMPLE, dest: DEST });
  assertStringIncludes(xml, "<indDest>1</indDest><dest><CPF>52998224725</CPF><xNome>Paciente Teste</xNome></dest><serv>");
  const r = await validateXsd(xml, "dpsProdRest");
  assertEquals(r.ok, true, r.stderr);
});

Deno.test("dest em produção lança DpsInputError", () => {
  assertThrows(
    () => buildDpsXml({ ...SAMPLE, environment: "production", issuer: { ...SAMPLE.issuer, approxTaxRate: 6 }, dest: DEST }),
    DpsInputError,
  );
});

Deno.test("approxTaxRate 6.5 → <pTotTribSN>6.50</pTotTribSN>", () => {
  assertStringIncludes(buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, approxTaxRate: 6.5 } }), "<pTotTribSN>6.50</pTotTribSN>");
});

Deno.test("simplesApuracao '2' → <regApTribSN>2</regApTribSN>", () => {
  assertStringIncludes(buildDpsXml({ ...SAMPLE, issuer: { ...SAMPLE.issuer, simplesApuracao: "2" } }), "<regApTribSN>2</regApTribSN>");
});

// Leiaute de produção reversível (NT009 Releases 1–2 entram em produção em 07/12/2026).
// Referência gravada com o código ANTES da mudança (03/12/2026): chave desligada = byte a byte igual.
const GOLDEN = new URL("./testing/golden/", import.meta.url);
const PROD = { ...SAMPLE, environment: "production" as const, issuer: { ...SAMPLE.issuer, approxTaxRate: 7.98 } };
const asProd = (testXml: string) => testXml.replace("<tpAmb>2</tpAmb>", "<tpAmb>1</tpAmb>");

Deno.test("chave desligada (ausente ou false): XML de produção idêntico ao de antes da mudança", async () => {
  const cpf = await Deno.readTextFile(new URL("dps_producao_cpf.xml", GOLDEN));
  const cnpj = await Deno.readTextFile(new URL("dps_producao_cnpj.xml", GOLDEN));
  const tomaCnpj = { docType: "cnpj" as const, doc: "11222333000181", name: "Empresa Teste Ltda" };
  assertEquals(buildDpsXml(PROD), cpf);
  assertEquals(buildDpsXml({ ...PROD, productionLayoutV2: false }), cpf);
  assertEquals(buildDpsXml({ ...PROD, taker: tomaCnpj }), cnpj);
  assertEquals(buildDpsXml({ ...PROD, taker: tomaCnpj, productionLayoutV2: false }), cnpj);
});

Deno.test("chave desligada: destinatário em produção continua recusado", () => {
  assertThrows(() => buildDpsXml({ ...PROD, dest: DEST }), DpsInputError);
  assertThrows(() => buildDpsXml({ ...PROD, dest: DEST, productionLayoutV2: false }), DpsInputError);
});

Deno.test("chave ligada: XML de produção = XML de teste, só muda tpAmb (sem e com destinatário)", async () => {
  const on = buildDpsXml({ ...PROD, productionLayoutV2: true });
  assertEquals(on, asProd(buildDpsXml({ ...PROD, environment: "test" })));
  assertStringIncludes(on, "<tpAmb>1</tpAmb>");
  assertStringIncludes(on, "<tpEmit>1</tpEmit><finNFSe>0</finNFSe><cLocEmi>");
  assertStringIncludes(on, "<indDest>0</indDest><serv>");
  const r = await validateXsd(on, "dpsProdRest");
  assertEquals(r.ok, true, r.stderr);

  const withDest = buildDpsXml({ ...PROD, dest: DEST, productionLayoutV2: true });
  assertEquals(withDest, asProd(buildDpsXml({ ...PROD, environment: "test", dest: DEST })));
  assertStringIncludes(withDest, "<indDest>1</indDest><dest><CPF>52998224725</CPF>");
  const r2 = await validateXsd(withDest, "dpsProdRest");
  assertEquals(r2.ok, true, r2.stderr);
});

Deno.test("chave ligada não relaxa as regras de produção (alíquota aproximada obrigatória para ME/EPP)", () => {
  assertThrows(() => buildDpsXml({ ...SAMPLE, environment: "production", productionLayoutV2: true }), DpsInputError);
});
