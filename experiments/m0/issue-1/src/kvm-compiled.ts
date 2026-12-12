// Compiled-executable entry for the KVM lifecycle probe (separate required check;
// `bun run kvm` remains the source-mode workflow API). Embeds the platform addon
// via Bun's file loader and points the upstream napi loader at it BEFORE the SDK
// loads. Fixture only: not a production loader. The executable re-invokes itself
// for owned phase children using explicit `--phase` arguments (validated).
import addonPath from "../node_modules/@boxlite-ai/boxlite-linux-x64-gnu/boxlite.linux-x64-gnu.node" with { type: "file" };

process.env.NAPI_RS_NATIVE_LIBRARY_PATH = addonPath;
await import("./kvm-lifecycle.ts");
