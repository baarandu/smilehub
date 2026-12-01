// Verifica a assinatura com o xmlsec1 (validador independente do xml-crypto).
export async function verifyXmlsec(
  xml: string,
  certPemPath: string,
  refLocalName: "infDPS" | "infPedReg" = "infDPS",
  opts: { signatureOnly?: boolean } = {},
): Promise<{ ok: boolean; stderr: string }> {
  const file = await Deno.makeTempFile({ suffix: ".xml" });
  await Deno.writeTextFile(file, xml);
  const out = await new Deno.Command("xmlsec1", {
    args: opts.signatureOnly
      // Só a assinatura (sem cadeia): para leafs ICP-Brasil que não são autoassinados.
      ? ["--verify", "--insecure", "--id-attr:Id", refLocalName, "--pubkey-cert-pem", certPemPath, file]
      : ["--verify", "--id-attr:Id", refLocalName, "--trusted-pem", certPemPath, file],
    stdout: "null",
    stderr: "piped",
  }).output();
  await Deno.remove(file);
  return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
}
