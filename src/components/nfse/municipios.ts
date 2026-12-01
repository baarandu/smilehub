export type Municipio = readonly [code: string, name: string, uf: string];

let cache: Promise<Municipio[]> | null = null;

/** Carrega a lista (~175 KB) sob demanda; fora do bundle principal. */
export function loadMunicipios(): Promise<Municipio[]> {
  if (!cache) {
    cache = import('@/data/municipiosIbge.json').then((m) => (m.default ?? m) as unknown as Municipio[]);
  }
  return cache;
}

export const normalizeName = (s: string): string =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');

export function findMunicipioCode(list: readonly Municipio[], name: string, uf: string): string | null {
  const n = normalizeName(name);
  const u = uf.trim().toUpperCase();
  if (!n || !u) return null;
  return list.find((m) => m[2] === u && normalizeName(m[1]) === n)?.[0] ?? null;
}

export function isKnownMunicipio(list: readonly Municipio[], code: string): boolean {
  return list.some((m) => m[0] === code);
}

export function normalizeUf(raw: string | null | undefined, valid: readonly string[]): string {
  const u = (raw ?? '').toUpperCase().trim();
  return valid.includes(u) ? u : '';
}
