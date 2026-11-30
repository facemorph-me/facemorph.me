// Where model files may also come from (fm-fr9s): application configuration for the manager's `alternateOrigins`.
// models.facemorph.me (R2, separate storage from the site; added after one edge answered HTTP 500 for a chunk for
// twenty-five minutes on 20 October, candidate 6107f80) is used only when the page itself is facemorph.me or one of
// its subdomains, the candidate's runtimeMirror() scoping. A local harness, a preview host or any other origin gets
// no alternate, so it never contacts models.facemorph.me. The mirror copies only the site's immutable /runtime/
// files, so pass these origins to the cache that acquires the runtime manifest's assets, not to other fetches.

export const MODEL_ALTERNATE_ORIGIN = 'https://models.facemorph.me';

/** True for facemorph.me and its subdomains, never for a look-alike such as `notfacemorph.me`. */
export const isFacemorphHost = (hostname: string): boolean =>
  hostname === 'facemorph.me' || hostname.endsWith('.facemorph.me');

/** The manager's `alternateOrigins` for a page on `hostname` (`location.hostname`). */
export function modelAlternateOrigins(hostname: string): readonly string[] {
  return isFacemorphHost(hostname) ? Object.freeze([MODEL_ALTERNATE_ORIGIN]) : Object.freeze([]);
}

/**
 * The sites that each serve the whole pinned runtime under /runtime/ (operator, 30 November 2026: production is
 * isolated from the test site). The pinned manifests name next.facemorph.me in their URLs, and their bytes are pinned
 * (the app and every saved face carry the manifest's digest), so they cannot be rewritten per site. Instead the page
 * reads them on its own site: facemorph.me never loads a model file, or runs runtime code, from next.facemorph.me.
 */
export const RUNTIME_SITE_ORIGINS: readonly string[] = Object.freeze([
  'https://facemorph.me',
  'https://next.facemorph.me',
]);

/**
 * `value` (a manifest or descriptor, already checked against its pin) with every runtime URL on a runtime site moved
 * to the page's own origin. Unchanged unless the page itself is one of those sites, so a local harness, a test host
 * or a preview keeps the URLs as written. Only absolute https URLs under /runtime/ change; digests and sizes do not,
 * so every file is still checked against the same pin. Pure: returns a copy.
 */
export function onPageSite<T>(value: T, pageOrigin: string): T {
  if (!RUNTIME_SITE_ORIGINS.includes(pageOrigin)) return value;
  const move = (v: unknown): unknown => {
    if (typeof v === 'string') {
      // An exact `<site>/runtime/` prefix, so a look-alike host such as next.facemorph.me.example.com never matches.
      const site = RUNTIME_SITE_ORIGINS.find((o) => v.startsWith(`${o}/runtime/`));
      return site === undefined ? v : pageOrigin + v.slice(site.length);
    }
    if (Array.isArray(v)) return v.map(move);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, move(x)]));
    return v;
  };
  return move(value) as T;
}
