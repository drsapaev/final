# DevBrain knowledge curation

This review promotes reusable, source-backed project knowledge into [curated.json](memory/curated.json). The catalog is tracked by Git and is available to agents in clean clones through the existing DevBrain recall helper. It contains no local task identifiers, worktree paths or raw task messages.

## Review scope

The local snapshot contained 729 knowledge entries across 3,477 events and 223 tasks, including this review's initial checkpoint. The earlier count of 222 tasks excluded that checkpoint. The source baseline was `d969b7426c04031df772bd484486c4a29f4fa081`.

| Source check | Entries |
| --- | ---: |
| All pinned anchors match the baseline | 33 |
| At least one changed anchor, with no missing anchor | 331 |
| At least one missing anchor | 275 |
| No anchors | 90 |
| Total | 729 |

The original scopes were 126 repo, 136 task and 467 worktree. These labels describe provenance, not proof of current behavior. The hash comparison accepts Git's clean LF or CRLF representation. It does not establish semantic correctness.

The review compared keys, normalized summaries and explicit supersession references. It found 724 distinct IDs, 664 distinct keys, 59 repeated-key groups, six identical normalized-summary groups and 57 distinct supersession references. A cross-key word-overlap screen found two additional high-overlap pairs. These signals were used to find candidates for review. Key equality and word overlap alone cannot establish equivalence.

A source-symbol search across 4,205 tracked source and test files identified 171 entries with a symbol hint at an original location and two with an alternate-location hint. Another 432 had no reliable symbol locator and 91 required authoritative decision evidence. The 33 hash-matching entries are counted separately. Symbol matches are navigation hints, not confirmation of a claim. Historical task outcomes, runtime observations and unanchored decisions were not promoted on that basis.

## Resolution

The portable catalog now contains 38 distinct entries, including the six previously tracked entries. Claims were rewritten from current source and focused tests or runbooks. Anchors pin the reviewed Git blobs. The catalog uses one entry per selected topic and omits raw historical wording and private metadata.

Examples of how conflicting or overlapping evidence was resolved

- Older appointment notes described no duration snapshot. The current Appointment model has an optional duration snapshot, and the service-selection code captures one under specific conditions. Display names remain separate from canonical service IDs.
- Patient slot listing and the pure public availability policy use different calculations. The catalog identifies both boundaries and directs readers to the actual caller and writer.
- Queue profile publication and parent availability are separate checks. Conflicting parent claims produce an unavailable conflict state.
- Duplicate staging notification proxy notes were combined into one source-backed entry. The current Nginx configuration defines the dedicated WebSocket location.
- Repeated translation and product decisions without a current authoritative source were excluded. A local task assertion cannot establish an approved product decision by itself.

Local event history remains append-only. This review does not rewrite or delete local records, and local recall may still expose historical entries. Check provenance and current source before using any recalled claim. No runtime behavior, migrations or production data were changed.

## Maintenance

Review a claim and its source before updating the catalog. Keep paths repository-relative, use SHA-256 of the Git blob, and avoid names, patient information, credentials, personal paths and transient task evidence. Keep one key per concept. When an anchor changes, recheck the claim before refreshing its hash. The helper treats a dirty catalog as worktree-only until it is committed.

Run the DevBrain memory tests and check that the catalog passes the helper's status validation. The [automatic memory protocol](AUTOMATIC_MEMORY.md) describes recall and capture. Revert the reviewed catalog and documentation commit to roll back the promotion. Local history remains intact.
