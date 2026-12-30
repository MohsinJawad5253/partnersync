# 0006 LLM and embeddings, rate limits and data retention

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Free only, synthetic documents only (ADR 0007). Provider terms read 2026-12-29.

## Options

- Google Gemini API free tier. Terms: unpaid-tier content is used to improve Google products and human reviewers may read it. Paid tier is not used that way. India is on the available-regions list. Free limits for text models were not on the pages I could read, and structured-output support is not confirmed by those pages.
- Groq free tier. About 10 requests a minute, 100 a day, 8,000 tokens a minute, 200,000 a day for some models (the plan column is unlabelled). Not retained by default, abuse logs up to 30 days. Small.
- Mistral. Free mode has no API usage.

## Decision

- Gemini free tier is the first provider, Groq a small fallback, both behind `Llm` and `Embeddings` interfaces chosen by settings. No billing account is attached to the Google project.
- Limits are settings with conservative defaults. The owner sends the AI Studio numbers before Phase 3.
- One rate limiter in Postgres (token bucket per provider and project) is shared by every job and every worker, hosted or local, because limits are per project. Calls that cannot run now show "queued", retry with backoff, and never fail the document.
- Results are cached by file hash, section hash, prompt version and model.
- Output must pass Zod validation. If a model lacks reliable structured output, we fall back to JSON-in-text with strict validation and one repair attempt.
- Embeddings are optional. If unavailable, search is full-text only.
- Document text is untrusted: no tools during extraction, fenced as data, injection tests (Phase 3).
- Data gate: real MOUs are never sent until a no-retention, India-hosted setup exists.

## Consequences

- Throughput is low. Long documents queue.
- Prompt or model changes need the small live evaluation (about 5 documents, capped calls) before merge.
