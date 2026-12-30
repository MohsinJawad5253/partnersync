# 0014 Search design

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Users search MOU text and ask questions that must cite page and clause. Free-tier storage and embedding limits apply (ADR 0007, `docs/free-tier-limits.md`). A separate vector database is out of scope for v1 (plan.md section 10).

## Options

- Full-text search only: always available, no meaning-based matching.
- Vector search only: depends on embeddings, which are optional.
- Hybrid full-text plus vector with reciprocal rank fusion: chosen.
- Vector index: exact distance first, or HNSW from the start. HNSW cannot lead with `organization_id` and tenant filtering can reduce recall, so HNSW or per-tenant partial indexes wait for measurements.

## Decision

- Hybrid: Postgres full-text (tsvector, GIN) plus vector similarity, fused with reciprocal rank.
- Vector search starts as exact distance scoped to the organisation or MOU. An HNSW index cannot lead with `organization_id` and tenant filtering can reduce its recall. HNSW or per-tenant partial indexes are added only when measurements of recall and latency justify them.
- Embeddings are optional (free-tier limits). Without them, search is full-text only.
- Q&A answers must cite page and clause, and answer "not found" when evidence is missing. Groundedness is measured on an evaluation set.

## Consequences

- Storage is small with exact search at demo scale. Embedding dimensions and model are fixed per index and recorded.
