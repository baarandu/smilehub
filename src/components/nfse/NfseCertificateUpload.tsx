import { useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Loader2 } from 'lucide-react';
import { NfseFunctionError } from '@/services/nfseIssuers';
import { nfseErrorMessage } from './nfseErrorMessages';

export const MAX_CERT_BYTES = 50 * 1024;

interface Props {
  disabled?: boolean;
  label?: string;
  onUpload: (file: File, password: string) => Promise<unknown>;
}

export function NfseCertificateUpload({ disabled, label = 'Enviar certificado', onUpload }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const onFile = (f: File | null) => {
    setError(null);
    if (f && !/\.(pfx|p12)$/i.test(f.name)) {
      setFile(null);
      setError('Selecione um arquivo .pfx ou .p12.');
      return;
    }
    if (f && f.size > MAX_CERT_BYTES) {
      setFile(null);
      setError('Arquivo grande demais (máximo 50 KB).');
      return;
    }
    setFile(f);
  };

  const submit = async () => {
    if (!file || !password) return;
    setBusy(true);
    setError(null);
    try {
      await onUpload(file, password);
      setFile(null);
      if (fileRef.current) fileRef.current.value = '';
    } catch (e) {
      setError(e instanceof NfseFunctionError ? nfseErrorMessage(e.payload) : nfseErrorMessage({ code: 'internal_error' }));
    } finally {
      setPassword(''); // a senha nunca fica em estado depois da chamada
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label htmlFor="nfse-cert-file">Certificado A1 (.pfx ou .p12)</Label>
        <Input id="nfse-cert-file" ref={fileRef} type="file" accept=".pfx,.p12"
          onChange={(e) => onFile(e.target.files?.[0] ?? null)} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="nfse-cert-password">Senha do certificado</Label>
        <Input id="nfse-cert-password" type="password" autoComplete="off" value={password}
          onChange={(e) => setPassword(e.target.value)} />
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="button" onClick={submit} disabled={disabled || busy || !file || !password}>
        {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
        {label}
      </Button>
    </div>
  );
}
