import { assertEquals } from '@std/assert';
import { displayMessage, friendlyMessage, parseErrorBody } from './errors.ts';

Deno.test('friendlyMessage: certificado E1200-E1209', () => {
  for (let i = 1200; i <= 1209; i++) {
    assertEquals(friendlyMessage(`E${i}`).toLowerCase().includes('certificado'), true);
  }
});
Deno.test('friendlyMessage: emitente diferente do prestador', () => {
  for (const c of ['E1282', 'E1285']) {
    assertEquals(friendlyMessage(c).toLowerCase().includes('prestador'), true);
  }
});
Deno.test('friendlyMessage: E0129 e desconhecido', () => {
  assertEquals(friendlyMessage('E0129').length > 0, true);
  assertEquals(friendlyMessage('E9999'), 'Erro E9999 retornado pela Receita/Prefeitura');
});
Deno.test('parseErrorBody: formatos aceitos', () => {
  assertEquals(parseErrorBody({ erros: [{ Codigo: 'E1', Descricao: 'a' }, { Codigo: 'E2', Descricao: 'b' }] }),
    [{ code: 'E1', message: 'a' }, { code: 'E2', message: 'b' }]);
  assertEquals(parseErrorBody({ erro: { Codigo: 'E3', Descricao: 'c' } }), [{ code: 'E3', message: 'c' }]);
  assertEquals(parseErrorBody({ erros: [{ codigo: 'E4', descricao: 'd' }] }), [{ code: 'E4', message: 'd' }]);
  assertEquals(parseErrorBody({ erro: { codigo: 'E5', descricao: 'e' } }), [{ code: 'E5', message: 'e' }]);
});
Deno.test('parseErrorBody: nunca lança', () => {
  for (const b of [null, undefined, 'x', 42, [], {}, { erros: 'x' }, { erros: [null, 1] }, { erro: null }]) {
    assertEquals(parseErrorBody(b), []);
  }
});

Deno.test('parseErrorBody junta Descricao e Complemento', () => {
  const c = parseErrorBody({ erros: [{ Codigo: 'E1235', Descricao: 'Falha no esquema XML', Complemento: "O elemento 'xyz' é inválido" }] });
  assertEquals(c, [{ code: 'E1235', message: "Falha no esquema XML — O elemento 'xyz' é inválido" }]);
});

Deno.test('displayMessage: amigável quando mapeado; senão o texto do governo (limpo, ≤ 500); senão genérico', () => {
  assertEquals(displayMessage({ code: 'E1282', message: 'x' }), friendlyMessage('E1282'));
  assertEquals(displayMessage({ code: 'E1235', message: 'Falha\u0000 no\nesquema' }), 'E1235: Falha no esquema');
  assertEquals(displayMessage({ code: 'E1235', message: 'a'.repeat(900) }).length <= 500, true);
  assertEquals(displayMessage({ code: 'E9999', message: '' }), 'Erro E9999 retornado pela Receita/Prefeitura');
});

Deno.test('parseErrorBody: "erro" como lista (resposta de eventos) e chaves minúsculas', () => {
  const c = parseErrorBody({
    tipoAmbiente: 2,
    erro: [{ codigo: 'E0840', descricao: 'Evento já registrado', complemento: 'x' }, { Codigo: 'E1', Descricao: 'y' }],
  });
  assertEquals(c.map((e) => e.code), ['E0840', 'E1']);
  assertEquals(c[0].message, 'Evento já registrado — x');
});

Deno.test('parseErrorBody: "erros"/"erro" com objeto aninhado em mensagem/descricao como string', () => {
  assertEquals(parseErrorBody({ erro: 'Falha interna' }), [{ code: 'SEM_CODIGO', message: 'Falha interna' }]);
});

Deno.test('parseErrorBody: formato desconhecido de "erro" vira SEM_CODIGO com chaves e textos (diagnóstico)', () => {
  const c = parseErrorBody({ erro: { Mensagem: 'Falha ao registrar evento', Detalhe: { Motivo: 'x' }, n: 3 } });
  assertEquals(c.length, 1);
  assertEquals(c[0].code, 'SEM_CODIGO');
  assertEquals(c[0].message.includes('Falha ao registrar evento'), true);
  assertEquals(c[0].message.includes('Motivo'), true);
  assertEquals(c[0].message.includes('[Mensagem,Detalhe,n]'), true);
});

Deno.test('E0120 (IM não cadastrada no CNC NFS-e do município): mensagem orienta deixar a inscrição em branco', () => {
  // texto real devolvido pela produção restrita em 03/12/2026 (Itacaré, DPS nº 8)
  const c = { code: 'E0120', message: 'IM do prestador não deve ser informado, pois não existem informações complementares registradas no CNC NFS-e do município emissor informado na DPS.' };
  const m = displayMessage(c);
  assertEquals(m.includes('Inscrição municipal'), true);
  assertEquals(m.includes('em branco'), true);
  assertEquals(m.startsWith('E0120'), false);
});
