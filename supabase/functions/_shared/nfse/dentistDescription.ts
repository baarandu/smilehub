import { sanitizeXmlText } from "./sanitize.ts";

/** Dentista do pagamento (profiles.full_name / profiles.gender: 'male' | 'female' | outro/nulo). */
export type DentistProfile = { full_name: string | null; gender: string | null } | null;

/**
 * Descrição de produção com quem atendeu (para o contador saber quem faturou o quê), decisão de 03/12/2026:
 * "Atendimento odontológico realizado por Dra./Dr. {nome}" pelo gênero do cadastro; sem gênero, só o nome.
 * Sem nome → null (o chamador usa a descrição padrão do emissor e avisa no diálogo).
 */
export function dentistDescription(d: DentistProfile): string | null {
  const name = sanitizeXmlText(String(d?.full_name ?? "")).replace(/\s+/g, " ");
  if (!name) return null;
  const title = d?.gender === "female" ? "Dra. " : d?.gender === "male" ? "Dr. " : "";
  return `Atendimento odontológico realizado por ${title}${name}`;
}
