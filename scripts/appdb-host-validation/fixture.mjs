import { Elysia } from "elysia";
import postgres from "postgres";

const port = Number(process.env.PORT || 3000);
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const sql = postgres(url, { max: 2, connect_timeout: 5 });
await sql`CREATE TABLE IF NOT EXISTS mf_host_validation (id bigserial PRIMARY KEY, payload text NOT NULL)`;

const app = new Elysia()
  .get("/healthz", () => ({ ok: true }))
  .get("/whoami", async () => {
    const [row] = await sql`SELECT current_user AS user, current_database() AS database`;
    return row;
  })
  .get("/probe", async ({ query }) => {
    const target = new URL(process.env.DATABASE_URL);
    target.pathname = `/${query.db || ""}`;
    let client;
    try {
      client = postgres(target.toString(), { max: 1, connect_timeout: 3 });
      await client`SELECT 1`;
      return { connected: true, sqlstate: null };
    } catch (error) {
      return { connected: false, sqlstate: typeof error.code === "string" ? error.code : null };
    } finally {
      await client?.end({ timeout: 1 }).catch(() => {});
    }
  })
  .get("/direct", async () => {
    const target = process.env.MF_VALIDATION_PG_DIRECT;
    if (!target) return { connected: false };
    let socket;
    try {
      const [hostname, rawPort] = target.split(":");
      socket = await Bun.connect({
        hostname,
        port: Number(rawPort),
        socket: { open() {}, data() {}, close() {}, error() {} },
      });
      return { connected: true };
    } catch {
      return { connected: false };
    } finally {
      socket?.terminate();
    }
  })
  .get("/__validation/credential", ({ request, set }) => {
    if (request.headers.get("X-MF-Validation") !== process.env.MF_VALIDATION_TOKEN) {
      set.status = 404;
      return;
    }
    return { url: process.env.DATABASE_URL };
  })
  .post("/fill", async ({ query }) => {
    const count = Math.min(1000, Math.max(1, Number(query.count || 100)));
    const payload = "x".repeat(8192);
    await sql.begin(async (tx) => {
      for (let i = 0; i < count; i += 1) {
        await tx`INSERT INTO mf_host_validation (payload) VALUES (${payload})`;
      }
    });
    return { inserted: count };
  })
  .get("/count", async () => {
    const [row] = await sql`SELECT count(*)::integer AS count FROM mf_host_validation`;
    return row;
  })
  .onError(({ set }) => {
    set.status = 503;
    return { error: "database operation failed" };
  })
  .listen(port);
