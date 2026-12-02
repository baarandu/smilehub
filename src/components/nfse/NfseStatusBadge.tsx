import { Badge } from '@/components/ui/badge';
import { FileCheck2, FileX2, FileWarning, Loader2 } from 'lucide-react';
import type { NfseDocument, NfseStatus } from '@/types/nfseDocument';
import { nfseOrigin } from './nfseDocumentState';

type BadgeDoc = Pick<NfseDocument, 'status'> &
  Partial<Pick<NfseDocument, 'issuer_id' | 'issued_externally' | 'environment' | 'cancel_requested_at'>>;

interface Props {
  status: NfseStatus;
  invoiceNumber?: string;
  className?: string;
  /** Com a nota, o rótulo diz a origem (app / fora do sistema), o ambiente e o cancelamento pendente. */
  doc?: BadgeDoc;
}

const CONFIG: Record<NfseStatus, { label: string; cls: string; Icon: typeof FileCheck2 }> = {
  issued: {
    label: 'Emitida',
    cls: 'bg-emerald-100 text-emerald-700 hover:bg-emerald-100',
    Icon: FileCheck2,
  },
  canceled: {
    label: 'Cancelada',
    cls: 'bg-red-100 text-red-700 hover:bg-red-100',
    Icon: FileX2,
  },
  substituted: {
    label: 'Substituída',
    cls: 'bg-amber-100 text-amber-700 hover:bg-amber-100',
    Icon: FileWarning,
  },
  processing: { label: 'Em emissão', cls: 'bg-sky-100 text-sky-700 hover:bg-sky-100', Icon: Loader2 },
  pending_check: { label: 'Verificando', cls: 'bg-sky-100 text-sky-700 hover:bg-sky-100', Icon: Loader2 },
  queued: { label: 'Na fila', cls: 'bg-amber-100 text-amber-700 hover:bg-amber-100', Icon: Loader2 },
  rejected: { label: 'Rejeitada', cls: 'bg-red-100 text-red-700 hover:bg-red-100', Icon: FileX2 },
  withdrawn: { label: 'Retirada', cls: 'bg-slate-100 text-slate-700 hover:bg-slate-100', Icon: FileX2 },
};

const CANCEL_PENDING_CLS = 'bg-amber-100 text-amber-800 hover:bg-amber-100';
const TEST_CLS = 'bg-violet-100 text-violet-700 hover:bg-violet-100';

/** Rótulo completo da nota: status + origem + ambiente + cancelamento em verificação. */
export function nfseStatusLabel(d: BadgeDoc): string {
  if (d.status !== 'issued') return CONFIG[d.status]?.label ?? d.status;
  if (d.cancel_requested_at) return 'Cancelamento em verificação';
  if (d.environment === 'test') return 'Emitida (teste)';
  const origin = nfseOrigin({ issuer_id: d.issuer_id ?? null, issued_externally: d.issued_externally ?? false });
  if (origin === 'app') return 'Emitida (app)';
  if (origin === 'external') return 'Emitida (fora do sistema)';
  return 'Emitida';
}

export function NfseStatusBadge({ status, invoiceNumber, className, doc }: Props) {
  const cfg = CONFIG[status];
  const Icon = cfg.Icon;
  const label = doc ? nfseStatusLabel({ ...doc, status }) : cfg.label;
  const cls = doc && status === 'issued'
    ? (doc.cancel_requested_at ? CANCEL_PENDING_CLS : doc.environment === 'test' ? TEST_CLS : cfg.cls)
    : cfg.cls;
  return (
    <Badge className={`text-[10px] h-5 gap-1 ${cls} ${className || ''}`}>
      <Icon className="w-3 h-3" />
      NFS-e {invoiceNumber ? `#${invoiceNumber}` : label}
    </Badge>
  );
}
