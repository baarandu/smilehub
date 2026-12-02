// Valida XML contra os XSDs oficiais (DPS ou pedido de registro de evento) usando xmllint.
const SCHEMAS = {
  dps: new URL("../xsd/DPS_v1.01.xsd", import.meta.url).pathname,
  pedRegEvento: new URL("../xsd/pedRegEvento_v1.01.xsd", import.meta.url).pathname,
  // Leiaute da produção restrita (tpAmb=2), 24/11/2026.
  dpsProdRest: new URL("../xsd/prodrest/DPS_v1.01.xsd", import.meta.url).pathname,
  pedRegEventoProdRest: new URL("../xsd/prodrest/pedRegEvento_v1.01.xsd", import.meta.url).pathname,
};

export async function validateXsd(
  xml: string,
  schema: keyof typeof SCHEMAS = "dps",
): Promise<{ ok: boolean; stderr: string }> {
  // "dps"/"pedRegEvento" seguem o ambiente do próprio XML: tpAmb=2 (produção restrita) usa o leiaute novo.
  if (/<tpAmb>2<\/tpAmb>/.test(xml)) {
    if (schema === "dps") schema = "dpsProdRest";
    else if (schema === "pedRegEvento") schema = "pedRegEventoProdRest";
  }
  const file = await Deno.makeTempFile({ suffix: ".xml" });
  await Deno.writeTextFile(file, xml);
  const out = await new Deno.Command("xmllint", {
    args: ["--noout", "--schema", SCHEMAS[schema], file],
    stdout: "null",
    stderr: "piped",
  }).output();
  await Deno.remove(file);
  return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
}
