# ADR 0007 — Static artifact-only MVP mode (no-KVM opt-in)
Status: Accepted as a narrowed first deliverable (operator selection "MVP estático (Recommended)" in the current conversation). Implemented as described; customer exposure not approved. This does not close M0, #8, or the full v0.1.0 gate.

## Context
The original v0.1.0 gate requires isolated Astro SSG builds from source (#8), which depends on M0 (#1–#4) and BoxLite on a KVM-capable host. The M0 evidence so far does not include real-KVM lifecycle proof (see [M0 #1 validation](../validation/m0-issue-1.md)). The owner wants a sellable static vertical slice that can proceed without KVM.

## Decision
A static-only mode may be delivered before M0 completes, under these limits:

- Accepted input: pre-compiled Astro static output (artifact) only. No source upload, no build, no install scripts.
- Serving: preview and publish of static files through the existing static gateway path. Preview serves the same digest that is later published.
- Publication: exact, immutable release by digest. Publishing never rebuilds or re-packages the artifact.
- Rollback: repoint the live release to a previously published digest.
- Out of scope in this mode: source builds, Astro SSR, Elysia, any dynamic workload, any tenant code execution, and any host execution of tenant-provided content.
- Not enabled: customer exposure. Public or customer-facing exposure requires separate owner approval after the controls below are evidenced.

Mode activation is explicit opt-in configuration. Disabling it stops accepting new artifacts and new publications; it does not reset publication pointers, release history, or security gates, and it does not automatically downgrade or reclassify existing workloads.

M0 remains the gate for BoxLite, microVM runtime, source builds, and dynamic hosting. Nothing in this mode weakens M0 security rules: no host execution, no weaker isolation, no Docker socket, no privileged mode.

## Amendment: direct publish (owner decision)
The owner decided that publishing straight to production, with no preview, must be possible for both static and dynamic artifacts. This relaxes one rule of this ADR, "Preview is served from digest X; publishing digest X serves identical bytes" in the validation list and the implicit "publish only previewed digests", and nothing else.

- **Default unchanged.** Preview, the owner's approval, then publish remains the normal, documented flow, and without the flag a digest with no live preview that was never published is still `409 digest_not_publishable`.
- **Opt-in, per call.** `publish` takes `direct: true` (REST body, SDK `publish(..., { direct: true })`, MCP `publish` input `direct`). The agent guide and the tool description say to use it only when the owner or customer explicitly asked to go straight to production, or for an operator hotfix; they say never to use it to save a step.
- **Only the preview requirement is skipped.** The artifact must be one this project uploaded (the store lookup is project-scoped: unknown or foreign digest is `404 artifact_not_found`), the same authorization applies, `expectedCurrentDigest` is still enforced and retention of an already published digest is unchanged. A dynamic artifact still goes through environment completeness and the health-gated rollout, so a failed gate leaves the pointer and the live release untouched. The release and the bytes served are still exactly the stored digest; nothing is rebuilt.
- **Auditable.** `release_history` gets a `source` column (`preview` or `direct`, migration `0016_release_source`, append-only; every earlier row is `preview`). A publish is `direct` only when the preview requirement was actually skipped. `GET .../releases`, the SDK and the `get_releases` tool expose it.
- **Rollback unchanged.** It only targets digests already in the history, however they went live.
- **Cost accepted.** A direct publish puts content in front of the public that no one reviewed in a preview. That is the owner's call and is why the flag is explicit and recorded. It does not change the statement that customer exposure remains unapproved until the owner approves it separately.

## Risks
- Scope drift: static-only evidence could be mistaken for M0 or #8 success. This ADR and the roadmap label it as a narrowed deliverable.
- Artifact content is untrusted even without execution. Path traversal, links, special files, and oversized archives must be rejected before serving.
- Operator error when toggling the mode.

## Rollback of the decision
Remove the opt-in flag or stop accepting artifacts. Existing published digests remain served and rollback-able. Reverting to the source-build path requires M0 evidence.

## Validation required before any preview or publish
- Artifact path, size, and SHA-256 hash recorded; checks reject traversal, links, special files and oversize input. Nothing in the artifact is executed.
- Authentication, per-project authorization, quotas, immutability, and deletion guards are verified by tests.
- Preview is served from digest X; publishing digest X serves identical bytes; rollback restores the prior digest. Each step is evidenced.
- Source-build, SSR and dynamic requests are rejected as unsupported in this mode.
- Previews are served from a dedicated registrable domain that is neither an ancestor of nor a sibling under the management host, preferably listed on the Public Suffix List, so tenant pages cannot set cookies on each other or on management. The gateway refuses a management host under the preview base domain.
- Exposure to customers remains unapproved until the owner approves it separately.
