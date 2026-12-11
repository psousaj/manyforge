# ADR 0005 — Control-plane runtime
Status: Proposed.
Prefer Bun for Elysia and compiled distribution; Node.js + tsup remains alternative. Test BoxLite bindings, lifecycle, packaging and target architecture. tsup bundling alone does not produce standalone native binary; evaluate distribution explicitly. Do not change application framework scope (Astro/Elysia). Record evidence and select runtime after M0.
