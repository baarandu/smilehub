import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NfseStatusBadge, nfseStatusLabel } from '@/components/nfse/NfseStatusBadge';
import type { NfseDocument } from '@/types/nfseDocument';

type D = Parameters<typeof nfseStatusLabel>[0];
const app = { issuer_id: 'i1', issued_externally: false, environment: 'production', cancel_requested_at: null } as const;
const d = (over: Partial<NfseDocument>): D => ({ ...app, status: 'issued', ...over } as D);

describe('nfseStatusLabel', () => {
  it.each<[string, D, string]>([
    ['app emitida (produção)', d({}), 'Emitida (app)'],
    ['marcação externa', d({ issuer_id: null, issued_externally: true }), 'Emitida (fora do sistema)'],
    ['upload manual', d({ issuer_id: null, issued_externally: false }), 'Emitida'],
    ['app emitida em teste', d({ environment: 'test' }), 'Emitida (teste)'],
    ['emitida com cancelamento pedido', d({ cancel_requested_at: '2026-12-02T10:00:00Z' }), 'Cancelamento em verificação'],
    ['teste com cancelamento pedido', d({ environment: 'test', cancel_requested_at: '2026-12-02T10:00:00Z' }), 'Cancelamento em verificação'],
    ['processing', d({ status: 'processing' }), 'Em emissão'],
    ['queued', d({ status: 'queued' }), 'Na fila'],
    ['pending_check', d({ status: 'pending_check' }), 'Verificando'],
    ['rejected', d({ status: 'rejected' }), 'Rejeitada'],
    ['withdrawn', d({ status: 'withdrawn' }), 'Retirada'],
    ['canceled', d({ status: 'canceled' }), 'Cancelada'],
    ['substituted', d({ status: 'substituted' }), 'Substituída'],
  ])('%s → %s', (_n, doc, label) => {
    expect(nfseStatusLabel(doc)).toBe(label);
  });
});

describe('NfseStatusBadge', () => {
  it('com a nota: mostra o rótulo da origem/ambiente', () => {
    render(<NfseStatusBadge status="issued" doc={d({ environment: 'test' })} />);
    expect(screen.getByText(/Emitida \(teste\)/)).toBeInTheDocument();
  });
  it('sem a nota (uso antigo): rótulo do status e número quando informado', () => {
    const { rerender } = render(<NfseStatusBadge status="pending_check" />);
    expect(screen.getByText(/Verificando/)).toBeInTheDocument();
    rerender(<NfseStatusBadge status="issued" invoiceNumber="123" />);
    expect(screen.getByText(/#123/)).toBeInTheDocument();
  });
});
