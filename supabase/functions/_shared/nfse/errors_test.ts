import { assertEquals } from '@std/assert';
import { friendlyMessage, parseErrorBody } from './errors.ts';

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
