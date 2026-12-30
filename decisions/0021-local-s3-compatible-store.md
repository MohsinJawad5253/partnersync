# 0021 Local S3-compatible object store

- Status: accepted (by the owner on 2026-12-30), with the digest pinning recorded in Decision
- Date: 2026-12-29

## Context

The Compose twin needs an S3-compatible store that behaves like Supabase Storage's S3 protocol (SigV4, presigned URLs). The first choice, MinIO, could not be pulled: Docker Hub answered "pull access denied for minio/minio", and `quay.io/minio/minio:latest` has no manifest.

## Options

- MinIO from source or an older pinned image: unmaintained supply path.
- SeaweedFS (`chrislusf/seaweedfs`, S3 gateway, identities in a JSON file): pulls fine and passes a health check.
- Garage or RustFS: manifests exist, not evaluated.

## Decision

SeaweedFS in Docker Compose, bound to 127.0.0.1 with development-only credentials. Application code talks to the S3 API through an `ObjectStorage` interface, so the hosted Supabase Storage and the local store share one path.

Changed by the owner on 2026-12-30: every image in `docker-compose.yml` and in the CI database service is pinned by digest now, not before Phase 2. Each reference keeps its tag for reading and adds `@sha256:...` (the digest of the multi-platform index, checked with `docker buildx imagetools inspect` on 2026-12-30):

- `pgvector/pgvector:pg17@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061`
- `chrislusf/seaweedfs:latest@sha256:99e4fa17c0e5e449e75faa67957a6216b4c342f9c5ab868474c25d5f028c3aef`
- `axllent/mailpit:latest@sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721`

## Consequences

- Phase 2 must verify presigned upload and download against both SeaweedFS and Supabase. If SeaweedFS differs, switch the local store, not the interface.
- Updating an image is a deliberate change: pull the new tag, read its release notes, replace the digest, and run `node tools/check-local.mjs` and the RLS proof. Nothing updates by itself, so security fixes in these images are also manual.
- The Gitleaks image used in the docs is pinned by tag (`v8.30.1`), not by digest; that is a remaining gap, to close when the secret-scan step is next touched.
