// Compiled-executable entry (M0 #1). Embeds the platform .node via Bun's file loader and points the upstream
// napi loader at it BEFORE the SDK loads. Experiment only; not a production loader.
import addonPath from "../node_modules/@boxlite-ai/boxlite-linux-x64-gnu/boxlite.linux-x64-gnu.node" with { type: "file" };

process.env.NAPI_RS_NATIVE_LIBRARY_PATH = addonPath;
process.env.MF_COMPILED = "1";
const which = process.env.MF_ENTRY ?? "lifecycle";
// Literal specifiers so `bun build --compile` bundles every entry.
if (which === "lifecycle") await import("./lifecycle.ts");
else if (which === "detached") await import("./detached.ts");
else if (which === "recovery") await import("./recovery.ts");
else if (which === "bench") await import("./bench.ts");
else if (which === "net") await import("./net.ts");
else if (which === "net2") await import("./net2.ts");
else if (which === "net3") await import("./net3.ts");
else if (which === "errors") await import("./errors.ts");
else if (which === "workload") await import("./workload.ts");
else throw new Error(`unknown MF_ENTRY ${which}`);
