import { describe, it, expect } from 'vitest';
import { summarizeNfseDocs } from '@/services/nfseDocuments';

describe('summarizeNfseDocs', () => {
  it('soma e conta só notas emitidas; substituída não entra em dobro', () => {
    const r = summarizeNfseDocs([
      { status: 'substituted', service_value: 100 },
      { status: 'issued', service_value: '100' },
      { status: 'issued', service_value: 50 },
      { status: 'canceled', service_value: 30 },
      { status: 'rejected', service_value: 20 },
    ]);
    expect(r).toEqual({ issuedCount: 2, substitutedCount: 1, canceledCount: 1, totalIssued: 150 });
  });

  it('ignora queued, pending_check, processing e withdrawn', () => {
    const r = summarizeNfseDocs([
      { status: 'issued', service_value: 10 },
      { status: 'queued', service_value: 99 },
      { status: 'pending_check', service_value: 99 },
      { status: 'processing', service_value: 99 },
      { status: 'rejected', service_value: 99 },
      { status: 'withdrawn', service_value: 99 },
    ]);
    expect(r).toEqual({ issuedCount: 1, substitutedCount: 0, canceledCount: 0, totalIssued: 10 });
  });
});
