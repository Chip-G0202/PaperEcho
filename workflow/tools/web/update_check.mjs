import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const releaseBase = 'https://github.com/Chip-G0202/PaperEcho/releases';
const releaseApi = 'https://api.github.com/repos/Chip-G0202/PaperEcho/releases/latest';
const codeRoot = new URL('../../../', import.meta.url);
const checkCacheMs = 5 * 60_000;
const maxResponseBytes = 512 * 1024;

// Earlier PaperEcho releases use tags such as v2.6 for package version 2.6.0.
function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 100 && /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match || match[0] !== value || match[4]?.split('.').some(part => /^0\d+$/.test(part))) return null;
  return { parts: [match[1], match[2], match[3] || '0'].map(BigInt), prerelease: Boolean(match[4]) };
}

function compareToStable(current, latest) {
  for (const [index, part] of current.parts.entries()) {
    if (part !== latest.parts[index]) return part < latest.parts[index] ? -1 : 1;
  }
  return current.prerelease ? -1 : 0;
}

export async function readUpdateBuild({ root = codeRoot, platform = process.platform, arch = process.arch } = {}) {
  const json = async relative => {
    try { return JSON.parse(await fs.readFile(new URL(relative, root), 'utf8')); } catch { return null; }
  };
  const metadata = await json('package.json');
  const packaged = metadata?.name === 'paperecho-core';
  const known = packaged || metadata?.name === 'paperecho';
  const version = known && parseVersion(metadata.version) ? metadata.version : null;
  const current = { version, commit: null, development: !packaged || Boolean(parseVersion(version)?.prerelease), platform, arch };
  if (known && metadata.license === 'AGPL-3.0-or-later') current.license = metadata.license;
  if (!known) return current;
  if (packaged) {
    const build = await json('build-identity.json') || (platform === 'win32' ? await json('../../release-manifest.json') : null);
    if (build && (build.version || build.appVersion) === version && /^[a-f0-9]{40}$/.test(build.gitCommit)) {
      current.commit = build.gitCommit.slice(0, 8);
      current.development ||= build.dirty === true || build.development === true;
      if (current.license && !current.development) {
        current.sourceUrl = `https://github.com/Chip-G0202/PaperEcho/tree/${build.gitCommit}`;
      }
    }
  } else {
    try {
      await fs.lstat(new URL('.git', root));
      const { stdout } = await promisify(execFile)('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: fileURLToPath(root), timeout: 1000, windowsHide: true });
      if (/^[a-f0-9]{8,40}$/.test(stdout.trim())) current.commit = stdout.trim();
    } catch { /* A source archive may have no Git metadata. */ }
  }
  if (current.license && typeof metadata.correspondingSource === 'string') {
    try {
      const url = new URL(metadata.correspondingSource);
      if (url.protocol === 'https:' && !url.username && !url.password) current.sourceUrl = url.href;
    } catch { /* A malformed source URL cannot replace the verified default. */ }
  }
  return current;
}

async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxResponseBytes) throw new Error('UPDATE_RESPONSE_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function officialReleaseUrl(url, kind, tag, suffix = '') {
  return [tag, encodeURIComponent(tag)].some(segment => url === `${releaseBase}/${kind}/${segment}${suffix}`);
}

function findInstaller(release, version, current) {
  const { platform, arch } = current;
  const format = platform === 'darwin' && ['arm64', 'x64'].includes(arch) ? 'dmg'
    : platform === 'win32' && ['arm64', 'x64'].includes(arch) ? 'exe' : null;
  if (!format || !Array.isArray(release.assets)) return null;
  const tag = release.tag_name;
  const expectedVersion = version.parts.join('.');
  const target = format === 'dmg' ? '.dmg' : '-Setup.exe';
  const matches = release.assets.filter(asset => {
    const match = /^PaperEcho-(\d+\.\d+\.\d+)-(darwin|win32)-(arm64|x64)-[0-9a-f]{8,40}(\.dmg|-Setup\.exe)$/.exec(asset?.name);
    return match && match[0] === asset.name && match[1] === expectedVersion
      && match[2] === platform && match[3] === arch && match[4] === target && asset.state === 'uploaded'
      && officialReleaseUrl(asset.browser_download_url, 'download', tag, '/' + asset.name);
  });
  return matches.length === 1 ? matches[0].browser_download_url : null;
}

export function createUpdateChecker({ current, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 7000 }) {
  let cached;
  let pending;
  const result = (status, fields = {}) => ({ status, checkedAt: new Date(now()).toISOString(), ...fields });

  async function check() {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetchImpl(releaseApi, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PaperEcho-UpdateCheck' },
        redirect: 'error', credentials: 'omit', signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404) return result('none');
        if (response.status === 429 || (response.status === 403 && (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0'))) return result('rate_limited');
        return result('unavailable');
      }
      const release = await readJson(response);
      if (release?.draft === true || release?.prerelease === true) return result('none');
      const version = parseVersion(release?.tag_name);
      if (!version || version.prerelease) return result('none');
      const pageUrl = release.html_url;
      if (release.draft !== false || release.prerelease !== false || !officialReleaseUrl(pageUrl, 'tag', release.tag_name)
        || typeof release.published_at !== 'string' || !Number.isFinite(Date.parse(release.published_at))) return result('unavailable');
      const local = parseVersion(current.version);
      const order = local ? compareToStable(local, version) : null;
      const status = order === null ? 'unknown' : order < 0 ? 'available' : order === 0 ? 'latest' : 'ahead';
      return result(status, {
        latest: {
          tag: release.tag_name,
          requiresMigrationReview: status === 'available' && local.parts[0] < version.parts[0],
          version: version.parts.join('.'),
          publishedAt: new Date(release.published_at).toISOString(),
          notes: typeof release.body === 'string' ? release.body.trim().slice(0, 1200) : '',
          pageUrl,
          downloadUrl: findInstaller(release, version, current),
        },
      });
    } catch {
      return result(signal.aborted ? 'timeout' : 'unavailable');
    }
  }

  return async () => {
    if (cached && now() < cached.expires) return cached.value;
    pending ||= check().then(value => {
      const cacheMs = value.latest || value.status === 'none' ? checkCacheMs : value.status === 'rate_limited' ? 60_000 : 0;
      if (cacheMs) cached = { value, expires: now() + cacheMs };
      return value;
    }).finally(() => { pending = null; });
    return pending;
  };
}
