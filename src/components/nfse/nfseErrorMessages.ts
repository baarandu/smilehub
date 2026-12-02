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
  pending_check: 'Nota em verificação',
  cancel_unconfirmed: 'Cancelamento em verificação — o governo não confirmou. Tente novamente mais tarde.',
  not_cancelable: 'Esta nota não pode ser cancelada.',
  invalid_justificativa: 'A justificativa deve ter entre 15 e 255 caracteres.',
  cancel_rejected: 'O governo rejeitou o cancelamento.',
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
