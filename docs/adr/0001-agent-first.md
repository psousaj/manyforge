# ADR 0001 — Agent-first control plane
Status: Accepted. Amended 2026-12-18 (dashboard stack, issue #13).

Expose lifecycle via REST and MCP; dashboard and SDK share domain services and scoped auth. Git optional. Tradeoff: stable machine contracts and auditability take priority over UI breadth.

## Dashboard (amendment, 2026-12-18)
The dashboard is an **operator-only** single-page app (customers never log in; they only see their published sites). It is built with **Vue 3 + Vite** (Vue Router, TanStack Vue Query, Pinia, shadcn-vue + Tailwind CSS, Zod, VeeValidate; Vitest and Playwright for tests), replacing the earlier "Astro dashboard". Reason: the dashboard is an interactive client of the management API, not a content site, so a SPA stack fits better; Astro remains a supported **tenant** application kind.

It is served by ManyForge itself at `https://<managementHost>/dashboard`, same origin as the API, and shipped inside the image and the native executable, so its version always matches the API and there is nothing extra to operate. The operator logs in with the operator password (`MANYFORGE_OPERATOR_PASSWORD_HASH`, the same verification and lockout as the remote MCP OAuth login) and gets a `__Host-` HttpOnly, `SameSite=Strict` session cookie. The session is only another operator credential for the same `/v1` routes (FR-11: no privileged bypass); cookie requests must carry a same-origin `Origin` and the `X-ManyForge-Dashboard` header. It covers every MCP capability, including project deletion.
