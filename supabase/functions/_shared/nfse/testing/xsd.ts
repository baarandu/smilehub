// Valida XML contra o XSD oficial da DPS usando xmllint.
const XSD = new URL("../xsd/DPS_v1.01.xsd", import.meta.url).pathname;

export async function validateXsd(xml: string): Promise<{ ok: boolean; stderr: string }> {
  const file = await Deno.makeTempFile({ suffix: ".xml" });
  await Deno.writeTextFile(file, xml);
  const out = await new Deno.Command("xmllint", { args: ["--noout", "--schema", XSD, file], stdout: "null", stderr: "piped" }).output();
  await Deno.remove(file);
  return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
}
