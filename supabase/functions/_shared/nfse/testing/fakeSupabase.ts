// Supabase falso (tabelas em memória, rpcs nfse_reserve_dps/nfse_payment_blocks/nfse_payment_warnings/nfse_production_enabled, storage) para testes das funções NFS-e.
// Só deve ser importado por testes.
export type Row = Record<string, unknown>;
type Res = { data: unknown; error: unknown; count?: number };

class FakeQuery {
  private filters: ((r: Row) => boolean)[] = [];
  private op: "select" | "insert" | "update" = "select";
  private payload: Row | Row[] | null = null;
  private single = false;
  private returning = false;

  constructor(private db: FakeSupabase, private table: string) {}

  select(_cols?: string) {
    if (this.op !== "select") this.returning = true;
    return this;
  }
  insert(row: Row | Row[]) {
    this.op = "insert";
    this.payload = row;
    return this;
  }
  update(patch: Row) {
    this.op = "update";
    this.payload = patch;
    return this;
  }
  eq(col: string, val: unknown) {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  /** Só `col.is.null` e `col.lt.<valor>` separados por vírgula (o que o código de produção usa). */
  or(expr: string) {
    const conds = expr.split(",").map((c) => {
      const [col, op, ...rest] = c.split(".");
      const val = rest.join(".");
      return (r: Row) => {
        if (op === "is" && val === "null") return r[col] == null;
        if (op === "lt") return r[col] != null && Date.parse(String(r[col])) < Date.parse(val);
        throw new Error("fake or(): condição não suportada");
      };
    });
    this.filters.push((r) => conds.some((f) => f(r)));
    return this;
  }
  maybeSingle() {
    this.single = true;
    return this;
  }

  private exec(): Res {
    const rows = (this.db.tables[this.table] ??= []);
    if (this.db.failOn === `${this.table}:${this.op}` || this.db.failOn === this.table) {
      return { data: null, error: { message: "boom" } };
    }
    if (this.op === "insert") {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload!];
      rows.push(...list.map((r) => ({ ...r })));
      return { data: null, error: null };
    }
    if (this.op === "update") {
      const hit = rows.filter((r) => this.filters.every((f) => f(r)));
      for (const r of hit) Object.assign(r, this.payload);
      this.db.updates.push({ table: this.table, patch: { ...(this.payload as Row) } });
      return { data: this.returning ? hit.map((r) => ({ ...r })) : null, error: null };
    }
    const found = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.single) return { data: found[0] ? { ...found[0] } : null, error: null };
    return { data: found.map((r) => ({ ...r })), error: null };
  }

  then<T1, T2>(res?: (v: Res) => T1, rej?: (e: unknown) => T2) {
    return Promise.resolve().then(() => this.exec()).then(res, rej);
  }
}

export class FakeSupabase {
  tables: Record<string, Row[]> = {};
  failOn: string | null = null;
  updates: { table: string; patch: Row }[] = [];
  rpcCalls: { fn: string; args: Row }[] = [];
  objects = new Map<string, { body: string; contentType?: string }>();
  failUpload = false;
  users = new Map<string, { id: string }>();
  private seq = new Map<string, number>();

  auth = {
    getUser: (token: string) => {
      const user = this.users.get(token);
      return Promise.resolve(
        user ? { data: { user }, error: null } : { data: { user: null }, error: { message: "invalid" } },
      );
    },
  };

  storage = {
    from: (bucket: string) => ({
      upload: async (path: string, body: Blob | string, opts?: { contentType?: string; upsert?: boolean }) => {
        if (this.failUpload) return { data: null, error: { message: "upload boom" } };
        const text = typeof body === "string" ? body : await body.text();
        this.objects.set(`${bucket}/${path}`, { body: text, contentType: opts?.contentType });
        return { data: { path }, error: null };
      },
    }),
  };

  /** nfse_production_enabled() */
  productionEnabled = false;

  from(table: string) {
    // views "secure" do banco: no fake, as mesmas linhas (já com os campos decifrados semeados)
    const alias: Record<string, string> = {
      financial_transactions_secure: "financial_transactions",
      patients_secure: "patients",
    };
    return new FakeQuery(this, alias[table] ?? table);
  }

  private activeDoc(ftId: unknown, env: unknown): Row | undefined {
    return (this.tables.nfse_documents ?? []).find((d) =>
      d.financial_transaction_id === ftId && d.environment === env &&
      ["processing", "pending_check", "queued", "issued"].includes(String(d.status))
    );
  }

  // Emula public.nfse_payment_blocks_for_issuer (mesma ordem de códigos).
  blocksFor(ftId: unknown, env: unknown): string[] | null {
    const ft = (this.tables.financial_transactions ?? []).find((f) => f.id === ftId);
    if (!ft) return null;
    const issuer = (this.tables.nfse_issuers ?? []).find((i) => i.clinic_id === ft.clinic_id);
    if (ft.type !== "income") return ["not_income"];
    const out: string[] = [];
    // depósito de 'Crédito do Paciente' não tem bloqueio próprio (Task 7c)
    if (!ft.date) out.push("payment_date_missing");
    // receita de valor zero nunca vira nota (Task 7d)
    if (ft.amount == null || Number(ft.amount) <= 0) out.push("invalid_amount");
    const active = this.activeDoc(ftId, env);
    if (active) out.push(active.issuer_id ? "active_note" : "external_note");
    const cutoff = issuer?.app_emission_start_date as string | null | undefined;
    // R12: o vínculo amplo (orçamento + dente) só cobre pagamento antes do corte (sem corte: sempre);
    // marcação por pagamento (7b) cobre só o próprio pagamento
    const wide = !cutoff || !ft.date || String(ft.date) < cutoff;
    const external = (this.tables.nfse_documents ?? []).some((n) =>
      n.clinic_id === ft.clinic_id && n.environment === "production" &&
      ["issued", "substituted"].includes(String(n.status)) &&
      (n.financial_transaction_id === ft.id ||
        (wide && !(n.issued_externally && n.financial_transaction_id != null) &&
          n.budget_id != null && n.budget_id === ft.related_entity_id && n.tooth_index != null &&
          n.tooth_index === ft.tooth_index))
    );
    if (external && !out.includes("external_note")) out.push("external_note");
    // revisão final (I3): o corte só vale em produção
    if (env === "production") {
      if (cutoff && ft.date && String(ft.date) < cutoff) out.push("before_cutoff");
      if (!cutoff) out.push("cutoff_not_set");
    }
    return out;
  }

  // Emula public.nfse_payment_warnings_for_issuer (revisão final, I2).
  warningsFor(ftId: unknown): string[] | null {
    const ft = (this.tables.financial_transactions ?? []).find((f) => f.id === ftId);
    if (!ft) return null;
    const issuer = (this.tables.nfse_issuers ?? []).find((i) => i.clinic_id === ft.clinic_id);
    const cutoff = issuer?.app_emission_start_date as string | null | undefined;
    if (ft.type !== "income" || !cutoff || !ft.date || String(ft.date) < cutoff) return [];
    if (ft.related_entity_id == null || ft.tooth_index == null) return [];
    const legacy = (this.tables.nfse_documents ?? []).some((n) =>
      n.clinic_id === ft.clinic_id && n.environment === "production" &&
      ["issued", "substituted"].includes(String(n.status)) && n.issued_externally === true &&
      n.financial_transaction_id == null && n.budget_id === ft.related_entity_id && n.tooth_index === ft.tooth_index
    );
    return legacy ? ["legacy_tooth_mark"] : [];
  }

  // Emula nfse_reserve_dps: valida doc/cidade contra o emissor, incrementa a sequência e cria a nota.
  rpc(fn: string, args: Row = {}): Promise<Res> {
    this.rpcCalls.push({ fn, args: { ...args } });
    if (this.failOn === "rpc" || this.failOn === `rpc:${fn}`) {
      return Promise.resolve({ data: null, error: { message: "rpc boom" } });
    }
    if (fn === "nfse_production_enabled") return Promise.resolve({ data: this.productionEnabled, error: null });
    if (fn === "nfse_payment_warnings") {
      const w = this.warningsFor(args.p_financial_transaction_id);
      return Promise.resolve(w ? { data: w, error: null } : { data: null, error: { message: "não encontrado" } });
    }
    if (fn === "nfse_payment_blocks") {
      const b = this.blocksFor(args.p_financial_transaction_id, args.p_environment);
      return Promise.resolve(b ? { data: b, error: null } : { data: null, error: { message: "não encontrado" } });
    }
    if (fn !== "nfse_reserve_dps") {
      return Promise.resolve({ data: null, error: { message: "rpc boom" } });
    }
    const issuer = (this.tables.nfse_issuers ?? []).find((i) => i.id === args.p_issuer_id);
    if (
      !issuer || issuer.document !== args.p_doc || issuer.document_type !== args.p_doc_type ||
      issuer.city_ibge_code !== args.p_city_ibge
    ) {
      return Promise.resolve({ data: null, error: { message: "não conferem" } });
    }
    if (args.p_financial_transaction_id) {
      const b = this.blocksFor(args.p_financial_transaction_id, args.p_environment) ?? ["not_found"];
      const MSG: Record<string, string> = {
        not_income: "nfse_reserve_dps: pagamento não é receita",
        patient_credit: "NFSE_PATIENT_CREDIT: x",
        payment_date_missing: "NFSE_PAYMENT_DATE_MISSING: x",
        invalid_amount: "NFSE_INVALID_AMOUNT: x",
        external_note: "NFSE_EXTERNAL_NOTE: x",
        before_cutoff: "NFSE_BEFORE_CUTOFF: x",
        cutoff_not_set: "NFSE_CUTOFF_NOT_SET: x",
        not_found: "nfse_reserve_dps: pagamento não pertence à clínica do emissor",
      };
      if (b[0] === "active_note") {
        const d = this.activeDoc(args.p_financial_transaction_id, args.p_environment)!;
        return Promise.resolve({
          data: [{ document_id: d.id, dps_id: d.dps_id, dps_number: d.dps_number, created: false }],
          error: null,
        });
      }
      if (b[0]) return Promise.resolve({ data: null, error: { message: MSG[b[0]] } });
    }
    const series = String(args.p_series).padStart(5, "0");
    const key = `${args.p_issuer_id}|${args.p_environment}|${series}`;
    const n = (this.seq.get(key) ?? 0) + 1;
    this.seq.set(key, n);
    const dpsId = "DPS" + args.p_city_ibge + (args.p_doc_type === "cnpj" ? "2" : "1") +
      String(args.p_doc).padStart(14, "0") + series + String(n).padStart(15, "0");
    const id = crypto.randomUUID();
    (this.tables.nfse_documents ??= []).push({
      id,
      clinic_id: issuer.clinic_id,
      financial_transaction_id: args.p_financial_transaction_id,
      invoice_number: dpsId,
      issue_date: "2000-01-01",
      service_value: 0,
      status: "processing",
      environment: args.p_environment,
      issuer_id: args.p_issuer_id,
      dps_id: dpsId,
      dps_number: n,
      issued_externally: false,
      competence: args.p_competence ?? null,
      attempt_count: 0,
    });
    return Promise.resolve({ data: [{ document_id: id, dps_id: dpsId, dps_number: n, created: true }], error: null });
  }
}

/** Captura console.* durante fn (para garantir que nada sensível é logado). */
export async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, debug: console.debug, info: console.info };
  const grab = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  Object.assign(console, { log: grab, warn: grab, error: grab, debug: grab, info: grab });
  try {
    return { result: await fn(), out: lines.join("\n") };
  } finally {
    Object.assign(console, orig);
  }
}
