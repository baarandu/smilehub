// Supabase falso (tabelas em memória, rpc nfse_reserve_dps, storage) para testes das funções NFS-e.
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

  from(table: string) {
    return new FakeQuery(this, table);
  }

  // Emula nfse_reserve_dps: valida doc/cidade contra o emissor, incrementa a sequência e cria a nota.
  rpc(fn: string, args: Row): Promise<Res> {
    this.rpcCalls.push({ fn, args: { ...args } });
    if (fn !== "nfse_reserve_dps" || this.failOn === "rpc") {
      return Promise.resolve({ data: null, error: { message: "rpc boom" } });
    }
    const issuer = (this.tables.nfse_issuers ?? []).find((i) => i.id === args.p_issuer_id);
    if (
      !issuer || issuer.document !== args.p_doc || issuer.document_type !== args.p_doc_type ||
      issuer.city_ibge_code !== args.p_city_ibge
    ) {
      return Promise.resolve({ data: null, error: { message: "não conferem" } });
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
    });
    return Promise.resolve({ data: [{ document_id: id, dps_id: dpsId, dps_number: n }], error: null });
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
