# The retired API's hosts (fm-9dz)

`facemorph-api-retirement` is a Cloudflare Worker on the routes `api.facemorph.me/*`, `e4e.facemorph.me/*` and
`checkface.facemorph.me/*` (the hosted API, its photo encoder and the API's documentation site). Its text, date and
self-host steps are in `notice.mjs`.

It also shuts down `names.facemorph.me` (operator, 30 November 2026): every request there is redirected (302) to
https://facemorph.me/names/, where the names now live. That host's DNS record is proxied so the route applies.

- **Until switch-off** (Saturday 5 December 2026, 00:00 Melbourne time, `OFF_AT`): each request goes to its origin as
  before. Every response gains `Deprecation`, `Sunset` and `Link` (rel `sunset` and `deprecation`, to
  https://facemorph.me/retirement/), exposed to cross-origin scripts. HTML pages (the docs, the API root) also get a
  bar and a popup, once per tab, with the date and the self-host commands. An unreachable origin answers 502 with the
  date.
- **From switch-off** the Worker answers every request itself and never contacts an origin, so nothing depends on the
  API's machine (offline from that day) or on GitHub Pages: `410 Gone` with an HTML page, JSON
  (`{"error":"gone",...}`) for the JSON endpoints and `/status/`, plain text for MP4, and a notice image (SVG) for the
  image endpoints, so a site that embeds API images shows its visitors what happened. `robots.txt` stays 200.
- `MODE` (a Worker variable) overrides the clock: `off` switches off now, `notice` keeps the origin; unset follows
  `OFF_AT`. The switch needs no deploy.

The docs host's DNS record is proxied so the route applies (it was DNS-only to GitHub Pages). After switch-off the
three DNS records can point anywhere; the Worker answers before any origin.

```sh
npm ci && npm test                 # Node cases and the deployed entry in workerd
npm run deploy -- --dry-run        # build and check without uploading (cf)
npm run deploy                     # upload; routes take effect at once
```
