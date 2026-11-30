#!/usr/bin/env node
// Post-publication check for the three npm packages (fm-96v). In a clean temporary directory with an empty npm
// cache it installs stylegan-js, browser-model-manager and cloudflare-model-host, then checks, per package:
//   integrity   the installed (and, from the registry, the published) sha512 equals the packed tarball's
//   import      every export subpath imports under Node
//   types       a strict TypeScript consumer compiles against the emitted declarations
//   provenance  (registry only) the npm provenance attestation names this repository and the commit the tarball's own
//               PROVENANCE.json records (an unchanged package keeps the version published from an earlier commit),
//               and, with --commit, that commit
//   signatures  (registry only, advisory) `npm audit signatures` over the whole installed tree, recorded
// Usage:
//   node scripts/packages/verify-published.mjs --tarballs <dir with the .tgz> --source registry|tarballs \
//     [--commit <sha>] [--repo facemorph-me/facemorph.me] [--report <file.json>]
// The directory holds the tarball each version was published from: this build's, or the registry's own for a version
// an earlier commit published with the same code (packages.yml).
// `--source tarballs` installs the tarball files themselves: the pre-publish rehearsal of the same checks.
// Exit 0 when every check of every package passes, 1 otherwise; one JSON line per check, the report at the end.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PACKAGES = ['stylegan-js', 'browser-model-manager', 'cloudflare-model-host'];
// The consumer compiles with this repository's TypeScript and Node types, as the packed-declaration gate does
// (scripts/packages/consumer-gates/consumer): the engine and manager as a browser consumer (DOM, no ambient types),
// the host as a Node consumer.
const ROOT = resolve(new URL('../..', import.meta.url).pathname);
const pinned = (name) =>
  JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
const TS = pinned('typescript');
const TYPES_NODE = pinned('@types/node');
const CONSUMERS = {
  browser: ['stylegan-js', 'browser-model-manager'],
  node: ['cloudflare-model-host'],
};
const args = process.argv.slice(2);
const opt = (name, fallback = null) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const tarballDir = opt('--tarballs') && resolve(opt('--tarballs'));
const source = opt('--source');
const commit = opt('--commit');
const repo = opt('--repo', 'facemorph-me/facemorph.me');
const reportPath = opt('--report');
if (!tarballDir || !['registry', 'tarballs'].includes(source)) {
  process.stderr.write(
    'usage: verify-published.mjs --tarballs <dir> --source registry|tarballs [--commit <sha>] [--report <file>]\n',
  );
  process.exit(2);
}

const run = (cmd, argv, cwd) =>
  execFileSync(cmd, argv, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 << 20,
  });
const report = {
  source,
  commit,
  started: new Date().toISOString(),
  packages: {},
  ok: true,
};
function check(pkg, name, fn) {
  let entry;
  try {
    entry = { pkg, check: name, ok: true, ...fn() };
  } catch (error) {
    entry = {
      pkg,
      check: name,
      ok: false,
      error: String(error.stdout || '')
        .concat(String(error.stderr || error.message))
        .slice(0, 2000),
    };
  }
  if (!entry.ok) report.ok = false;
  (report.packages[pkg] ??= { checks: [] }).checks.push(entry);
  process.stdout.write(`${JSON.stringify(entry)}\n`);
  return entry;
}

const tgz = Object.fromEntries(
  PACKAGES.map((p) => {
    const file = readdirSync(tarballDir).find(
      (f) => f.startsWith(`${p}-`) && /^\d/.test(f.slice(p.length + 1)) && f.endsWith('.tgz'),
    );
    if (!file) throw new Error(`no ${p}-<version>.tgz in ${tarballDir}`);
    const path = join(tarballDir, file);
    const version = file.slice(p.length + 1, -'.tgz'.length);
    const integrity = `sha512-${createHash('sha512').update(readFileSync(path)).digest('base64')}`;
    const recorded = JSON.parse(
      run('tar', ['-xzOf', path, 'package/PROVENANCE.json']),
    ).sourceCommit;
    return [
      p,
      { path, version, integrity, bytes: readFileSync(path).length, sourceCommit: recorded },
    ];
  }),
);

const dir = mkdtempSync(join(tmpdir(), 'npm-published-'));
const cache = join(dir, '.npm-cache');
report.dir = dir;
writeFileSync(
  join(dir, 'package.json'),
  JSON.stringify({ name: 'consumer', private: true, type: 'module' }),
);
const specs = PACKAGES.map((p) => (source === 'registry' ? `${p}@${tgz[p].version}` : tgz[p].path));

for (const p of PACKAGES) {
  report.packages[p] = {
    version: tgz[p].version,
    packedIntegrity: tgz[p].integrity,
    bytes: tgz[p].bytes,
    checks: [],
  };
  if (source === 'registry') {
    check(p, 'registry', () => {
      const view = JSON.parse(
        run(
          'npm',
          [
            'view',
            `${p}@${tgz[p].version}`,
            'dist.integrity',
            'dist-tags',
            'versions',
            '--json',
            '--cache',
            cache,
          ],
          dir,
        ),
      );
      const published = view['dist.integrity'];
      if (published !== tgz[p].integrity)
        throw new Error(`published ${published} != packed ${tgz[p].integrity}`);
      return {
        publishedIntegrity: published,
        distTags: view['dist-tags'],
        versions: view.versions,
      };
    });
  }
}

const installed = check('all', 'install', () => {
  run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--cache',
      cache,
      '--registry',
      'https://registry.npmjs.org/',
      ...specs,
      `typescript@${TS}`,
      `@types/node@${TYPES_NODE}`,
    ],
    dir,
  );
  return { registry: 'https://registry.npmjs.org/', specs };
});
// Nothing installed means nothing below can be checked: report and stop (a fresh publish can take minutes to reach
// the registry's CDN; the workflow retries the whole check).
if (!installed.ok) finish();

const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
for (const p of PACKAGES) {
  check(p, 'integrity', () => {
    const entry = lock.packages[`node_modules/${p}`];
    if (!entry) throw new Error('not in package-lock.json');
    if (entry.version !== tgz[p].version)
      throw new Error(`installed ${entry.version} != ${tgz[p].version}`);
    if (entry.integrity !== tgz[p].integrity)
      throw new Error(`installed ${entry.integrity} != packed ${tgz[p].integrity}`);
    return { installedIntegrity: entry.integrity, resolved: entry.resolved };
  });
  const manifest = JSON.parse(readFileSync(join(dir, 'node_modules', p, 'package.json'), 'utf8'));
  const subpaths = Object.keys(manifest.exports ?? { '.': null });
  check(p, 'import', () => {
    const imported = {};
    for (const sub of subpaths) {
      const spec = sub === '.' ? p : `${p}/${sub.slice(2)}`;
      const keys = run(
        'node',
        [
          '--input-type=module',
          '-e',
          `const m = await import(${JSON.stringify(spec)}); console.log(Object.keys(m).length)`,
        ],
        dir,
      ).trim();
      imported[spec] = Number(keys);
    }
    return { exports: imported };
  });
}

for (const [kind, members] of Object.entries(CONSUMERS)) {
  check(members.join('+'), `types-${kind}`, () => {
    const lines = [];
    for (const p of members) {
      const manifest = JSON.parse(
        readFileSync(join(dir, 'node_modules', p, 'package.json'), 'utf8'),
      );
      Object.keys(manifest.exports ?? { '.': null }).forEach((sub, i) => {
        const spec = sub === '.' ? p : `${p}/${sub.slice(2)}`;
        const id = `${p.replace(/-/g, '_')}_${i}`;
        lines.push(
          `import * as ${id} from ${JSON.stringify(spec)};`,
          `export const ${id}_keys: string[] = Object.keys(${id});`,
        );
      });
    }
    writeFileSync(join(dir, `consumer-${kind}.ts`), `${lines.join('\n')}\n`);
    writeFileSync(
      join(dir, `tsconfig.${kind}.json`),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          noEmit: true,
          target: 'ES2024',
          lib: ['ES2024', 'DOM'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: false,
          types: kind === 'node' ? ['node'] : [],
        },
        files: [`consumer-${kind}.ts`],
      }),
    );
    run(join(dir, 'node_modules/.bin/tsc'), ['-p', `tsconfig.${kind}.json`], dir);
    return { typescript: TS, imports: lines.length / 2 };
  });
}

if (source === 'registry') {
  for (const p of PACKAGES) {
    check(p, 'provenance', () => {
      const url = `https://registry.npmjs.org/-/npm/v1/attestations/${p}@${tgz[p].version}`;
      const body = JSON.parse(run('curl', ['-fsS', url], dir));
      const slsa = body.attestations.find((a) =>
        a.predicateType.startsWith('https://slsa.dev/provenance/'),
      );
      if (!slsa) throw new Error(`no SLSA provenance attestation at ${url}`);
      const statement = JSON.parse(
        Buffer.from(slsa.bundle.dsseEnvelope.payload, 'base64').toString('utf8'),
      );
      const dep = statement.predicate.buildDefinition.resolvedDependencies[0];
      const gitCommit = dep.digest.gitCommit;
      const want = tgz[p].sourceCommit;
      if (gitCommit !== want)
        throw new Error(`attested commit ${gitCommit} != the tarball's recorded commit ${want}`);
      if (commit && gitCommit !== commit)
        throw new Error(`attested commit ${gitCommit} != ${commit}`);
      if (!dep.uri.includes(`github.com/${repo}`))
        throw new Error(`attested source ${dep.uri} is not ${repo}`);
      const subject = statement.subject[0];
      return {
        source: dep.uri,
        gitCommit,
        subject: subject.name,
        workflow: statement.predicate.buildDefinition.externalParameters?.workflow,
      };
    });
  }
  // Advisory: `npm audit signatures` covers every installed dependency, and the registry has answered a third-party
  // dependency's attestation request with a non-JSON body (workerd, 29 November 2026). The three packages' own
  // provenance is checked above; this records the whole-tree result without gating on other publishers.
  check('all', 'signatures-advisory', () => {
    try {
      return {
        passed: true,
        output: run('npm', ['audit', 'signatures', '--cache', cache], dir)
          .trim()
          .split('\n')
          .slice(-3),
      };
    } catch (error) {
      return {
        passed: false,
        output: String(error.stderr || error.message)
          .split('\n')
          .slice(0, 4),
      };
    }
  });
}

finish();

function finish() {
  report.finished = new Date().toISOString();
  if (reportPath) writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ok: report.ok, source, dir })}\n`);
  process.exit(report.ok ? 0 : 1);
}
