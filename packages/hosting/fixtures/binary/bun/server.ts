// Compiled-binary fixture (test code): `/health`, `/` (an env value and the artifact's marker file) and `/__log`.
import { readFileSync } from "node:fs";

const marker = readFileSync("marker.txt", "utf8").trim(); // relative to the artifact directory, the working directory

Bun.serve({
  hostname: process.env.HOST,
  port: Number(process.env.PORT),
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return new Response("ok");
    if (pathname === "/__log") {
      console.log(`secret-in-log: ${process.env.FIXTURE_SECRET}`);
      return new Response("logged");
    }
    if (pathname === "/") {
      return Response.json({ marker, lang: "bun", env: process.env.FIXTURE_GREETING ?? "", database: process.env.DATABASE_URL ?? "" });
    }
    return new Response("not found", { status: 404 });
  },
});
