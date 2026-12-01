import { assert, assertEquals } from "@std/assert";
import { auditMeta, certExpired } from "./guards.ts";

const NOW = new Date("2026-12-01T15:00:00Z");

Deno.test("certExpired: passado vence, futuro não, sem data não bloqueia", () => {
  assertEquals(certExpired({ cert_valid_until: "2026-12-01T14:59:59Z" }, NOW), true);
  assertEquals(certExpired({ cert_valid_until: "2025-01-01T00:00:00Z" }, NOW), true);
  assertEquals(certExpired({ cert_valid_until: "2026-12-01T15:00:01Z" }, NOW), false);
  assertEquals(certExpired({ cert_valid_until: null }, NOW), false);
  assertEquals(certExpired({}, NOW), false);
  assertEquals(certExpired({ cert_valid_until: "lixo" }, NOW), false);
});

Deno.test("auditMeta: usa meta quando há; senão o status", () => {
  assertEquals(
    auditMeta({ ok: true, status: 201, data: { v: "x" }, meta: { httpStatus: 201, responseKeys: ["v"] } }),
    { http_status: 201, response_keys: ["v"] },
  );
  assertEquals(auditMeta({ ok: false, status: 503, kind: "unavailable", codes: [] }), { http_status: 503, response_keys: [] });
});

Deno.test('auditMeta inclui net_error quando houver', () => {
  const m = auditMeta({ ok: false, status: 0, kind: 'network', codes: [], meta: { httpStatus: 0, responseKeys: [], netError: 'TypeError: x' } });
  assertEquals(m, { http_status: 0, response_keys: [], net_error: 'TypeError: x' });
});

Deno.test('auditMeta inclui kind e códigos (só os códigos, nunca a mensagem) em falhas', () => {
  const m = auditMeta({ ok: false, status: 0, kind: 'client_config', codes: [{ code: 'RELAY_401', message: 'segredo?' }], meta: { httpStatus: 0, responseKeys: [] } });
  assertEquals(m.kind, 'client_config');
  assertEquals(m.codes, ['RELAY_401']);
  assert(!JSON.stringify(m).includes('segredo'));
});
