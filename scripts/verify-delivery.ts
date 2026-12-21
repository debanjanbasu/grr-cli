#!/usr/bin/env node
// Verify the DELIVERED results, not just the repository: the crate on
// crates.io, the docs.rs build, the release asset set, the Homebrew formula,
// the live site's content, the changelog section for the released version —
// and the freshness of the generated data the site renders. Every check here
// corresponds to a real, silent failure this repo has already lived through:
// docs.rs failed 5/5 builds for weeks and nothing
// noticed; the winget submission looped forever; a release could exist with
// no crate, or a tag with no release, and only a human reading dashboards
// would know.
//
// Why a script and not inline YAML: the checks need JSON parsing and a
// grace-window policy (right after a release, the formula/site/crates docs
// legitimately lag for a while), and this file is testable and readable.
//
// Usage: node scripts/verify-delivery.ts [--json]
//
// Policy: a mismatch is a warning (not a failure) while the newest release is
// younger than GRACE_HOURS — deploy pipelines are asynchronous, and a check
// that flaps after every release gets ignored. Past the window, a mismatch is
// a failure: something is stuck.
//
// Exit: 1 when any check failed, 0 otherwise (warnings never fail).

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = 'debanjanbasu/grr-cli';
const SITE = 'https://grr-cli.pages.dev';
const TAP_FORMULA = 'https://raw.githubusercontent.com/debanjanbasu/homebrew-tap/main/Formula/grr.rb';
const USER_AGENT = 'grr-verify-delivery (https://github.com/debanjanbasu/grr-cli)';
const GRACE_HOURS = 12;
const STATS_MAX_AGE_DAYS = 7;

const EXPECTED_ASSETS = [
  'SHA256SUMS',
  'grr-demo.gif',
];
const ARCHIVE_SUFFIXES = ['linux-x86_64.tar.zst', 'linux-aarch64.tar.zst', 'macos-aarch64.tar.zst', 'windows-x86_64.zip', 'windows-aarch64.zip'];
const UNIX_ARCHIVES = [
  { target: 'linux-x86_64', suffix: 'linux-x86_64.tar.zst', platform: 'linux', arch: 'x64' },
  { target: 'linux-aarch64', suffix: 'linux-aarch64.tar.zst', platform: 'linux', arch: 'arm64' },
  { target: 'macos-aarch64', suffix: 'macos-aarch64.tar.zst', platform: 'darwin', arch: 'arm64' },
] as const;

interface Check {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

const checks: Check[] = [];

function record(name: string, status: Check['status'], detail: string): void {
  checks.push({ name, status, detail });
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      // crates.io 403s requests without a User-Agent (verified: 403 bare, 200
      // with one); the other endpoints tolerate it, so one header serves all.
      headers: { 'cache-control': 'no-cache', 'user-agent': USER_AGENT },
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

async function fetchBytes(url: string): Promise<Uint8Array | null> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'cache-control': 'no-cache', 'user-agent': USER_AGENT },
    });
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

function ghJson(args: string[]): unknown {
  const result = spawnSync('gh', args, { encoding: 'utf8' });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/** A member of a parsed JSON object, or undefined — narrows instead of casting. */
function member(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && key in value ? (value as Record<string, unknown>)[key] : undefined;
}

/** True while a fresh release may still be propagating through the pipes. */
function withinGrace(publishedAt: string | null): boolean {
  if (publishedAt === null) return false;
  const age = Date.now() - Date.parse(publishedAt);
  return age >= 0 && age < GRACE_HOURS * 3600 * 1000;
}

const version = /^version = "(.+)"$/m.exec(readFileSync('Cargo.toml', 'utf8'))?.[1];
if (version === undefined) {
  console.error('verify-delivery: no version in Cargo.toml');
  process.exit(1);
}
const tag = `v${version}`;

// The release, fetched first: its age drives the grace policy for the
// channels that necessarily lag behind it.
const release = ghJson(['api', `repos/${REPO}/releases/tags/${tag}`]);
const assetUrls = new Map<string, string>();
const assets: string[] = (() => {
  const list = member(release, 'assets');
  if (!Array.isArray(list)) return [];
  const names: string[] = [];
  for (const a of list) {
    const name = member(a, 'name');
    const url = member(a, 'browser_download_url');
    if (typeof name === 'string') {
      names.push(name);
      if (typeof url === 'string') assetUrls.set(name, url);
    }
  }
  return names;
})();
const publishedAt = member(release, 'published_at');
// A tag can exist while its release is still being built (the release job
// takes minutes) — and a grace window keyed on a release that does not
// exist yet would read every fresh release as a failure. The tag's own
// commit date is the anchor in that window.
let anchor = typeof publishedAt === 'string' ? publishedAt : null;
if (anchor === null) {
  // No --jq here: gh prints a --jq result as raw text, not JSON, and the
  // parse below would throw on a bare timestamp.
  const tagInfo = ghJson(['api', `repos/${REPO}/commits/${tag}`]);
  const committer = member(member(tagInfo, 'commit'), 'committer');
  const tagDate = member(committer, 'date');
  if (typeof tagDate === 'string') anchor = tagDate;
}
const grace = withinGrace(anchor);

if (release === null) {
  record(`release ${tag}`, grace ? 'warn' : 'fail', grace ? `not created yet (the release job runs for minutes after the tag)` : `no GitHub release for ${tag} (Cargo.toml is ahead of the release pipeline)`);
} else {
  const missing = [...ARCHIVE_SUFFIXES.map((s) => `grr-${tag}-${s}`), ...EXPECTED_ASSETS].filter((name) => !assets.includes(name));
  // The demo GIF attaches minutes after the release job finishes (the demo
  // workflow renders it), so a missing asset inside the grace window is
  // "still landing", not a failure — the verifier caught exactly that race
  // on v0.9.1 before this policy applied here.
  record(`release ${tag} assets`, missing.length === 0 ? 'ok' : grace ? 'warn' : 'fail', missing.length === 0 ? `${assets.length} assets present` : `missing: ${missing.join(', ')}${grace ? ' (within the release grace window)' : ''}`);

  for (const entry of UNIX_ARCHIVES) {
    const assetName = `grr-${tag}-${entry.suffix}`;
    const url = assetUrls.get(assetName);
    if (url === undefined) continue;

    const dir = mkdtempSync(join(tmpdir(), 'grr-verify-'));
    try {
      const bytes = await fetchBytes(url);
      if (bytes === null) {
        record(`archive ${entry.target}`, 'fail', `failed to download ${assetName}`);
        continue;
      }
      const archivePath = join(dir, assetName);
      const tarPath = join(dir, 'archive.tar');
      const extractDir = join(dir, 'out');
      writeFileSync(archivePath, bytes);
      mkdirSync(extractDir);

      const zstdRes = spawnSync('zstd', ['-d', '-f', archivePath, '-o', tarPath], { encoding: 'utf8' });
      if (zstdRes.status !== 0) {
        record(`archive ${entry.target}`, 'fail', `zstd decompress failed: ${(zstdRes.stderr || zstdRes.error?.message || 'unknown error').trim()}`);
        continue;
      }
      const tarRes = spawnSync('tar', ['-xpf', tarPath, '-C', extractDir, 'grr'], { encoding: 'utf8' });
      if (tarRes.status !== 0) {
        record(`archive ${entry.target}`, 'fail', `tar extract failed: ${(tarRes.stderr || tarRes.error?.message || 'unknown error').trim()}`);
        continue;
      }

      const binPath = join(extractDir, 'grr');
      if (!existsSync(binPath)) {
        record(`archive ${entry.target}`, 'fail', `${assetName} did not extract grr`);
        continue;
      }
      const stat = lstatSync(binPath);
      const mode = stat.mode & 0o777;
      const modeStr = `0${mode.toString(8).padStart(3, '0')}`;
      if (!stat.isFile() || mode !== 0o755) {
        record(`archive ${entry.target}`, 'fail', `grr mode is ${modeStr}, expected 0755`);
        continue;
      }

      if (process.platform === entry.platform && process.arch === entry.arch) {
        const runRes = spawnSync(binPath, ['--version'], { encoding: 'utf8', timeout: 10_000 });
        const reported = /^grr\s+(\S+)/m.exec(runRes.stdout ?? '')?.[1];
        if (runRes.status !== 0 || reported !== version) {
          record(`archive ${entry.target}`, 'fail', `mode 0755, but grr --version failed (exit ${runRes.status ?? 'error'}, got ${reported ?? 'none'}): ${(runRes.stderr || runRes.stdout || runRes.error?.message || '').trim()}`);
        } else {
          record(`archive ${entry.target}`, 'ok', `mode 0755, grr --version ok`);
        }
      } else {
        record(`archive ${entry.target}`, 'ok', `mode 0755 (foreign arch; execution skipped)`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// The changelog: every released version must have its own section in the
// committed CHANGELOG.md. The generator emits one heading per TAG, so the
// section cannot exist in the tagged commit — it lands when the regeneration
// PR merges, minutes after the release on the automated path. That makes this
// the only place the invariant can be enforced: the release-time changelog
// job can only report, and a version whose write-up never landed fails here
// once the release leaves the grace window (the v0.7.0-era hole).
const changelog = readFileSync('CHANGELOG.md', 'utf8');
if (new RegExp(`^## \\[?v?${version.replace(/\./g, '\\.')}\\]?`, 'm').test(changelog)) {
  record('changelog', 'ok', `CHANGELOG.md documents ${version}`);
} else {
  record('changelog', grace ? 'warn' : 'fail', `CHANGELOG.md has no section for ${version}${grace ? ' (the regeneration PR is still merging)' : ' — the regeneration never landed'}`);
}

// crates.io: the published max stable version must be the manifest's.
const cratesBody = await fetchText('https://crates.io/api/v1/crates/grr-cli');
let published: string | null = null;
if (cratesBody !== null) {
  try {
    const crate = member(JSON.parse(cratesBody), 'crate');
    const versionField = member(crate, 'max_stable_version');
    published = typeof versionField === 'string' ? versionField : null;
  } catch {
    published = null;
  }
}
if (published === null) {
  record('crates.io', 'fail', 'crates.io API unreachable or the response shape changed');
} else if (published === version) {
  record('crates.io', 'ok', `${published} published`);
} else {
  record('crates.io', grace ? 'warn' : 'fail', `crates.io has ${published}, Cargo.toml is ${version}${grace ? ' (within the release grace window)' : ''}`);
}

// docs.rs: the newest build of THIS version must not have failed. A missing
// or in-progress build is a warning inside the grace window, a failure after.
const buildsPage = await fetchText(`https://docs.rs/crate/grr-cli/${version}/builds`);
const buildId = buildsPage === null ? null : /builds\/(\d+)/.exec(buildsPage)?.[1] ?? null;
if (buildId === null) {
  record('docs.rs', grace ? 'warn' : 'fail', `no build found for ${version}${grace ? ' yet (within the release grace window)' : ''}`);
} else {
  const buildPage = await fetchText(`https://docs.rs/crate/grr-cli/${version}/builds/${buildId}`);
  if (buildPage === null) {
    record('docs.rs', grace ? 'warn' : 'fail', `build ${buildId} page unreadable`);
  } else if (/Build failed/.test(buildPage)) {
    record('docs.rs', 'fail', `build ${buildId} of ${version} FAILED — the docs.rs path is broken again`);
  } else if (/build log|Docs\.rs/.test(buildPage)) {
    record('docs.rs', 'ok', `build ${buildId} green`);
  } else {
    record('docs.rs', 'warn', `build ${buildId} has no verdict yet`);
  }
}

// Homebrew: the tap's formula must point at this version.
const formula = await fetchText(TAP_FORMULA);
const formulaVersion = formula === null ? null : /version "(.+)"/.exec(formula)?.[1] ?? null;
if (formulaVersion === null) {
  record('homebrew tap', 'warn', 'formula unreadable');
} else if (formulaVersion === version) {
  record('homebrew tap', 'ok', `formula ${formulaVersion}`);
} else {
  record('homebrew tap', grace ? 'warn' : 'fail', `formula is ${formulaVersion}, latest is ${version}${grace ? ' (within the release grace window)' : ' — tap updated within ~6h, still stuck is a failure'}`);
}

// The live site: the homepage must carry the current version (it is rendered
// from stats.json, which refresh.yml regenerates), the blog must exist (a
// deploy that dropped a page is silent otherwise), and the build-sha marker
// (BaseLayout, from Cloudflare's CF_PAGES_COMMIT_SHA) tells us whether the
// deploy tracks main. Sha drift is always a warning: deploys lag pushes.
const home = await fetchText(`${SITE}/`);
if (home === null) {
  record('live site', 'fail', `${SITE}/ unreachable`);
} else {
  if (home.includes(`v${version}`) || home.includes(version)) {
    record('live site version', 'ok', `homepage carries ${version}`);
  } else {
    const shown = /v\d+\.\d+\.\d+/.exec(home)?.[0] ?? 'none';
    record('live site version', grace ? 'warn' : 'fail', `homepage shows ${shown}, latest is ${version}${grace ? ' (within the release grace window)' : ''}`);
  }
  const liveSha = /<meta name="build-sha" content="([0-9a-f]{7,40})"/.exec(home)?.[1] ?? null;
  const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (liveSha === null) {
    record('live site build', 'warn', 'no build-sha marker (deploy predates the marker, or is not from git)');
  } else if (liveSha.startsWith(headSha.slice(0, 7)) || headSha.startsWith(liveSha.slice(0, 7))) {
    record('live site build', 'ok', `deployed ${liveSha.slice(0, 7)} == HEAD`);
  } else {
    record('live site build', 'warn', `deployed ${liveSha.slice(0, 7)} != HEAD ${headSha.slice(0, 7)} (deploys lag pushes; check Cloudflare if this persists)`);
  }
  const blog = await fetchText(`${SITE}/blog/`);
  record('live site blog', blog === null ? 'fail' : 'ok', blog === null ? '/blog/ is not reachable' : 'present');
}

// Generated data the site renders: an unbounded-stale stats.json was a real
// gap (the fetch could fail silently and the workflow stayed green).
const stats = JSON.parse(readFileSync('site/src/data/stats.json', 'utf8')) as unknown;
const updatedAt = member(stats, 'updatedAt');
if (typeof updatedAt !== 'string') {
  record('stats.json age', 'fail', 'no updatedAt');
} else {
  const ageDays = (Date.now() - Date.parse(updatedAt)) / 86_400_000;
  record('stats.json age', ageDays <= STATS_MAX_AGE_DAYS ? 'ok' : 'fail', `updated ${ageDays.toFixed(1)} days ago (limit ${STATS_MAX_AGE_DAYS})`);
}

// benchmarks.json — the /compare/ page's numbers. Freshness here is a VERSION
// question, not a calendar one, so there is deliberately no day-count
// threshold: a month with no grr and no competitor release leaves the
// snapshot perfectly accurate, and failing it for age would be the kind of
// check everyone learns to ignore. `scripts/benchmark.ts --gate` already
// answers the real question — "has any measured version (grr, gog, gws)
// moved since the snapshot was written?" — with three HTTPS fetches and no
// build, so this asserts its verdict instead of re-implementing the
// comparison; one comparator, one source of truth, and the same gate
// benchmark.yml runs before deciding whether to spend a release build.
//
// Two nuances the gate itself cannot express:
//   - it FAILS OPEN by design (a flaky GitHub API must never hide a
//     competitor release) so skip=false with a fetch-problem reason is a
//     warning here, not a failure — a delivery gate must not red on upstream
//     flakiness;
//   - drift right after a version bump is expected until the release (and
//     then the benchmark run) catches up, hence the release grace window.
// `--check` (the third mode) re-measures the whole suite and stays unwired
// on purpose: benchmark.yml already refuses to open a PR when a fresh
// measurement matches the committed one within the noise band.
const benchmarks = readFileSync('site/src/data/benchmarks.json', 'utf8');
const gate = spawnSync('node', ['scripts/benchmark.ts', '--gate'], { encoding: 'utf8' });
const gateOut = gate.stdout ?? '';
const gateReason = /^reason=(.*)$/m.exec(gateOut)?.[1]?.trim() ?? 'no reason reported';
if (!/^skip=(true|false)$/m.test(gateOut)) {
  record('benchmarks.json', 'fail', `the version gate produced no verdict (${gate.error?.message ?? (gateOut.trim() || 'empty output')})`);
} else if (/^skip=true$/m.test(gateOut)) {
  record('benchmarks.json', 'ok', 'snapshot matches every tracked version');
} else if (/no readable committed snapshot/.test(gateReason)) {
  record('benchmarks.json', 'fail', `snapshot unreadable: ${gateReason.slice(0, 160)}`);
} else if (/could not be fetched|still unfetchable|gate error/.test(gateReason)) {
  record('benchmarks.json', 'warn', `version gate could not be answered (fails open upstream): ${gateReason.slice(0, 160)}`);
} else {
  record('benchmarks.json', grace || anchor === null ? 'warn' : 'fail', `snapshot is behind: ${gateReason.slice(0, 200)}${grace || anchor === null ? ' (the benchmark refresh is still in flight, or the version has no tag yet)' : ''}`);
}

// The protocol block is what makes those numbers comparable at all — run
// count, discarded warmups, the timer, the stability band, the memory
// workload. A snapshot that lost it still parses and still renders; the page
// just quietly stops being evidence. Exactly the fields the generator writes,
// no more.
const PROTOCOL_FIELDS = ['runs', 'warmupRunsDiscarded', 'timer', 'stability', 'memoryTimer', 'memoryWorkload'] as const;
const protocolFieldOk = (key: string, value: unknown): boolean => {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  return key === 'runs' ? value > 0 : value >= 0;
};
let protocolProblem: string | null = null;
try {
  const snapshot = JSON.parse(benchmarks) as unknown;
  const generatedAt = member(snapshot, 'generatedAt');
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    protocolProblem = 'generatedAt is missing or unparseable';
  } else {
    const protocol = member(snapshot, 'protocol');
    const missing = PROTOCOL_FIELDS.filter((key) => !protocolFieldOk(key, member(protocol, key)));
    if (missing.length > 0) protocolProblem = `protocol block lost ${missing.join(', ')}`;
  }
} catch (error) {
  protocolProblem = `unreadable JSON (${error instanceof Error ? error.message : String(error)})`;
}
record('benchmarks.json protocol', protocolProblem === null ? 'ok' : 'fail', protocolProblem ?? 'generatedAt parses and the protocol block is intact');

const failed = checks.filter((c) => c.status === 'fail');
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ version, checks }, null, 2));
} else {
  for (const c of checks) {
    const mark = c.status === 'ok' ? '✓' : c.status === 'warn' ? '·' : '✗';
    console.log(`${mark} ${c.name}: ${c.detail}`);
  }
  console.log(`\n${checks.length - failed.length}/${checks.length} ok${failed.length > 0 ? `, ${failed.length} FAILED` : ''}`);
}
// Annotations go to stderr so stdout stays parseable in EITHER mode: the
// `::error::` lines used to follow the JSON object on stdout, which broke
// every machine consumer of `--json` (and GitHub parses workflow commands
// from stderr just as well as from stdout).
for (const c of failed) {
  console.error(`::error::${c.name}: ${c.detail}`);
}
process.exit(failed.length > 0 ? 1 : 0);
