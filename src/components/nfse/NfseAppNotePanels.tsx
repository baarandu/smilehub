import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { AlertCircle, CalendarClock, ChevronDown, ChevronUp, FlaskConical } from 'lucide-react';
import { formatDisplayDate, formatMoney } from '@/utils/budgetUtils';
import type { NfseDocument, NfseDocumentWithRelations } from '@/types/nfseDocument';
import type { NfseActionReason } from './nfseDocumentState';
import { nfseRejectionText } from './nfseErrorMessages';
import { NfseStatusBadge } from './NfseStatusBadge';
import { NfseAppNoteActions } from './NfseAppNoteActions';

const REASON_TEXT: Record<NfseActionReason, string> = {
  rejected: 'Rejeitada pelo governo e ainda não reemitida',
  queue_stale: 'Na fila há mais de 24 h (governo fora do ar)',
  queue_error: 'Na fila com erro',
  pending_check_stale: 'Verificando há mais de 2 h: o pagamento continua travado',
};

/** Motivo da nota sob o selo: rejeitada ou presa na fila com erro (ex.: certificado recusado). */
export function NoteProblem({ doc }: { doc: Pick<NfseDocument, 'status' | 'rejection_code' | 'rejection_message'> }) {
  if (!doc.rejection_code && !doc.rejection_message) return null;
  if (doc.status !== 'rejected' && doc.status !== 'queued') return null;
  return <p className="text-xs text-red-600 mt-0.5">{nfseRejectionText(doc)}</p>;
}

/** Quem / o quê de uma nota do app (nasce sem paciente: usa o do pagamento). */
function NoteWho({ doc }: { doc: NfseDocumentWithRelations }) {
  return (
    <>
      <span className="text-slate-800">{doc.patient_name || 'Sem paciente'}</span>
      {doc.payment_description && <span className="text-xs text-slate-500 truncate">{doc.payment_description}</span>}
      {Number(doc.service_value) > 0 && <span className="text-xs text-slate-500">R$ {formatMoney(Number(doc.service_value))}</span>}
    </>
  );
}

/** Banner "N notas precisam de ação": clicar expande e rola até a lista, com motivo e ações. */
export function NfseNeedingActionBanner({ items, onReissue }: {
  items: { doc: NfseDocumentWithRelations; reasons: NfseActionReason[] }[];
  /** Ausente = sem permissão/emissor para emitir de novo. */
  onReissue?: (financialTransactionId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  if (items.length === 0) return null;
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next) requestAnimationFrame(() => ref.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }));
  };
  return (
    <div ref={ref} className="rounded-xl border border-red-200 bg-red-50/60">
      <button type="button" onClick={toggle} className="w-full flex items-center justify-between gap-3 p-3 text-left text-sm text-red-800">
        <span className="flex items-center gap-2 font-medium">
          <AlertCircle className="w-4 h-4" />
          {items.length === 1 ? '1 nota precisa de ação' : `${items.length} notas precisam de ação`}
        </span>
        {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
      </button>
      {open && (
        <div className="divide-y divide-red-100 border-t border-red-100" data-testid="nfse-needing-action-list">
          {items.map(({ doc, reasons }) => (
            <div key={doc.id} className="p-3 flex flex-wrap items-start justify-between gap-2 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <NfseStatusBadge status={doc.status} doc={doc} />
                  <NoteWho doc={doc} />
                </div>
                <p className="text-xs text-red-700 mt-0.5">{reasons.map((r) => REASON_TEXT[r]).join(' · ')}</p>
                <NoteProblem doc={doc} />
              </div>
              {doc.status !== 'rejected' ? (
                <NfseAppNoteActions doc={doc} />
              ) : onReissue && doc.financial_transaction_id ? (
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onReissue(doc.financial_transaction_id!)}>
                  Emitir de novo
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** R18: notas emitidas pelo sistema em teste no mês (fora da lista/totais/ZIP de produção). */
export function NfseTestNotesSection({ notes }: { notes: NfseDocumentWithRelations[] }) {
  if (notes.length === 0) return null;
  return (
    <Card className="border-violet-200" data-testid="nfse-test-notes">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2 text-violet-800">
          <FlaskConical className="w-4 h-4" />
          Notas emitidas pelo sistema — teste (sem validade fiscal)
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <div className="divide-y">
          {notes.map((doc) => (
            <div key={doc.id} className="p-3 flex flex-wrap items-start justify-between gap-2 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <NfseStatusBadge status={doc.status} doc={doc} />
                  <span className="text-xs text-slate-500">{formatDisplayDate(doc.issue_date)}</span>
                  <NoteWho doc={doc} />
                </div>
                <NoteProblem doc={doc} />
              </div>
              <NfseAppNoteActions doc={doc} />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const ddmm = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;

/** Fim de mês: competência = mês do pagamento. Texto suave até o contador esclarecer "não emite retroativa" (03/12/2026). */
export function NfseMonthEndBanner({ alert }: {
  alert: { daysLeft: number; lastDay: string; withoutNote: number; queued: number } | null;
}) {
  if (!alert) return null;
  const last = ddmm(alert.lastDay);
  const urgent = alert.daysLeft === 0;
  return (
    <div
      data-testid="nfse-month-end"
      className={`flex gap-2 rounded-xl border p-3 text-sm ${urgent ? 'border-red-300 bg-red-50 text-red-800' : 'border-amber-300 bg-amber-50 text-amber-900'}`}
    >
      <CalendarClock className="h-4 w-4 shrink-0 mt-0.5" />
      <div className="space-y-0.5">
        <p className="font-medium">
          {urgent ? `Hoje é o último dia do mês (${last}).` : `${alert.daysLeft === 1 ? 'Falta 1 dia' : `Faltam ${alert.daysLeft} dias`} para fechar o mês (${last}).`}
        </p>
        {alert.withoutNote > 0 && (
          <p>{plural(alert.withoutNote, 'pagamento', 'pagamentos')} deste mês ainda sem nota. Emita ainda este mês: a nota de um pagamento deve sair dentro do mês do pagamento.</p>
        )}
        {alert.queued > 0 && (
          <p className="font-medium">
            {plural(alert.queued, 'nota', 'notas')} na fila (sistema do governo fora do ar). Se não sair até o fim do dia {last}, avise o contador.
          </p>
        )}
      </div>
    </div>
  );
}
