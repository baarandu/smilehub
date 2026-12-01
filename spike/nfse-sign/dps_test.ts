import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { buildDpsXml, dpsId, SAMPLE } from "./dps.ts";
import { validateXsd } from "./xsd_helper.ts";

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

Deno.test("DPS mínima é válida no XSD oficial v1.01", async () => {
  const r = await validateXsd(buildDpsXml(SAMPLE));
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
