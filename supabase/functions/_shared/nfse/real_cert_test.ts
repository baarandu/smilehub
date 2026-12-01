// Validação opcional com o A1 real. Só roda com NFSE_REAL_PFX_PATH (e NFSE_REAL_PFX_PASSWORD) definidos.
// Nunca imprime subject, documento, PEM ou senha.
import { assert } from "@std/assert";
import { assertCertUsable, parsePfx } from "./pfx.ts";
import { buildDpsXml, SAMPLE } from "./dps.ts";
import { signXml } from "./sign.ts";
import { verifyXmlsec } from "./testing/xmlsec.ts";

Deno.test({
  name: "certificado A1 real: lê, é utilizável e assina DPS verificável no xmlsec1",
  ignore: !Deno.env.get("NFSE_REAL_PFX_PATH"),
  fn: async () => {
    const pfx = await Deno.readFile(Deno.env.get("NFSE_REAL_PFX_PATH")!);
    const c = parsePfx(pfx, Deno.env.get("NFSE_REAL_PFX_PASSWORD") ?? "");
    const now = new Date();
    assert((c.cnpj ?? c.cpf) !== null, "documento não encontrado no certificado");
    assert(c.clientAuth === true, "certificado sem clientAuth");
    assert(c.validUntil > now, "certificado vencido");
    assertCertUsable(c, now);

    const signed = signXml(buildDpsXml(SAMPLE), "infDPS", c.keyPem, c.certPem);
    const leaf = await Deno.makeTempFile({ suffix: ".pem" });
    try {
      await Deno.writeTextFile(leaf, c.certPem);
      const r = await verifyXmlsec(signed, leaf, "infDPS", { signatureOnly: true });
      assert(r.ok, "xmlsec1 rejeitou a assinatura");
    } finally {
      await Deno.remove(leaf);
    }
    const days = Math.floor((c.validUntil.getTime() - now.getTime()) / 86_400_000);
    console.log(`ok: documento lido, validade em ${days} dias`);
  },
});
