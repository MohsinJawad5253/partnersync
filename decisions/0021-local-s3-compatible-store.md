# 0021 Local S3-compatible object store

- Status: proposed
- Date: 2026-12-29

## Context

The Compose twin needs an S3-compatible store that behaves like Supabase Storage's S3 protocol (SigV4, presigned URLs). The first choice, MinIO, could not be pulled: Docker Hub answered "pull access denied for minio/minio", and `quay.io/minio/minio:latest` has no manifest.

## Options

- MinIO from source or an older pinned image: unmaintained supply path.
- SeaweedFS (`chrislusf/seaweedfs`, S3 gateway, identities in a JSON file): pulls fine and passes a health check.
- Garage or RustFS: manifests exist, not evaluated.

## Decision

SeaweedFS in Docker Compose, bound to 127.0.0.1 with development-only credentials. Application code talks to the S3 API through an `ObjectStorage` interface, so the hosted Supabase Storage and the local store share one path.

## Consequences

- Phase 2 must verify presigned upload and download against both SeaweedFS and Supabase. If SeaweedFS differs, switch the local store, not the interface.
- Image tags are floating (`latest`) in Compose for now. Pin by digest before Phase 2.
