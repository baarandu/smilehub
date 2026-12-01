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
});
