/** Tries to open the BoxLite home that another process holds and prints the typed error code (or "opened"). */
import { SandboxError } from "@manyforge/sandbox";
import { openRuntime } from "./support";

try {
  const runtime = await openRuntime();
  console.log("opened");
  await runtime.close();
} catch (error) {
  console.log(error instanceof SandboxError ? error.code : `other:${(error as Error).message}`);
}
