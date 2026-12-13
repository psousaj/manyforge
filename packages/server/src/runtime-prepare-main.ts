import { ConfigError } from "./config";
import { PreflightError } from "./runtime-preflight";
import { prepareRuntime } from "./runtime-prepare";

try {
  const results = await prepareRuntime(process.env);
  console.error(`manyforge-runtime: ready: ${results.length} runtime image${results.length === 1 ? "" : "s"} prepared`);
  process.exit(0);
} catch (error) {
  if (error instanceof ConfigError || error instanceof PreflightError) {
    console.error(error.message);
    process.exit(2);
  }
  console.error(`runtime prepare failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exit(1);
}
