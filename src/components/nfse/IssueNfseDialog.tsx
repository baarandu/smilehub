import { useEffect, useState } from 'react';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { AlertTriangle, CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';
import { useEmitNfse, useNfsePreview } from '@/hooks/useNfseDocuments';
import { NfseFunctionError, type NfseEmitResult } from '@/services/nfseIssuers';
import { formatDisplayDate, formatMoney } from '@/utils/budgetUtils';
import { nfseErrorMessage } from './nfseErrorMessages';
import type { NfsePreview, NfseStatus, NfseTaker } from '@/types/nfseDocument';
import { nfseStatusLabel } from './NfseStatusBadge';

interface Props {
  transactionId: string;
  open: boolean;
  onClose: () => void;
}

const TEST_WARNING = 'Nota de teste: digite o CPF e o nome de alguém da equipe que concordou. Não use dados do paciente.';
const LEGACY_MARK_WARNING = 'Este dente já tem uma nota marcada como emitida fora do sistema (registro antigo). Confirme que esta parcela ainda não está coberta por aquela nota.';

const digits = (s: string) => s.replace(/\D/g, '');

/** E0063 (ME/EPP): substituição não troca tomador, valor nem competência; só o cancelamento em 24 h corrige. */
const NO_FIX_WARNING = 'Tomador, valor e competência não podem ser corrigidos depois, só cancelando em até 24 h.';

/**
 * Relação do tomador digitado com quem o pagamento registra (só produção; em teste o tomador é sempre digitado).
 * Sem o CPF do paciente no cliente, "é o paciente" só é detectável quando o preview traz o dest (pagador ≠ paciente).
 */
function takerRelation(preview: NfsePreview, d: string): { text: string; warn: boolean } | null {
  if (preview.environment === 'test' || !d) return null;
  const registered = digits(preview.candidate?.doc ?? '');
  if (preview.dest && d === digits(preview.dest.cpf)) {
    return { text: 'O tomador é o paciente, mas há outro pagador registrado no pagamento.', warn: true };
  }
  if (registered && d !== registered) {
    return preview.source === 'payer'
      ? { text: 'O tomador é diferente de quem pagou (registrado no pagamento).', warn: true }
      : { text: 'O tomador é diferente do paciente.', warn: true };
  }
  if (preview.source === 'payer') return { text: 'A nota sai em nome de quem pagou, não do paciente.', warn: false };
  return null;
}

/** Hoje em Brasília (YYYY-MM-DD): a competência não pode passar disso (o servidor confere igual). */
function todayBrasilia(): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

function errorText(e: unknown): string {
  if (e instanceof NfseFunctionError) return nfseErrorMessage(e.payload);
  return nfseErrorMessage(null);
}

function formatDoc(d: string): string {
  if (d.length === 11) return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  if (d.length === 14) return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  return d;
}

function ResultView({ result }: { result: NfseEmitResult }) {
  switch (result.outcome) {
    case 'issued':
      return (
        <div className="flex gap-3 rounded-md border border-emerald-200 bg-emerald-50 p-4 text-emerald-800">
          <CheckCircle2 className="h-5 w-5 shrink-0" />
          <div>
            <p className="font-medium">Nota emitida</p>
            {result.existing && <p className="text-sm">Este pagamento já tinha uma nota do sistema; nada novo foi enviado.</p>}
          </div>
        </div>
      );
    case 'queued':
      return (
        <div className="flex gap-3 rounded-md border border-amber-200 bg-amber-50 p-4 text-amber-800">
          <Clock className="h-5 w-5 shrink-0" />
          <p className="font-medium">O sistema do governo está fora do ar — a nota foi para a fila e será enviada sozinha</p>
        </div>
      );
    case 'rejected':
      return (
        <div className="flex gap-3 rounded-md border border-red-200 bg-red-50 p-4 text-red-800">
          <XCircle className="h-5 w-5 shrink-0" />
          <div>
            <p className="font-medium">Nota rejeitada pelo governo</p>
            {(result.codes ?? []).map((c) => (
              <p key={c.code} className="text-sm">{c.message || c.code}</p>
            ))}
          </div>
        </div>
      );
    case 'processing':
    case 'pending_check':
    default:
      // 202 (pending_check/processing) nunca é "emitida".
      return (
        <div className="flex gap-3 rounded-md border border-sky-200 bg-sky-50 p-4 text-sky-800">
          <Clock className="h-5 w-5 shrink-0" />
          <div>
            <p className="font-medium">Aguardando resposta do governo</p>
            <p className="text-sm">O sistema confere sozinho. Não emita de novo.</p>
          </div>
        </div>
      );
  }
}

function IssueForm({ preview, transactionId, onDone }: {
  preview: NfsePreview;
  transactionId: string;
  onDone: (r: NfseEmitResult) => void;
}) {
  const isTest = preview.environment === 'test';
  // R1: em teste o tomador começa vazio e é digitado; em produção vem do pagador/paciente (editável).
  const initial: NfseTaker | null = isTest ? null : (preview.candidate ?? preview.taker);
  const [doc, setDoc] = useState(initial?.doc ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [competence, setCompetence] = useState(preview.competence_default ?? '');
  const [description, setDescription] = useState(preview.description_default ?? '');
  const [error, setError] = useState<string | null>(null);
  // revisão final (I2): marcação antiga no dente → confirmação explícita (o servidor exige confirm_legacy_mark)
  const legacyMark = (preview.warnings ?? []).includes('legacy_tooth_mark');
  const [legacyConfirmed, setLegacyConfirmed] = useState(false);
  const emit = useEmitNfse();

  const blocked = preview.blocks.length > 0;
  const d = digits(doc);
  // o servidor tira o dest quando o tomador editado é o próprio paciente (taker.ts): só avisa se ainda sobra dest
  const destWarning = !isTest && preview.dest_supported !== true && !!preview.dest && d !== digits(preview.dest.cpf);
  const takerOk = (d.length === 11 || d.length === 14) && name.trim().length > 0;
  const today = todayBrasilia();
  const competenceOk = !!competence && competence <= today;
  const canSubmit = !blocked && !destWarning && takerOk && competenceOk && (isTest || description.trim().length > 0)
    && (!legacyMark || legacyConfirmed) && !emit.isPending;

  const submit = async () => {
    setError(null);
    try {
      const r = await emit.mutateAsync({
        financial_transaction_id: transactionId,
        competence,
        // em teste o servidor ignora a descrição: nem envia
        ...(isTest ? {} : { description: description.trim() }),
        taker: { docType: d.length === 14 ? 'cnpj' : 'cpf', doc: d, name: name.trim() },
        ...(legacyMark ? { confirm_legacy_mark: true } : {}),
      });
      onDone(r);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <>
      <div className="space-y-4">
        {isTest && (
          <div className="space-y-2">
            <span className="inline-block rounded bg-violet-100 px-2 py-0.5 text-xs font-semibold text-violet-700">
              Nota de teste — sem validade fiscal
            </span>
            <p className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-sm text-amber-800">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              {TEST_WARNING}
            </p>
          </div>
        )}

        {blocked && (
          <div className="space-y-1 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            <p className="font-medium">Não dá para emitir a nota deste pagamento:</p>
            {preview.blocks.map((b) => <p key={b}>{nfseErrorMessage({ code: b })}</p>)}
            {preview.existing && (
              <p className="font-medium">
                Nota existente: {nfseStatusLabel({
                  status: preview.existing.status as NfseStatus, environment: preview.environment, issuer_id: 'app',
                })}
              </p>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-slate-500">Valor</p>
            <p className="font-semibold">R$ {formatMoney(Number(preview.amount))}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-competence" className="text-xs text-slate-500">Competência</Label>
            <Input
              id="nfse-competence" type="date" value={competence} max={today}
              onChange={(e) => setCompetence(e.target.value)} disabled={blocked}
            />
            {competence && competence > today && (
              <p className="text-xs text-red-600">{nfseErrorMessage({ code: 'future_competence' })}</p>
            )}
          </div>
        </div>

        <fieldset className="space-y-2" disabled={blocked}>
          <legend className="text-sm font-medium">Tomador</legend>
          <div className="space-y-1">
            <Label htmlFor="nfse-taker-doc">CPF ou CNPJ do tomador</Label>
            <Input id="nfse-taker-doc" inputMode="numeric" value={doc} onChange={(e) => setDoc(e.target.value)} autoComplete="off" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-taker-name">Nome do tomador</Label>
            <Input id="nfse-taker-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </div>
          {!isTest && preview.source && (
            <p className="text-xs text-slate-500">
              Preenchido com os dados do {preview.source === 'payer' ? 'pagador' : 'paciente'}. Confira antes de emitir.
            </p>
          )}
          {!isTest && preview.problems.map((p) => (
            <p key={p} className="text-xs text-amber-700">{nfseErrorMessage({ code: p })}</p>
          ))}
          {d.length > 0 && d.length !== 11 && d.length !== 14 && (
            <p className="text-xs text-red-600">{nfseErrorMessage({ code: 'taker_document_invalid' })}</p>
          )}
        </fieldset>

        {preview.dest && (
          <div className="rounded-md border p-3 text-sm">
            <p className="font-medium">Destinatário (paciente)</p>
            <p className="text-slate-600">{preview.dest.name} · {formatDoc(digits(preview.dest.cpf))}</p>
          </div>
        )}
        {destWarning && (
          <p className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-sm text-amber-800">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            {nfseErrorMessage({ code: 'dest_unsupported_in_production' })}
          </p>
        )}

        {isTest ? (
          <div className="text-sm">
            <p className="text-xs text-slate-500">Descrição (padrão do emissor em teste)</p>
            <p>{preview.description_default}</p>
          </div>
        ) : (
          <div className="space-y-1">
            <Label htmlFor="nfse-description">Descrição</Label>
            <Textarea
              id="nfse-description" rows={2} value={description} disabled={blocked}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
        )}

        {!blocked && (() => {
          const rel = takerRelation(preview, d);
          return (
            <div data-testid="nfse-confirm-summary" className="space-y-1.5 rounded-md border-2 border-slate-300 bg-slate-50 p-3 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Confira antes de emitir</p>
              <p className="text-base font-semibold text-slate-900">
                {name.trim() || '—'} · {d ? formatDoc(d) : '—'}
              </p>
              <p className="text-slate-700">
                R$ {formatMoney(Number(preview.amount))} · competência {competence ? formatDisplayDate(competence) : '—'}
              </p>
              <p className="text-slate-700">{(isTest ? preview.description_default : description).trim() || '—'}</p>
              {!isTest && preview.dentist_missing && (
                <p className="flex gap-1.5 text-xs font-medium text-amber-800">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  Pagamento sem dentista vinculado: a descrição usa o texto padrão do emissor.
                </p>
              )}
              {rel && (
                <p className={`flex gap-1.5 text-xs ${rel.warn ? 'font-medium text-amber-800' : 'text-slate-600'}`}>
                  {rel.warn && <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />}
                  {rel.text}
                </p>
              )}
              <p className="text-xs font-medium text-red-700">{NO_FIX_WARNING}</p>
            </div>
          );
        })()}

        {legacyMark && !blocked && (
          <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
            <p className="flex gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              {LEGACY_MARK_WARNING}
            </p>
            <div className="flex items-center gap-2">
              <Checkbox
                id="nfse-legacy-confirm" checked={legacyConfirmed}
                onCheckedChange={(v) => setLegacyConfirmed(v === true)}
              />
              <Label htmlFor="nfse-legacy-confirm" className="text-sm font-normal">
                Confirmo que esta parcela ainda não está coberta pela nota antiga
              </Label>
            </div>
          </div>
        )}

        {error && <p className="rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      </div>

      {!blocked && (
        <DialogFooter>
          <Button onClick={submit} disabled={!canSubmit} className="bg-emerald-600 hover:bg-emerald-700">
            {emit.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
            Confirmar e emitir
          </Button>
        </DialogFooter>
      )}
    </>
  );
}

export function IssueNfseDialog({ transactionId, open, onClose }: Props) {
  const preview = useNfsePreview(open ? transactionId : null);
  const [result, setResult] = useState<NfseEmitResult | null>(null);

  useEffect(() => { if (!open) setResult(null); }, [open]);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Emitir NFS-e</DialogTitle>
          <DialogDescription>Confira os dados antes de enviar ao sistema do governo.</DialogDescription>
        </DialogHeader>
        {result ? (
          <>
            <ResultView result={result} />
            <DialogFooter><Button variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
          </>
        ) : preview.error ? (
          <p className="rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-700">{errorText(preview.error)}</p>
        ) : preview.isLoading || !preview.data ? (
          <div className="py-8 text-center text-slate-400"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></div>
        ) : (
          // key: um preview novo reinicia o formulário (pré-preenchimento só na abertura)
          <IssueForm key={transactionId} preview={preview.data} transactionId={transactionId} onDone={setResult} />
        )}
      </DialogContent>
    </Dialog>
  );
}
