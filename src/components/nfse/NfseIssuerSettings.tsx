import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Loader2, FileCheck2, AlertTriangle, ChevronsUpDown } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useClinic } from '@/contexts/ClinicContext';
import { useClinicFeature } from '@/hooks/useClinicFeature';
import { incomeTaxService } from '@/services/incomeTaxService';
import { NfseFunctionError } from '@/services/nfseIssuers';
import {
  useNfseIssuer, useSaveNfseIssuer, useUploadNfseCertificate, useVerifyNfseIssuer,
  useEmitNfseTest, useCancelNfseTest, useNfseTestNotes, useNfseProductionEnabled,
} from '@/hooks/useNfseIssuer';
import type { NfseIssuer, NfseIssuerInput, NfsePersonKind } from '@/types/nfseIssuer';
import { nextStepFor, statusLabel, certDaysLeft, productionLockMessage } from './nfseIssuerStatus';
import { nfseErrorMessage, nfseSaveErrorMessage } from './nfseErrorMessages';
import { NfseCertificateUpload } from './NfseCertificateUpload';
import { loadMunicipios, findMunicipioCode, isKnownMunicipio, normalizeUf, type Municipio } from './municipios';

const NOTE_STATUS: Record<string, string> = {
  issued: 'Emitida', pending_check: 'Em verificação', rejected: 'Rejeitada', canceled: 'Cancelada', processing: 'Processando',
};

const UFS = ['AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'];
const digits = (s: string) => s.replace(/\D/g, '');

export interface FormState {
  person_kind: NfsePersonKind;
  document: string;
  holder_cpf: string;
  legal_name: string;
  municipal_registration: string;
  city_ibge_code: string;
  address_uf: string;
  tax_regime: string;
  simples_anexo: string;
  special_regime: string;
  service_code: string;
  iss_rate: string;
  default_description: string;
  approx_tax_rate: string;
  simples_apuracao: string;
  send_patient_as_dest: boolean;
  app_emission_start_date: string;
}

const EMPTY: FormState = {
  person_kind: 'pj', document: '', holder_cpf: '', legal_name: '', municipal_registration: '',
  city_ibge_code: '', address_uf: '', tax_regime: 'simples', simples_anexo: '', special_regime: '0',
  service_code: '041201', iss_rate: '', default_description: 'Serviços odontológicos',
  approx_tax_rate: '', simples_apuracao: '1', send_patient_as_dest: false, app_emission_start_date: '',
};

function fromIssuer(i: NfseIssuer): FormState {
  return {
    person_kind: i.person_kind as NfsePersonKind,
    document: i.document, holder_cpf: i.holder_cpf ?? '', legal_name: i.legal_name,
    municipal_registration: i.municipal_registration ?? '', city_ibge_code: i.city_ibge_code ?? '',
    address_uf: i.address_uf ?? '', tax_regime: i.tax_regime, simples_anexo: i.simples_anexo ?? '',
    special_regime: i.special_regime, service_code: i.service_code,
    iss_rate: i.iss_rate == null ? '' : String(i.iss_rate), default_description: i.default_description ?? '',
    approx_tax_rate: i.approx_tax_rate == null ? '' : String(i.approx_tax_rate),
    // NULL (emissor da fase 1) fica '' = "não escolhido": só vira valor se o usuário escolher
    simples_apuracao: i.simples_apuracao ?? '',
    send_patient_as_dest: i.send_patient_as_dest === true,
    app_emission_start_date: i.app_emission_start_date ?? '',
  };
}

const REGIME_MAP: Record<string, string> = { simples: 'simples', lucro_presumido: 'presumido', lucro_real: 'real' };
const ANEXO_MAP: Record<string, string> = { anexo_iii: 'III', anexo_v: 'V' };

const DEFAULT_REGIME: Record<NfsePersonKind, string> = {
  pj: 'simples', pfae: 'pf_contribuinte', pf: 'pf_nao_contribuinte',
};

/** Troca o tipo de pessoa e reseta o regime para um válido no novo tipo (CHECK do banco: PJ só simples/mei/presumido/real). */
export function applyPersonKind(f: FormState, kind: NfsePersonKind): FormState {
  if (f.person_kind === kind) return f;
  const tax_regime = DEFAULT_REGIME[kind];
  return { ...f, person_kind: kind, tax_regime, simples_anexo: tax_regime === 'simples' ? f.simples_anexo : '' };
}

export function toInput(f: FormState, saved?: Pick<NfseIssuer, 'simples_apuracao'> | null): NfseIssuerInput {
  const isPf = f.person_kind === 'pf';
  const regime = f.person_kind === 'pfae' ? 'pf_contribuinte' : isPf ? 'pf_nao_contribuinte' : f.tax_regime;
  const rate = f.iss_rate.trim().replace(',', '.');
  const approx = f.approx_tax_rate.trim().replace(',', '.');
  return {
    document_type: isPf ? 'cpf' : 'cnpj',
    document: digits(f.document),
    person_kind: f.person_kind,
    holder_cpf: f.person_kind === 'pfae' ? digits(f.holder_cpf) : null,
    legal_name: f.legal_name.trim(),
    municipal_registration: f.municipal_registration.trim() || null,
    city_ibge_code: f.city_ibge_code.trim() || null,
    address_uf: f.address_uf || null,
    tax_regime: regime,
    simples_anexo: regime === 'simples' && f.simples_anexo ? f.simples_anexo : null,
    special_regime: f.special_regime,
    service_code: f.service_code.trim(),
    iss_rate: rate === '' ? null : Number(rate),
    default_description: f.default_description.trim() || null,
    approx_tax_rate: regime === 'simples' && approx !== '' ? Math.round(Number(approx) * 100) / 100 : null,
    // Emissor existente com apuração NULL e nada escolhido: não envia (o guard do banco trata qualquer
    // mudança nesse campo como dado fiscal e rebaixaria o status). O DPS já assume '1' quando é NULL.
    simples_apuracao: regime !== 'simples' ? null
      : (['1', '2', '3'] as const).find((v) => v === f.simples_apuracao)
        ?? (saved && saved.simples_apuracao == null ? null : '1'),
    send_patient_as_dest: f.send_patient_as_dest,
    app_emission_start_date: f.app_emission_start_date || null,
  };
}

/** Alíquota aproximada válida: vazia, ou número de 0 a 99,99. */
export function approxRateInvalid(raw: string): boolean {
  const t = raw.trim().replace(',', '.');
  if (t === '') return false;
  const n = Number(t);
  return !Number.isFinite(n) || n < 0 || n >= 100;
}

function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Data de corte no passado só é aceita se for exatamente a já salva (nunca uma data nova anterior a hoje). */
export function cutoffInvalid(saved: string, cur: string, today: string = todayLocal()): boolean {
  return cur !== '' && cur !== saved && cur < today;
}

const FISCAL_KEYS: (keyof FormState)[] = ['city_ibge_code', 'municipal_registration', 'document', 'person_kind', 'holder_cpf'];
// Alíquota aproximada e anexo do Simples ficam de fora: mudam todo mês (DAS/fator R) e não rebaixam o emissor
// (migration 20261203_nfse_status_guard_rate.sql).
const NOTE_KEYS: (keyof FormState)[] = ['tax_regime', 'special_regime', 'service_code', 'iss_rate', 'default_description',
  'simples_apuracao', 'send_patient_as_dest'];

export function fiscalChangeWarning(status: string, saved: FormState, cur: FormState, hasCert = false): string | null {
  const norm = (k: keyof FormState, f: FormState) => {
    const v = f[k];
    if (typeof v === 'boolean') return String(v);
    return k === 'document' || k === 'holder_cpf' ? digits(v) : v.trim();
  };
  const changed = (keys: (keyof FormState)[]) => keys.some((k) => norm(k, saved) !== norm(k, cur));
  if (hasCert && changed(['document', 'person_kind', 'holder_cpf'])) {
    return 'Isso apagará o certificado enviado e exigirá novo envio, nova verificação e nova nota de teste.';
  }
  if (status === 'production' && changed(FISCAL_KEYS)) {
    return 'Isso tira o emissor de produção e exigirá nova verificação, nova nota de teste e nova liberação.';
  }
  if (status === 'production' && changed(NOTE_KEYS)) {
    return 'Isso tira o emissor de produção até uma nova nota de teste e nova liberação.';
  }
  if ((status === 'verified' || status === 'test_ok') && changed(FISCAL_KEYS)) {
    return 'Isso exigirá nova verificação e nova nota de teste.';
  }
  if (status === 'test_ok' && changed(NOTE_KEYS)) return 'Isso exigirá nova nota de teste.';
  return null;
}

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** Seção só aparece para clínicas com o recurso 'nfse' liberado (enquanto carrega, não renderiza). */
export function NfseIssuerSettings() {
  const { enabled } = useClinicFeature('nfse');
  if (!enabled) return null;
  return <NfseIssuerSettingsContent />;
}

function NfseIssuerSettingsContent() {
  const { clinicId } = useClinic();
  const { toast } = useToast();
  const { data: issuer, isLoading } = useNfseIssuer(clinicId);
  const { data: profile } = useQuery({
    queryKey: ['fiscal-profile', clinicId],
    queryFn: () => incomeTaxService.getFiscalProfile(),
    enabled: !!clinicId && !issuer && !isLoading,
  });
  const { data: productionEnabled = false } = useNfseProductionEnabled();
  const save = useSaveNfseIssuer(clinicId, issuer?.id);
  const upload = useUploadNfseCertificate(clinicId);
  const verify = useVerifyNfseIssuer(clinicId);
  const emit = useEmitNfseTest(clinicId);
  const cancel = useCancelNfseTest(clinicId);

  const [form, setForm] = useState<FormState>(EMPTY);
  const [loadedId, setLoadedId] = useState<string | null | undefined>(undefined);
  const [profileApplied, setProfileApplied] = useState(false);
  const [municipios, setMunicipios] = useState<Municipio[] | null>(null);
  const [cityOpen, setCityOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    loadMunicipios().then((l) => { if (alive) setMunicipios(l); }).catch(() => { /* sem lista: município não pode ser salvo */ });
    return () => { alive = false; };
  }, []);

  // sincroniza o formulário com o emissor salvo (uma vez por emissor)
  useEffect(() => {
    if (isLoading) return;
    const id = issuer?.id ?? null;
    if (loadedId === id) return;
    setLoadedId(id);
    if (issuer) setForm(fromIssuer(issuer));
  }, [issuer, isLoading, loadedId]);

  // pré-preenche do perfil fiscal só quando ainda não há emissor
  useEffect(() => {
    if (issuer || profileApplied || !profile || !municipios) return;
    setProfileApplied(true);
    const uf = normalizeUf(profile.pf_state, UFS);
    setForm((f) => {
      const pj = profile.pj_enabled || !!profile.pj_cnpj;
      return {
        ...f,
        person_kind: pj ? 'pj' : 'pfae',
        document: pj ? (profile.pj_cnpj ?? '') : '',
        holder_cpf: profile.pf_cpf ?? '',
        legal_name: profile.pj_razao_social ?? '',
        tax_regime: pj ? (REGIME_MAP[profile.pj_regime_tributario ?? ''] ?? DEFAULT_REGIME.pj) : DEFAULT_REGIME.pfae,
        simples_anexo: ANEXO_MAP[profile.simples_anexo as string] ?? '',
        address_uf: uf,
        city_ibge_code: (uf && findMunicipioCode(municipios, profile.pf_city ?? '', uf)) || '',
      };
    });
  }, [profile, issuer, profileApplied, municipios]);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  const cityInvalid = form.city_ibge_code !== '' && (!municipios || !isKnownMunicipio(municipios, form.city_ibge_code));
  const docLen = form.person_kind === 'pf' ? 11 : 14;
  const docInvalid = digits(form.document).length !== docLen;
  const holderInvalid = form.person_kind === 'pfae' && digits(form.holder_cpf).length !== 11;
  const isSimples = form.person_kind === 'pj' && form.tax_regime === 'simples';
  const rateInvalid = isSimples && approxRateInvalid(form.approx_tax_rate);
  // trava por emissor: só quando ESTE emissor já está em produção e a data já foi definida
  const cutoffLocked = productionEnabled && issuer?.status === 'production' && !!issuer.app_emission_start_date;
  const cutoffBad = !cutoffLocked && cutoffInvalid(issuer?.app_emission_start_date ?? '', form.app_emission_start_date);
  const formInvalid = rateInvalid || cutoffBad || cityInvalid || docInvalid || holderInvalid || !form.legal_name.trim() || !/^\d{6}$/.test(form.service_code);

  const warning = useMemo(
    () => (issuer ? fiscalChangeWarning(issuer.status, fromIssuer(issuer), form, !!issuer.cert_valid_until) : null),
    [issuer, form],
  );

  const step = nextStepFor(issuer ?? null);
  const daysLeft = certDaysLeft(issuer?.cert_valid_until ?? null);

  const fail = (e: unknown) => {
    const payload = e instanceof NfseFunctionError ? e.payload : { code: 'internal_error' };
    toast({ variant: 'destructive', title: 'Erro', description: nfseErrorMessage(payload) });
  };

  const handleSave = async () => {
    try {
      await save.mutateAsync(toInput(form, issuer));
      toast({ title: 'Salvo', description: 'Emissor de NFS-e salvo.' });
    } catch (e) {
      toast({ variant: 'destructive', title: 'Erro', description: nfseSaveErrorMessage(e) });
    }
  };

  const handleUpload = async (file: File, password: string) => {
    await upload.mutateAsync({ issuerId: issuer!.id, file, password });
    toast({ title: 'Certificado enviado', description: 'Certificado validado e armazenado com segurança.' });
  };

  const handleVerify = async () => {
    try {
      const r = await verify.mutateAsync(issuer!.id);
      if (r.convenio === true) toast({ title: 'Verificado', description: 'Certificado e município verificados.' });
      else toast({ variant: 'destructive', title: 'Município sem convênio', description: r.message ?? 'Município não conveniado.' });
    } catch (e) { fail(e); }
  };

  // nota de teste
  const [takerCpf, setTakerCpf] = useState('');
  const [takerName, setTakerName] = useState('');
  const [amount, setAmount] = useState('1,00');
  const [competence, setCompetence] = useState(currentMonth());
  const [description, setDescription] = useState('');
  const { data: testNotes = [] } = useNfseTestNotes(clinicId, issuer?.id);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [justificativa, setJustificativa] = useState('');
  const [noteMsg, setNoteMsg] = useState<string | null>(null);

  useEffect(() => {
    if (issuer?.default_description && !description) setDescription(issuer.default_description);
  }, [issuer?.default_description]); // eslint-disable-line react-hooks/exhaustive-deps

  const amountNumber = Number(amount.replace(/\./g, '').replace(',', '.'));
  const noteInvalid = digits(takerCpf).length !== 11 || !takerName.trim() || !description.trim()
    || !Number.isFinite(amountNumber) || amountNumber <= 0;

  const handleEmit = async () => {
    setNoteMsg(null);
    try {
      const r = await emit.mutateAsync({
        issuerId: issuer!.id, takerCpf: digits(takerCpf), takerName: takerName.trim(), description: description.trim(),
        amount: Math.round(amountNumber * 100) / 100, competence: `${competence}-01`,
      });
      // só 'issued' é "emitida"; fila, verificação e processamento nunca (R8)
      switch (r.outcome) {
        case 'issued': setNoteMsg('Nota de teste emitida (sem validade fiscal).'); break;
        case 'queued': setNoteMsg(nfseErrorMessage({ code: 'queued' })); break;
        case 'rejected': setNoteMsg(nfseErrorMessage({ code: 'note_rejected', codes: r.codes })); break;
        case 'processing': setNoteMsg('Nota em processamento. Aguarde e confira a lista abaixo.'); break;
        default: setNoteMsg(nfseErrorMessage({ code: 'pending_check' }));
      }
    } catch (e) {
      setNoteMsg(e instanceof NfseFunctionError ? nfseErrorMessage(e.payload) : nfseErrorMessage({ code: 'internal_error' }));
    }
  };

  const justOk = justificativa.trim().length >= 15 && justificativa.trim().length <= 255;
  const handleCancel = async () => {
    if (!cancelId) return;
    setNoteMsg(null);
    try {
      const r = await cancel.mutateAsync({ documentId: cancelId, justificativa: justificativa.trim() });
      setCancelId(null);
      setJustificativa('');
      // 'cancelada' só com confirmação do governo; 202 cancel_unconfirmed é verificação (R8)
      setNoteMsg(r.outcome === 'canceled' ? 'Nota de teste cancelada.' : nfseErrorMessage({ code: 'cancel_unconfirmed' }));
    } catch (e) {
      setNoteMsg(e instanceof NfseFunctionError ? nfseErrorMessage(e.payload) : nfseErrorMessage({ code: 'internal_error' }));
    }
  };

  if (isLoading) {
    return <Card><CardContent className="py-8 flex justify-center"><Loader2 className="h-5 w-5 animate-spin" /></CardContent></Card>;
  }

  const isPfae = form.person_kind === 'pfae';
  const isPf = form.person_kind === 'pf';

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2"><FileCheck2 className="h-5 w-5" /> Emissão de NFS-e</CardTitle>
          {issuer && <Badge variant="secondary">{statusLabel(issuer.status)}</Badge>}
        </div>
        <CardDescription>Configure o emissor da conta, envie o certificado A1 e faça uma nota de teste.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>Tipo de emissor</Label>
            <Select value={form.person_kind} onValueChange={(v) => setForm((f) => applyPersonKind(f, v as NfsePersonKind))}>
              <SelectTrigger aria-label="Tipo de emissor"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="pj">Empresa (CNPJ)</SelectItem>
                <SelectItem value="pfae">Dentista autônomo (CNPJ PF)</SelectItem>
                <SelectItem value="pf">CPF dispensado de CNPJ</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-document">{isPf ? 'CPF' : 'CNPJ'}</Label>
            <Input id="nfse-document" value={form.document} onChange={(e) => set('document', e.target.value)} />
          </div>
          {isPfae && (
            <div className="space-y-1">
              <Label htmlFor="nfse-holder">CPF do titular</Label>
              <Input id="nfse-holder" value={form.holder_cpf} onChange={(e) => set('holder_cpf', e.target.value)} />
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="nfse-name">Razão social / nome</Label>
            <Input id="nfse-name" value={form.legal_name} onChange={(e) => set('legal_name', e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-im">Inscrição municipal</Label>
            <Input id="nfse-im" value={form.municipal_registration} onChange={(e) => set('municipal_registration', e.target.value)} />
            <p className="text-xs text-muted-foreground">Deixe em branco, a menos que a inscrição esteja cadastrada no CNC NFS-e do município. Se a prefeitura não cadastrou, o governo recusa a nota (erro E0120).</p>
          </div>
          <div className="space-y-1">
            <Label>UF</Label>
            <Select value={form.address_uf} onValueChange={(v) => setForm((f) => ({
              ...f, address_uf: v,
              city_ibge_code: municipios?.find((m) => m[0] === f.city_ibge_code)?.[2] === v ? f.city_ibge_code : '',
            }))}>
              <SelectTrigger aria-label="UF"><SelectValue placeholder="UF" /></SelectTrigger>
              <SelectContent>{UFS.map((u) => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-city">Município</Label>
            <Popover open={cityOpen} onOpenChange={setCityOpen}>
              <PopoverTrigger asChild>
                <Button id="nfse-city" type="button" variant="outline" role="combobox" aria-expanded={cityOpen}
                  disabled={!form.address_uf || !municipios} className="w-full justify-between font-normal">
                  {municipios?.find((m) => m[0] === form.city_ibge_code)?.[1]
                    ?? (form.city_ibge_code || (municipios ? 'Selecione o município' : 'Carregando...'))}
                  <ChevronsUpDown className="h-4 w-4 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="p-0 w-[var(--radix-popover-trigger-width)]">
                <Command>
                  <CommandInput placeholder="Buscar município" />
                  <CommandList>
                    <CommandEmpty>Nenhum município encontrado.</CommandEmpty>
                    {(municipios ?? []).filter((m) => m[2] === form.address_uf).map((m) => (
                      <CommandItem key={m[0]} value={`${m[1]} ${m[0]}`}
                        onSelect={() => { set('city_ibge_code', m[0]); setCityOpen(false); }}>
                        {m[1]}
                      </CommandItem>
                    ))}
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
            {form.city_ibge_code && <p className="text-xs text-muted-foreground">Código IBGE: {form.city_ibge_code}</p>}
            {cityInvalid && <p role="alert" className="text-xs text-destructive">Município inválido: escolha um da lista.</p>}
          </div>
          {form.person_kind === 'pj' && (
            <div className="space-y-1">
              <Label>Regime tributário</Label>
              <Select value={form.tax_regime} onValueChange={(v) => set('tax_regime', v)}>
                <SelectTrigger aria-label="Regime tributário"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="simples">Simples Nacional</SelectItem>
                  <SelectItem value="mei">MEI</SelectItem>
                  <SelectItem value="presumido">Lucro presumido</SelectItem>
                  <SelectItem value="real">Lucro real</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          {form.person_kind === 'pj' && form.tax_regime === 'simples' && (
            <div className="space-y-1">
              <Label>Anexo do Simples</Label>
              <Select value={form.simples_anexo} onValueChange={(v) => set('simples_anexo', v)}>
                <SelectTrigger aria-label="Anexo do Simples"><SelectValue placeholder="Anexo" /></SelectTrigger>
                <SelectContent>{['I','II','III','IV','V'].map((a) => <SelectItem key={a} value={a}>Anexo {a}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1">
            <Label>Regime especial</Label>
            <Select value={form.special_regime} onValueChange={(v) => set('special_regime', v)}>
              <SelectTrigger aria-label="Regime especial"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="0">Nenhum</SelectItem>
                <SelectItem value="5">Profissional autônomo</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-service">Código do serviço</Label>
            <Input id="nfse-service" value={form.service_code} onChange={(e) => set('service_code', digits(e.target.value))} maxLength={6} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="nfse-rate">Alíquota ISS (%)</Label>
            <Input id="nfse-rate" inputMode="decimal" value={form.iss_rate} onChange={(e) => set('iss_rate', e.target.value)} />
          </div>
          {isSimples && (
            <>
              <div className="space-y-1">
                <Label htmlFor="nfse-approx">Alíquota aproximada do Simples (%)</Label>
                <Input id="nfse-approx" inputMode="decimal" value={form.approx_tax_rate}
                  onChange={(e) => set('approx_tax_rate', e.target.value)} aria-invalid={rateInvalid} />
                {rateInvalid && <p role="alert" className="text-xs text-destructive">Informe de 0 a 99,99.</p>}
              </div>
              <div className="space-y-1">
                <Label>Regime de apuração do Simples</Label>
                <Select value={form.simples_apuracao || '1'} onValueChange={(v) => set('simples_apuracao', v)}>
                  <SelectTrigger aria-label="Regime de apuração do Simples"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1">Tudo pelo Simples</SelectItem>
                    <SelectItem value="2">ISS fora do Simples</SelectItem>
                    <SelectItem value="3">Tudo fora do Simples</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </>
          )}
          <div className="space-y-1 sm:col-span-2">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="nfse-dest">Enviar o paciente como destinatário quando ele não for quem pagou</Label>
              <Switch id="nfse-dest" checked={form.send_patient_as_dest}
                onCheckedChange={(v) => set('send_patient_as_dest', v)} />
            </div>
            <p className="text-xs text-muted-foreground">Só ligue se o contador orientar. O CPF do paciente (ex.: filho menor) passa a aparecer na nota.</p>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="nfse-cutoff">Emitir pelo sistema a partir de</Label>
            <Input id="nfse-cutoff" type="date" value={form.app_emission_start_date}
              readOnly={cutoffLocked} min={cutoffLocked ? undefined : todayLocal()}
              onChange={(e) => set('app_emission_start_date', e.target.value)} aria-invalid={cutoffBad} />
            <p className="text-xs text-muted-foreground">Pagamentos anteriores ficam como emitidos fora do sistema</p>
            {cutoffLocked && (
              <p className="text-xs text-amber-700">Data de corte travada após a liberação da produção. Alterações só pelo suporte (SQL), com a consulta prévia.</p>
            )}
            <p className="text-xs text-amber-700">Use a data em que a clínica começa a emitir pelo sistema (o dia da virada ou depois). Nunca uma data no passado: pagamentos antigos já marcados podem voltar como pendentes e gerar nota em dobro.</p>
            {cutoffBad && <p role="alert" className="text-xs text-destructive">Data anterior a hoje não é permitida.</p>}
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="nfse-desc">Descrição padrão do serviço</Label>
            <Input id="nfse-desc" value={form.default_description} onChange={(e) => set('default_description', e.target.value)} />
          </div>
        </div>

        {warning && (
          <p className="flex items-center gap-2 text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-3">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{warning}</span>
          </p>
        )}
        <Button type="button" onClick={handleSave} disabled={formInvalid || save.isPending}>
          {save.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
          Salvar emissor
        </Button>

        {issuer && (
          <div className="border-t pt-4 space-y-4">
            <h3 className="font-medium">Certificado digital</h3>
            {issuer.cert_valid_until && (
              <div className="text-sm space-y-1">
                <p>Titular: {issuer.cert_subject ?? '—'}</p>
                <p>Documento: {issuer.cert_document ?? '—'}</p>
                <p>Validade: {new Date(issuer.cert_valid_until).toLocaleDateString('pt-BR')}</p>
                {step === 'cert_expired' && <p className="text-destructive">Certificado vencido. Envie um novo.</p>}
                {daysLeft !== null && daysLeft >= 0 && daysLeft < 30 && (
                  <p className="text-amber-700">Certificado vence em {daysLeft} dia(s). Envie um novo antes do vencimento.</p>
                )}
              </div>
            )}
            {(step === 'upload_cert' || step === 'cert_expired' || issuer.cert_valid_until) && (
              <NfseCertificateUpload
                label={step === 'upload_cert' ? 'Enviar certificado' : 'Substituir certificado'}
                onUpload={handleUpload}
              />
            )}
            {step === 'verify' && (
              <Button type="button" onClick={handleVerify} disabled={verify.isPending}>
                {verify.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Verificar certificado e município
              </Button>
            )}

            {(step === 'test_note' || step === 'done') && (
              <div className="space-y-3 border rounded-md p-4">
                <h3 className="font-medium">Nota de teste</h3>
                <p className="text-xs text-muted-foreground">Emitida em ambiente de produção restrita, sem validade fiscal.</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="nfse-taker-cpf">CPF do tomador</Label>
                    <Input id="nfse-taker-cpf" inputMode="numeric" value={takerCpf} onChange={(e) => setTakerCpf(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="nfse-taker-name">Nome do tomador</Label>
                    <Input id="nfse-taker-name" value={takerName} onChange={(e) => setTakerName(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="nfse-amount">Valor (R$)</Label>
                    <Input id="nfse-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="nfse-competence">Competência</Label>
                    <Input id="nfse-competence" type="month" value={competence} onChange={(e) => setCompetence(e.target.value)} />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="nfse-note-desc">Descrição</Label>
                    <Input id="nfse-note-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
                  </div>
                </div>
                <Button type="button" onClick={handleEmit} disabled={noteInvalid || emit.isPending}>
                  {emit.isPending && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                  Emitir nota de teste
                </Button>
                {noteMsg && <p role="status" className="text-sm">{noteMsg}</p>}
                {testNotes.length > 0 && (
                  <ul className="space-y-2 pt-2 border-t text-sm" aria-label="Notas de teste">
                    {testNotes.map((n) => (
                      <li key={n.id} className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          {NOTE_STATUS[n.status] ?? n.status} — {new Date(n.created_at).toLocaleDateString('pt-BR')}
                          {n.dps_id ? <span className="text-xs text-muted-foreground"> — {n.dps_id}</span> : null}
                        </span>
                        {n.status === 'issued' && (
                          <Button type="button" size="sm" variant="outline" onClick={() => { setCancelId(n.id); setJustificativa(''); }}>
                            Cancelar
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {cancelId && (
                  <div className="space-y-2 pt-2 border-t">
                    <Label htmlFor="nfse-just">Justificativa do cancelamento (15 a 255 caracteres)</Label>
                    <Input id="nfse-just" value={justificativa} onChange={(e) => setJustificativa(e.target.value)} />
                    <Button type="button" variant="outline" onClick={handleCancel} disabled={!justOk || cancel.isPending}>
                      Confirmar cancelamento
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {productionLockMessage(productionEnabled) && (
          <p className="text-sm text-muted-foreground">{productionLockMessage(productionEnabled)}</p>
        )}
      </CardContent>
    </Card>
  );
}
