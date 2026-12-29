# DevBrain Memory Capture Template

Use this template before adding durable DevBrain memory. The goal is to turn a chat observation, PR lesson, audit result, or repeated routing failure into a small routed fact with evidence.

Do not paste raw chat history. Distill it first.

## Capture

- Date:
- Trigger task or PR:
- Source evidence:
- One-sentence fact:
- Confidence: high / medium / low
- Scope: repo-wide / domain-specific / task-specific
- Sensitive data or secrets present: no / yes, redact before storing

## Route

- Knowledge type:
- Memory target:
- Why this target:
- Legacy retrieval maintenance explicitly requested (default no):
- Validation command:

## Routing Checklist

Use the [routing table](MEMORY_ROUTING.md#routing-table) for the destination.

- [ ] Record task progress through the local helper with the exact task ID and expected revision.
- [ ] For a portable fact, review sources, tests and Git blob pins for `memory/curated.json`. Check freshness on the clean commit.
- [ ] For repeated ownership decisions use `PROJECT_MEMORY.md`. Promote mandatory rules or gate changes only with reviewed scope and acceptance evidence.
- [ ] Leave legacy retrieval dormant unless explicitly requested.

## Promotion Questions

Answer these before editing durable memory:

1. Will this fact be useful again after the current task?
2. Is it an ownership, routing, validation, or safety fact rather than a one-time note?
3. Does source code, a test, a migration, or a route registry already provide the better canonical anchor?
4. Could this become stale quickly?
5. Does changing this memory require a retrieval refresh?

If the answer to the first two questions is no, keep the fact in a log or dossier instead of promoting it.

## Entry Draft

### Summary

Write one short paragraph.

### Canonical Anchors

- Source:
- First-touch file:
- Validation target:

### Stop Conditions

- Stop if:
- Do not touch:

### Evidence

- Command or PR:
- Result:

### Memory Update

- Target file:
- Optional legacy diagnostic, if requested:
- Follow-up:

## Do Not Store

- Secrets, tokens, credentials, production data, or patient data.
- Raw chat transcripts when a short fact is enough.
- Speculation without evidence.
- Temporary local paths unless the path is the actual repo contract.
- Personal workflow preference unless it is a durable repo rule.
