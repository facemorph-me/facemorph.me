// The retired API's three hosts (fm-9dz), and names.facemorph.me, shut down into facemorph.me/names/. Routes, not custom domains: before switch-off each request still reaches
// its origin through the zone's DNS record (proxied); from OFF_AT the Worker answers without contacting it.
import { defineConfig, triggers } from 'cf/config';
export default defineConfig({
  worker: {
    name: 'facemorph-api-retirement',
    entrypoint: './entry.mjs',
    compatibilityDate: '2026-09-16',
    workersDev: false,
    observability: { enabled: false },
    triggers: [
      triggers.fetch({ pattern: 'api.facemorph.me/*', zone: 'facemorph.me' }),
      triggers.fetch({ pattern: 'e4e.facemorph.me/*', zone: 'facemorph.me' }),
      triggers.fetch({ pattern: 'checkface.facemorph.me/*', zone: 'facemorph.me' }),
      triggers.fetch({ pattern: 'names.facemorph.me/*', zone: 'facemorph.me' }),
    ],
  },
});
