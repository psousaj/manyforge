/**
 * The Banco tab's "Como o app usa o banco". Facts from docs/app-databases.md, docs/hosting.md
 * (managed variables) and the agent guide (packages/mcp-tools/src/agent-guide.md): the app reads
 * DATABASE_URL, keeps its pool at most one below the role's connection limit and migrates at boot.
 */

/** The role's limit is 5; the agent guide asks for a pool of at most 4, one connection left for a migration or an operator. */
export function poolSize(connectionLimit: number | null | undefined): number {
  const limit = connectionLimit ?? 5;
  return Math.max(1, limit - 1);
}

export function databaseSnippet(connectionLimit: number | null | undefined): string {
  const max = poolSize(connectionLimit);
  return `import { Pool } from "pg"; // qualquer driver PostgreSQL serve; este é um exemplo

// A ManyForge entrega DATABASE_URL ao app (produção e previews).
export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: ${max}, // o banco aceita até ${connectionLimit ?? 5} conexões: sobra uma para migrações
});

// Ao iniciar: crie ou migre o esquema antes de atender.
await db.query(\`CREATE TABLE IF NOT EXISTS pedidos (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id text NOT NULL, -- o userId do x-manyforge-auth-user, se usar o Auth
  criado_em timestamptz NOT NULL DEFAULT now()
)\`);`;
}
