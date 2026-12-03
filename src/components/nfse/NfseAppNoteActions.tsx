import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import { useClinic } from '@/contexts/ClinicContext';
import { useToast } from '@/hooks/use-toast';
import { useConfirmDialog } from '@/hooks/useConfirmDialog';
import {
  useCancelAppNfse, useConfirmPortalCancelNfse, useRecoverNfse, useWithdrawNfse,
} from '@/hooks/useNfseDocuments';
import { NfseFunctionError } from '@/services/nfseIssuers';
import type { NfseDocument } from '@/types/nfseDocument';
import { cancelWindow, isQueueStale, verifyAvailableAt } from './nfseDocumentState';
import { nfseErrorMessage } from './nfseErrorMessages';
import { nfseStatusLabel } from './NfseStatusBadge';
import { canCancelNfse, canEmitNfse } from './nfseRoles';

type Doc = Pick<NfseDocument,
  'id' | 'status' | 'issuer_id' | 'environment' | 'last_attempt_at' | 'next_attempt_at' | 'queued_since' | 'cancel_requested_at'
  | 'created_at'
> & Partial<Pick<NfseDocument, 'issued_externally'>>;

interface Props {
  doc: Doc;
  /** Só para teste; senão o relógio anda sozinho (contagem "verificar em ~N min"). */
  now?: Date;
}

const BRASILIA_DAY_TIME = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** "03/12 às 07:00" no horário de Brasília. */
function dayTime(d: Date): string {
  const p = Object.fromEntries(BRASILIA_DAY_TIME.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month} às ${p.hour}:${p.minute}`;
}

const errorText = (e: unknown) => (e instanceof NfseFunctionError ? nfseErrorMessage(e.payload) : nfseErrorMessage(null));

function useNow(fixed?: Date): Date {
  const [now, setNow] = useState(() => fixed ?? new Date());
  useEffect(() => {
    if (fixed) { setNow(fixed); return; }
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, [fixed]);
  return fixed ?? now;
}

/** Ações de uma nota emitida pelo app. Nunca editar/excluir: só verificar, retirar da fila e cancelar. */
export function NfseAppNoteActions({ doc, now: fixedNow }: Props) {
  const { roles } = useClinic();
  const { toast } = useToast();
  const { confirm, ConfirmDialog } = useConfirmDialog();
  const now = useNow(fixedNow);
  const recover = useRecoverNfse();
  const withdraw = useWithdrawNfse();
  const cancel = useCancelAppNfse();
  const portal = useConfirmPortalCancelNfse();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [justificativa, setJustificativa] = useState('');

  const canEmit = canEmitNfse(roles ?? []);
  const canCancel = canCancelNfse(roles ?? []);
  const cancelPending = doc.status === 'issued' && !!doc.cancel_requested_at;
  // cancelamento em verificação: a recuperação concilia (nfse-recover); oferece Verificar, não um 2º Cancelar
  const verifiable = doc.status === 'pending_check' || doc.status === 'queued' || cancelPending;
  const availableAt = verifyAvailableAt(doc);
  const waitMs = availableAt ? availableAt.getTime() - now.getTime() : 0;
  const stale = isQueueStale(doc, now);
  const cancelWin = cancelWindow(doc, now);
  const busy = recover.isPending || withdraw.isPending || cancel.isPending || portal.isPending;

  const fail = (e: unknown) => toast({ variant: 'destructive', title: 'Não foi possível concluir', description: errorText(e) });

  const handleVerify = async () => {
    try {
      const r = await recover.mutateAsync(doc.id);
      toast({ title: 'Situação atualizada', description: `NFS-e: ${nfseStatusLabel({ ...doc, status: r.status })}` });
    } catch (e) { fail(e); }
  };

  const handleWithdraw = async () => {
    const ok = await confirm({
      title: 'Retirar nota da fila?',
      description: 'A nota não será enviada ao governo. O número reservado fica consumido. O pagamento volta para "sem nota".',
      confirmLabel: 'Retirar da fila',
      variant: 'destructive',
    });
    if (!ok) return;
    try {
      await withdraw.mutateAsync(doc.id);
      toast({ title: 'Nota retirada da fila' });
    } catch (e) { fail(e); }
  };

  const handleCancel = async () => {
    try {
      const r = await cancel.mutateAsync({ documentId: doc.id, justificativa: justificativa.trim() });
      setCancelOpen(false);
      setJustificativa('');
      if (r.outcome === 'canceled') toast({ title: 'Nota cancelada no governo' });
      else toast({ title: 'Cancelamento em verificação', description: nfseErrorMessage({ code: 'cancel_unconfirmed', retryAfterSeconds: r.retryAfterSeconds }) });
    } catch (e) { fail(e); }
  };

  const handlePortal = async () => {
    const ok = await confirm({
      title: 'Registrar cancelamento feito no portal?',
      description: 'O sistema confere no governo se a nota foi cancelada antes de marcar aqui.',
      confirmLabel: 'Já cancelei no portal',
    });
    if (!ok) return;
    try {
      const r = await portal.mutateAsync(doc.id);
      if (r.outcome === 'canceled') toast({ title: 'Cancelamento registrado' });
      else toast({ title: 'Cancelamento em verificação', description: nfseErrorMessage({ code: 'cancel_unconfirmed', retryAfterSeconds: r.retryAfterSeconds }) });
    } catch (e) { fail(e); }
  };

  const justOk = justificativa.trim().length >= 15 && justificativa.trim().length <= 255;

  return (
    <div className={`flex flex-col items-end gap-1 ${stale ? 'rounded-md border border-red-300 bg-red-50 p-1.5' : ''}`}>
      {stale && (
        <p className="flex items-center gap-1 text-xs font-medium text-red-700">
          <AlertTriangle className="h-3.5 w-3.5" />
          O sistema do governo está fora do ar há mais de 24 h
        </p>
      )}
      {cancelWin && (cancelWin.open ? (
        <p className="text-xs font-medium text-amber-700">Pode cancelar até {dayTime(cancelWin.deadline)}</p>
      ) : (
        <p className="text-xs text-slate-500">Prazo de 24 h para cancelar encerrado</p>
      ))}
      <div className="flex flex-wrap justify-end gap-1.5">
        {verifiable && canEmit && (
          <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy || waitMs > 0} onClick={handleVerify}>
            {recover.isPending ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <RefreshCw className="mr-1 h-3 w-3" />}
            {waitMs > 0 ? `Verificar em ~${Math.max(1, Math.ceil(waitMs / 60_000))} min` : 'Verificar'}
          </Button>
        )}
        {doc.status === 'queued' && canCancel && (
          <Button size="sm" variant="outline" className="h-7 text-xs text-amber-700" disabled={busy} onClick={handleWithdraw}>
            Retirar da fila
          </Button>
        )}
        {doc.status === 'issued' && canCancel && (
          <>
            {!cancelPending && (
              <Button size="sm" variant="outline" className="h-7 text-xs text-red-700" disabled={busy} onClick={() => setCancelOpen(true)}>
                Cancelar
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={handlePortal}>
              Já cancelei no portal
            </Button>
          </>
        )}
      </div>

      <Dialog open={cancelOpen} onOpenChange={(o) => { if (!o) setCancelOpen(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancelar NFS-e no governo</DialogTitle>
            <DialogDescription>O pedido vai ao sistema do governo. A nota só aparece como cancelada depois da confirmação.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label htmlFor={`nfse-just-${doc.id}`}>Justificativa (15 a 255 caracteres)</Label>
            <Textarea id={`nfse-just-${doc.id}`} rows={3} maxLength={255} value={justificativa} onChange={(e) => setJustificativa(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="destructive" disabled={!justOk || cancel.isPending} onClick={handleCancel}>
              {cancel.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Pedir cancelamento
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {ConfirmDialog}
    </div>
  );
}
