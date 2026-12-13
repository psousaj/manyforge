/**
 * `bun run caddyfile`: prints the Caddyfile for the current environment (the same `MANYFORGE_*`
 * variables the server reads, so the two cannot drift) on stdout. It writes nothing and starts
 * nothing; validate with `caddy validate --adapter caddyfile --config <file>`.
 */
import { generateCaddyfile, tlsWarnings } from "./caddyfile";
import { ConfigError, loadConfig } from "./config";

try {
  const config = loadConfig(process.env);
  if (config.tls === undefined) {
    console.error("TLS is not configured: set MANYFORGE_TLS_ASK_PORT (and the other MANYFORGE_TLS_* settings)");
    process.exit(2);
  }
  for (const warning of tlsWarnings(config.tls)) console.error(`warning: ${warning}`);
  process.stdout.write(generateCaddyfile({ ...config, tls: config.tls }));
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}
