import { z } from "zod";

// The server's Content-Security-Policy forbids eval. Zod's object parsers probe `new Function("")` to compile themselves the first time a
// schema is built; the probe is caught, but the browser still reports it as a violation. `jitless` skips the probe and uses the
// interpreted path (these payloads are tiny). This module is imported first by main.ts because schemas are built at import time.
z.config({ jitless: true });
