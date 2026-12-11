# ADR 0003 — Hardware isolation
Status: Accepted principle; BoxLite candidate pending M0.
Untrusted builds and dynamic workloads use hardware-isolated microVMs; static files served directly. Abstract runtime boundary. Validate KVM, networking, resource limits and SDK/CLI/API. Firecracker alternative if candidate fails. No host execution fallback.
