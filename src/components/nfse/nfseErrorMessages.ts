import type { NfseApiError } from '@/types/nfseIssuer';

const MESSAGES: Record<string, string> = {
  bad_file: 'Arquivo de certificado inválido. Envie um arquivo .pfx ou .p12 de até 50 KB.',
  wrong_password: 'Senha do certificado incorreta.',
  expired: 'Certificado vencido. Envie um certificado A1 válido.',
  not_yet_valid: 'Certificado ainda não está válido (data de início no futuro).',
  no_client_auth: 'Este certificado não serve para autenticação no governo. Use um certificado A1 e-CNPJ/e-CPF.',
  document_mismatch: 'O documento do certificado não corresponde ao CNPJ/CPF do emissor.',
  too_many_attempts: 'Muitas tentativas de envio. Aguarde um pouco e tente novamente.',
  no_certificate: 'Nenhum certificado enviado para este emissor.',
  city_missing: 'Informe o código IBGE do município antes de continuar.',
  certificate_rejected: 'O governo rejeitou o certificado.',
  government_unavailable: 'Sistema do governo indisponível — tente mais tarde',
  client_config: 'Falha de configuração do certificado no servidor — contate o suporte',
  verify_rejected: 'A verificação foi rejeitada pelo governo.',
  note_rejected: 'A nota foi rejeitada pelo governo',
  not_verified: 'Verifique o certificado e o município antes de emitir a nota de teste.',
  invalid_input: 'Dados da nota inválidos. Confira CPF, nome, valor e descrição.',
  bad_request: 'Requisição inválida.',
  production_disabled: 'Emissão em produção ainda não está liberada.',
  pending_check: 'Aguardando resposta do governo. O sistema confere sozinho; não emita de novo.',
  cancel_unconfirmed: 'Cancelamento em verificação — o governo não confirmou. Tente novamente mais tarde.',
  not_cancelable: 'Esta nota não pode ser cancelada.',
  invalid_justificativa: 'A justificativa deve ter entre 15 e 255 caracteres.',
  cancel_rejected: 'O governo rejeitou o cancelamento.',
  production_locked: 'Notas de produção ainda estão bloqueadas no sistema. Esta ação não está liberada.',
  not_app_note: 'Notas emitidas fora do sistema não podem ser canceladas por aqui. Cancele no portal da prefeitura.',
  not_withdrawable: 'Esta nota não está mais na fila e não pode ser retirada.',
  not_withdrawable_in_flight: 'O envio desta nota já está em andamento. Aguarde o resultado.',
  cancel_not_found: 'O cancelamento ainda não aparece no portal do governo. Cancele no portal e tente de novo.',
  taker_override_required_in_test: 'Em teste, informe o CPF e o nome do tomador. Dados de pacientes não são usados.',
  external_note: 'Já marcada como emitida fora do sistema',
  before_cutoff: 'Pagamento anterior à data de corte: a nota é tratada fora do sistema.',
  cutoff_not_set: 'Defina a data de corte nas configurações do emissor para emitir por pagamento.',
  legacy_mark_confirmation_required: 'Este dente tem uma nota antiga marcada como emitida fora do sistema. Confirme que esta parcela ainda não está coberta por aquela nota.',
  patient_credit: 'Crédito do paciente não recebe nota. A nota é do procedimento que o consumiu.',
  payment_date_missing: 'Este pagamento está sem data. Preencha a data para emitir.',
  future_competence: 'A competência não pode ser uma data futura. Confira a data do pagamento.',
  dest_unsupported_in_production: 'Em produção ainda não dá para enviar o destinatário. Desligue essa opção nas configurações do emissor.',
  cutoff_locked: 'Data de corte travada após a liberação da produção. Alterações só pelo suporte (SQL), com a consulta prévia.',
  cutoff_required: 'Defina a data de corte antes de liberar a produção deste emissor.',
  cutoff_past: 'A data de corte não pode ser anterior a hoje.',
  not_due: 'Ainda é cedo para verificar de novo. Tente em instantes.',
  queued: 'Nota na fila: o governo está fora do ar. O sistema tenta de novo sozinho.',
  taker_document_missing: 'Informe o CPF ou CNPJ do tomador da nota.',
  taker_document_invalid: 'O CPF ou CNPJ do tomador é inválido. Confira os números.',
  taker_name_missing: 'Informe o nome do tomador da nota.',
  not_income: 'Este lançamento não é uma receita e não recebe nota.',
  invalid_amount: 'O valor deste pagamento é inválido para emitir nota.',
  cancel_check_failed: 'Não foi possível consultar o governo agora. Tente novamente em instantes.',
  active_note: 'Este pagamento já tem uma nota ativa ou em emissão.',
  forbidden: 'Você não tem permissão para esta ação.',
  unauthorized: 'Sessão expirada. Entre novamente.',
  internal_error: 'Erro interno. Tente novamente em instantes.',
  method_not_allowed: 'Operação não permitida.',
};

export function nfseErrorMessage(err: NfseApiError | { code?: string } | null | undefined): string {
  const e = (err ?? {}) as NfseApiError;
  let msg = MESSAGES[e.code ?? ''] ?? 'Não foi possível concluir a operação. Tente novamente.';
  if (e.retryAfterSeconds && (e.code === 'government_unavailable' || e.code === 'cancel_unconfirmed')) {
    msg += ` (tente novamente em ${e.retryAfterSeconds}s)`;
  }
  if (e.codes?.length) {
    msg += ': ' + e.codes.map((c) => c.message).filter(Boolean).join('; ');
  } else if ((e.code === 'certificate_rejected') && e.message) {
    msg += ' ' + e.message;
  }
  return msg;
}

/** Erro de gravação do emissor (PostgREST): traduz as travas de data de corte do banco. */
export function nfseSaveErrorMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : typeof (e as { message?: unknown })?.message === 'string' ? (e as { message: string }).message : '';
  if (m.includes('NFSE_CUTOFF_LOCKED')) return nfseErrorMessage({ code: 'cutoff_locked' });
  if (m.includes('NFSE_CUTOFF_REQUIRED')) return nfseErrorMessage({ code: 'cutoff_required' });
  if (m.includes('NFSE_CUTOFF_PAST')) return nfseErrorMessage({ code: 'cutoff_past' });
  return m || 'Erro ao salvar.';
}

/** Motivo da rejeição para a tela: texto gravado (já em PT), senão a mensagem do código, senão o código. */
export function nfseRejectionText(d: { rejection_code?: string | null; rejection_message?: string | null }): string {
  if (d.rejection_message) return d.rejection_message;
  const code = d.rejection_code ?? '';
  const alias: Record<string, string> = { CERT_REJECTED: 'certificate_rejected', INTERNAL_ERROR: 'internal_error' };
  const key = alias[code] ?? code.toLowerCase();
  if (MESSAGES[key]) return MESSAGES[key];
  return code ? `Código ${code}` : 'Motivo não informado.';
}
