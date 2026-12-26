import pg from "pg";
import { INFRA_TABLES, type FindOptions, type Row, type Store, type TableSpec, type Tx, type Where } from "./store";

// timestamptz as ISO strings, bigint as number (ids stay far below 2^53).
pg.types.setTypeParser(1184, (value: string) => new Date(value).toISOString());
pg.types.setTypeParser(20, (value: string) => Number(value));

/** Identifiers come from code only; this is a guard, not an escaping scheme. */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("invalid identifier");
  return `"${name}"`;
}

export class PgStore implements Store {
  private readonly pool: pg.Pool;
  private readonly specs = new Map<string, TableSpec>();

  constructor(connectionString: string, schema: string, tables: TableSpec[]) {
    ident(schema);
    this.pool = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 10 });
    this.pool.on("error", () => {});
    for (const spec of [...INFRA_TABLES, ...tables]) this.specs.set(spec.name, spec);
  }

  async tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(this.view(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  private value(table: string, column: string, value: unknown): unknown {
    if (value === undefined) return null;
    if (value !== null && this.specs.get(table)?.json?.includes(column)) return JSON.stringify(value);
    return value;
  }

  private where(table: string, where: Where, params: unknown[]): string {
    const parts = Object.entries(where).map(([column, expected]) => {
      const name = ident(column);
      if (expected === null) return `${name} IS NULL`;
      if (Array.isArray(expected)) {
        params.push(expected);
        return `${name} = ANY($${params.length})`;
      }
      if (typeof expected === "object") {
        const range = expected as { lt?: unknown; lte?: unknown };
        const bounds: string[] = [];
        if (range.lt !== undefined) bounds.push(`${name} < $${params.push(range.lt)}`);
        if (range.lte !== undefined) bounds.push(`${name} <= $${params.push(range.lte)}`);
        return bounds.join(" AND ");
      }
      return `${name} = $${params.push(this.value(table, column, expected))}`;
    });
    return parts.length > 0 ? ` WHERE ${parts.join(" AND ")}` : "";
  }

  private view(client: pg.PoolClient): Tx {
    const find = async <T>(table: string, where: Where = {}, options: FindOptions = {}): Promise<T[]> => {
      const params: unknown[] = [];
      let sql = `SELECT * FROM ${ident(table)}${this.where(table, where, params)}`;
      if (options.orderBy) sql += ` ORDER BY ${ident(options.orderBy)}${options.desc ? " DESC" : ""}`;
      if (options.limit !== undefined) sql += ` LIMIT ${Math.trunc(options.limit)}`;
      return (await client.query(sql, params)).rows as T[];
    };
    return {
      insert: async (table: string, row: Row) => {
        const columns = Object.keys(row).filter((c) => row[c] !== undefined);
        const params = columns.map((c) => this.value(table, c, row[c]));
        const sql = `INSERT INTO ${ident(table)} (${columns.map(ident).join(",")}) VALUES (${columns
          .map((_, i) => `$${i + 1}`)
          .join(",")}) ON CONFLICT DO NOTHING`;
        return (await client.query(sql, params)).rowCount === 1;
      },
      find,
      findOne: async <T>(table: string, where: Where) => (await find<T>(table, where, { limit: 1 }))[0],
      update: async (table: string, where: Where, patch: Row) => {
        const params: unknown[] = [];
        const sets = Object.keys(patch).map((c) => `${ident(c)} = $${params.push(this.value(table, c, patch[c]))}`);
        const sql = `UPDATE ${ident(table)} SET ${sets.join(",")}${this.where(table, where, params)}`;
        return (await client.query(sql, params)).rowCount ?? 0;
      },
      delete: async (table: string, where: Where) => {
        const params: unknown[] = [];
        return (await client.query(`DELETE FROM ${ident(table)}${this.where(table, where, params)}`, params)).rowCount ?? 0;
      },
      lock: async (key: string) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      },
    };
  }
}
