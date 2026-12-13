/** Plants a BoxLite box that ManyForge never created in the shared home, then exits (releasing the SDK lock). */
import { loadBoxliteSdk } from "../sdk";
import { IMAGE, paths } from "./support";

const { home } = paths();
const sdk = await loadBoxliteSdk();
const raw = sdk.createRuntime({ homeDir: home });
// A box ManyForge never created, left behind in the same BoxLite home.
await raw.create(
  {
    image: IMAGE,
    cpus: 1,
    memoryMib: 128,
    diskSizeGb: 1,
    autoRemove: false,
    detach: false,
    security: { jailerEnabled: false },
    entrypoint: ["sleep"],
    cmd: ["infinity"],
    network: { outbound: { mode: "disabled" } },
  },
  "foreign-box",
);
await raw.shutdown(3);
console.log("planted");
process.exit(0);
