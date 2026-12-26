/**
 * Small table store used by every service. PgStore runs it against PostgreSQL; MemoryStore is for tests and
 * enforces the same primary and unique keys, declared in TableSpec.
 */
export type Row = Record<string, unknown>;
/** Per column: a value means equality, null means IS NULL, an array means IN, {lt} / {lte} mean comparison. */
export type Where = Record<string, unknown>;

export interface TableSpec {
  name: string;
  pk: string[];
  unique?: { cols: string[]; where?: Where }[];
  /** jsonb columns. */
  json?: string[];
  /** Auto-increment column. */
  serial?: string;
  immutable?: string[];
}

export interface FindOptions { orderBy?: string; desc?: boolean; limit?: number }

export interface Tx {
  /** Returns false when a primary or unique key already exists. */
  insert(table: string, row: Row): Promise<boolean>;
  find<T = Row>(table: string, where?: Where, options?: FindOptions): Promise<T[]>;
  findOne<T = Row>(table: string, where: Where): Promise<T | undefined>;
  update(table: string, where: Where, patch: Row): Promise<number>;
  delete(table: string, where: Where): Promise<number>;
  /** Transaction-scoped advisory lock. */
  lock(key: string): Promise<void>;
}

export interface Store {
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}

/** Every schema has these. */
export const INFRA_TABLES: TableSpec[] = [
  { name: "outbox", pk: ["id"], serial: "id", json: ["envelope"] },
  { name: "inbox", pk: ["message_id"] },
  { name: "retries", pk: ["message_id"], json: ["envelope"] },
];

export function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([column, expected]) => {
    const actual = row[column] ?? null;
    if (expected === null) return actual === null;
    if (Array.isArray(expected)) return expected.includes(actual);
    if (typeof expected === "object") {
      const range = expected as { lt?: string | number; lte?: string | number };
      if (actual === null) return false;
      const value = actual as string | number;
      if (range.lt !== undefined && !(value < range.lt)) return false;
      if (range.lte !== undefined && !(value <= range.lte)) return false;
      return true;
    }
    return actual === expected;
  });
}

export class MemoryStore implements Store {
  private data = new Map<string, Row[]>();
  private serials = new Map<string, number>();
  private specs = new Map<string, TableSpec>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(tables: TableSpec[]) {
    for (const spec of [...INFRA_TABLES, ...tables]) {
      this.specs.set(spec.name, spec);
      this.data.set(spec.name, []);
    }
  }

  /** Transactions are serialized and rolled back from a snapshot. Do not nest them. */
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const run = async () => {
      const snapshot = structuredClone(this.data);
      try {
        return await work(this.view());
      } catch (error) {
        this.data = snapshot;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Test helper. */
  rows<T = Row>(table: string): T[] {
    return structuredClone(this.data.get(table) ?? []) as T[];
  }

  private table(name: string): { spec: TableSpec; rows: Row[] } {
    const spec = this.specs.get(name);
    const rows = this.data.get(name);
    if (!spec || !rows) throw new Error(`unknown table ${name}`);
    return { spec, rows };
  }

  private conflicts(spec: TableSpec, rows: Row[], row: Row): boolean {
    const keys = [{ cols: spec.pk, where: undefined as Where | undefined }, ...(spec.unique ?? [])];
    return keys.some(({ cols, where }) => {
      if (where && !matches(row, where)) return false;
      if (cols.some((c) => row[c] === null || row[c] === undefined)) return false;
      return rows.some((other) => other !== row && (!where || matches(other, where)) && cols.every((c) => other[c] === row[c]));
    });
  }

  private view(): Tx {
    return {
      insert: async (table, input) => {
        const { spec, rows } = this.table(table);
        const row = structuredClone(input);
        if (spec.serial && row[spec.serial] === undefined) {
          const next = (this.serials.get(table) ?? 0) + 1;
          this.serials.set(table, next);
          row[spec.serial] = next;
        }
        if (this.conflicts(spec, rows, row)) return false;
        rows.push(row);
        return true;
      },
      find: async <T>(table: string, where: Where = {}, options: FindOptions = {}) => {
        let found = this.table(table).rows.filter((row) => matches(row, where));
        const { orderBy, desc, limit } = options;
        if (orderBy) {
          found = [...found].sort((a, b) => {
            const x = a[orderBy] as string | number;
            const y = b[orderBy] as string | number;
            return (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1);
          });
        }
        if (limit !== undefined) found = found.slice(0, limit);
        return structuredClone(found) as T[];
      },
      findOne: async <T>(table: string, where: Where) => {
        const row = this.table(table).rows.find((r) => matches(r, where));
        return row ? (structuredClone(row) as T) : undefined;
      },
      update: async (table, where, patch) => {
        const { spec, rows } = this.table(table);
        const targets = rows.filter((row) => matches(row, where));
        for (const row of targets) {
          for (const column of spec.immutable ?? []) {
            if (column in patch && JSON.stringify(patch[column]) !== JSON.stringify(row[column])) {
              throw new Error(`column ${column} is immutable`);
            }
          }
          Object.assign(row, structuredClone(patch));
          if (this.conflicts(spec, rows, row)) throw new Error(`unique violation on ${table}`);
        }
        return targets.length;
      },
      delete: async (table, where) => {
        const { rows } = this.table(table);
        let removed = 0;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (matches(rows[i]!, where)) {
            rows.splice(i, 1);
            removed += 1;
          }
        }
        return removed;
      },
      lock: async () => {},
    };
  }
}
