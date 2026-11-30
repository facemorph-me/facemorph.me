# Changelog

All notable changes to `browser-model-manager` are recorded here. Versions follow [semantic versioning](https://semver.org/);
while the major version is 0, a minor release may break the API and a patch release does not. A published version
is never changed: a fix is a new version. Each tarball carries `PROVENANCE.json`, naming the commit and the digest
of the `dist/` it was built from ([releasing](../../docs/packages/RELEASING.md)).

## 0.1.1 (30 November 2026)

- A storage write that Chromium refuses with `AbortError` ("Failed to write data to data pipe") instead of
  `QuotaExceededError` is now reported as the quota refusal it is (`CacheQuotaExceeded`, event `quota-exceeded`),
  so the caller can continue without durable storage. Before, it reached the caller as a cancellation. It is a race
  inside Chromium, seen on GitHub-hosted runners for 1 to 2 of 24 refused 16 MiB writes. A real cancellation is
  still an `AbortError`.
- When one chunk's write is refused while others are still downloading, the acquisition rejects with that refusal,
  not with the stopped chunks' cancellation.

## 0.1.0 (29 November 2026)

First release.

- Acquisition only after the app or person authorizes it; construction and status reads make no request.
- Verified local storage in OPFS, with a Cache Storage fallback; quota checks, eviction and reference-counted leases.
- A verified local reader the engine loads models through, and typed invalidation.
- The model manifest schema (`schema/model-manifest.v1.schema.json`).
