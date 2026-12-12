// Diagnostic variant: embed the platform .node in the compiled executable via
// Bun's `with { type: "file" }` and point the upstream napi loader at it through
// its documented NAPI_RS_NATIVE_LIBRARY_PATH override BEFORE the SDK is loaded.
// Fixture only: not a production loader.
import addonPath from "../node_modules/@boxlite-ai/boxlite-linux-x64-gnu/boxlite.linux-x64-gnu.node" with { type: "file" };

process.env.NAPI_RS_NATIVE_LIBRARY_PATH = addonPath;
console.error(`[embedded] NAPI_RS_NATIVE_LIBRARY_PATH=${addonPath}`);
await import("./native-probe.ts");
