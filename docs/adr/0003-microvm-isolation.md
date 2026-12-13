# ADR 0003 — Hardware isolation
Status: Accepted principle; BoxLite candidate validated on one nested-KVM host for boot, resource limits and network behavior, with required egress controls: see [M0 nested-KVM validation](../validation/m0-ovh-nested-kvm.md). The #3 acceptance criteria are not closed by that report alone.
Untrusted builds and dynamic workloads use hardware-isolated microVMs; static files served directly. Abstract runtime boundary. Validate KVM, networking, resource limits and SDK/CLI/API. Firecracker alternative if candidate fails. No host execution fallback.
