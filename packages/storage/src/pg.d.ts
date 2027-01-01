declare module 'pg' {
  export class Pool {
    constructor(config: { connectionString?: string });
    query(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
    end(): Promise<void>;
  }
}
