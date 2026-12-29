# 0014 Search design

- Status: proposed
- Date: 2026-12-29

## Decision

- Hybrid: Postgres full-text (tsvector, GIN) plus vector similarity, fused with reciprocal rank.
- Vector search starts as exact distance scoped to the organisation or MOU. An HNSW index cannot lead with `organization_id` and tenant filtering can reduce its recall. HNSW or per-tenant partial indexes are added only when measurements of recall and latency justify them.
- Embeddings are optional (free-tier limits). Without them, search is full-text only.
- Q&A answers must cite page and clause, and answer "not found" when evidence is missing. Groundedness is measured on an evaluation set.

## Consequences

- Storage is small with exact search at demo scale. Embedding dimensions and model are fixed per index and recorded.
