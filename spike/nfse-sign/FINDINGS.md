# Fase 0 — Achados do spike de assinatura da DPS (2026-12-01)

## Veredito

**A abordagem segue para a fase 1 sem trocar de tecnologia.** Em Deno puro conseguimos:
pfx → PEM, montar DPS válida no XSD oficial v1.01, assinar (XMLDSig enveloped) e o
**`xmlsec1` (validador independente) aceita** a assinatura e **rejeita** valor adulterado e
whitespace adicionado. gzip+base64 ida e volta preserva bytes e assinatura. 15/15 testes.

## O que funcionou

| peça | lib/versão | obs |
|---|---|---|
| pfx → PEM | `npm:node-forge@1.3.1` (+ `@types/node-forge@1.3.11`); certificado de teste gerado em tempo de teste (`fixtures.ts`), nada versionado | abre pfx legado (3DES) **e** moderno do OpenSSL 3 (AES-256/PBKDF2) |
| XML | `npm:@xmldom/xmldom@0.9` | escapa `& < "` corretamente |
| assinatura | `npm:xml-crypto@6` | roda no Deno sem ajustes |
| gzip/base64 | `CompressionStream` + `jsr:@std/encoding` | nativo |
| validação | `xmllint` (XSD), `xmlsec1 1.3.13` | só testes |

Algoritmos usados: C14N inclusiva 1.0, enveloped, RSA-SHA256, SHA-256, `KeyInfo/X509Data/X509Certificate`.

## Achados que mudam o desenho/fase 1

1. **Defeito no XSD oficial** (`tiposSimples_v1.01.xsd`, `TSSerieDPS`): pattern `^0{0,4}\d{1,5}$`. Em XSD `^`/`$` são literais → nenhum valor passa no `xmllint`. Cópia local corrigida (ver `xsd/SOURCE.txt`). Só esse campo tem o problema. Na fase 1, confirmar que o servidor aceita `serie` normal.
2. **Algoritmo de assinatura não está fixado no Anexo I** (só "XML Digital Signature"). RSA-SHA256 é hipótese → confirmar com a nota de teste em produção restrita (fase 1). Se rejeitar, trocar para RSA-SHA1 é uma linha em `sign.ts`.
3. **Documento do titular vem da extensão OtherName do certificado**, não do CN: o governo rejeita com E1209 certificado sem OID `2.16.76.1.3.3` (CNPJ) / CPF. `pem.ts` hoje lê o CN (`NOME:DOC`) — na fase 1, ler o OtherName (CNPJ `2.16.76.1.3.3`; CPF dentro de `2.16.76.1.3.1`) e usar o CN só como fallback.
4. **Exigências do certificado de transmissão** (Anexo I, RN_RECEPCAO_DPS): ICP-Brasil, KeyUsage com "Autenticação Cliente", LCR acessível, não revogado (E1200–E1209). Validar KeyUsage e validade já no upload (spec §6.1.3).
5. **Emitente × certificado:** E1282/E1285 — o CNPJ/CPF do emitente tem que corresponder ao do prestador (tpEmit=1). Relevante para o caso **PFAE com e-CPF**: precisa testar em produção restrita se e-CPF do titular é aceito para prestador CNPJ PFAE (spec §10 item 1).
6. **Regime especial "5 – Profissional Autônomo"** existe em `regEspTrib` — candidato natural para o dentista PFAE (confirmar com contador).
7. **IBS/CBS:** grupo `IBSCBS` na DPS é opcional no XSD, mas **obrigatório para optantes do Simples a partir de 2027** (Anexo I). O texto sugere que para não optantes já é exigido. O Anexo I também cita mudanças de leiaute da **NT 005** "ao longo de 2026" → conferir se já existe XSD mais novo que v1.01 antes da fase 1.
8. **Tomador:** XSD aceita DPS sem `toma`; Anexo I define CPF/CNPJ/NIF ou `cNaoNIF`. Para paciente PF, CPF segue como padrão; regra exata de obrigatoriedade fica para a fase 1.

## Confirmado

- **Código nacional de odontologia: `041201`** (Anexo B, item 4.12, desdobro 01).
- Composição do `Id` (`DPS` + 42 dígitos) e `versao="1.01"`.
- Campos mínimos obrigatórios da DPS (ver `dps.ts`).

## Prioridades para o início da fase 1

1. **Sanitizar texto livre** (descrição, nome do tomador): remover caracteres proibidos em XML 1.0. Hoje xmldom/xml-crypto geram XML inválido sem erro.
2. **Abrir o A1 real da Essência** (provável export do Windows, RC2-40) com `pem.ts` e ler o documento pela extensão OtherName. Se falhar, o upload quebra na primeira tela.
3. **Validar entradas do `dpsId`** (série ≤ 5 dígitos, documento 11/14 dígitos, número 1..15 dígitos): a proteção contra nota duplicada depende do `dps_id` correto.
4. **Primeiro teste em produção restrita: o campo `serie`.** A cópia local do XSD foi alterada (ver `xsd/SOURCE.txt`: só o pattern de `TSSerieDPS`, `^0{0,4}\d{1,5}$` → `0{0,4}\d{1,5}`). Antes, conferir se já há XSD oficial mais novo que v1.01-20260209 (em 01/12/2026 era a versão "atual" no portal).

Limpeza ao longo da fase 1: frase "whitespace adicionado" (é só dentro de `infDPS`); citar fonte de tipo de inscrição 1=CPF/2=CNPJ; comentário "placeholder" em `dps.ts`; testes negativos conferirem motivo `REFERENCE`; `pem_test` depender do openssl local.

## Perguntas ao contador

- `regEspTrib` (regime especial): spike usa `0 – Nenhum`. Qual o certo para clínica no Simples e para dentista PFAE (`5 – Profissional Autônomo`?)
- `opSimpNac` / regime de apuração do Simples e se a alíquota de ISS vai na nota.
- CNPJ PFAE: base normativa e qual certificado (e-CPF do titular ou e-CNPJ).
