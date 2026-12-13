import { Elysia } from "elysia";
const port = Number(process.env.PORT ?? 3000);
new Elysia()
  .get("/health", () => ({ ok: true, runtime: `bun ${Bun.version}`, pid: process.pid, uptimeS: process.uptime() }))
  .post("/echo", ({ body }) => ({ echoed: body }))
  .get("/slow", async () => { await Bun.sleep(50); return { ok: true }; })
  .listen({ port, hostname: process.env.HOST ?? "0.0.0.0" });
console.log(`elysia listening on ${process.env.HOST ?? "0.0.0.0"}:${port}`);
