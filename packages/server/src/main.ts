import { tlsWarnings } from "./caddyfile";
import { ConfigError, loadConfig } from "./config";
import { startServer } from "./server";

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}

const running = await startServer(config).catch((error: unknown) => {
  console.error(`failed to start: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(1);
});
console.error(
  `manyforge (static artifact-only mode) listening on ${running.hostname}:${running.port}; management host ${config.managementHost}`,
);
if (config.tls !== undefined) {
  console.error(`manyforge: certificate ask endpoint on 127.0.0.1:${config.tls.askPort} (loopback only, for Caddy)`);
  for (const warning of tlsWarnings(config.tls)) console.error(`manyforge: warning: ${warning}`);
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void running.stop().finally(() => process.exit(0));
  });
}
