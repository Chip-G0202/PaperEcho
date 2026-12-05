import assert from 'node:assert/strict';
import test from 'node:test';
import { createUpdateChecker, readUpdateBuild } from '../tools/web/update_check.mjs';
import { allowedExternalLink } from '../../desktop/electron/shell.mjs';

const repo = 'https://github.com/Chip-G0202/PaperEcho';
const published_at = '2026-10-01T12:00:00Z';
const current = { version: '2.6.0', platform: 'darwin', arch: 'arm64' };
const urlFor = (tag, name) => `${repo}/releases/download/${tag}/${name}`;
const asset = (name, tag = 'v2.10.0') => ({ name, state: 'uploaded', browser_download_url: urlFor(tag, name) });
const release = (tag = 'v2.10.0', fields = {}) => ({
  tag_name: tag, draft: false, prerelease: false, published_at, html_url: `${repo}/releases/tag/${tag}`, assets: [], ...fields,
});
const fromRelease = (payload, build = current) => createUpdateChecker({ current: build, fetchImpl: async () => Response.json(payload) })();

test('compares versions numerically, supports legacy tags and compares prerelease builds to stable', async () => {
  for (const [local, tag, expected] of [
    ['2.9.0', 'v2.10.0', 'available'],
    ['2.10.0', 'v2.9.0', 'ahead'],
    ['2.6.0', 'v2.6', 'latest'],
    ['2.7.0-rc.1', 'v2.7.0', 'available'],
    ['2.7.0+local', '2.7.0', 'latest'],
    ['2.7.0', 'v2.7.0+build.1', 'latest'],
    [null, 'v2.10.0', 'unknown'],
  ]) {
    const report = await fromRelease(release(tag), { ...current, version: local });
    assert.equal(report.status, expected, `${local} compared to ${tag}`);
  }
});

test('migration review is surfaced only for a newer major version', async () => {
  assert.equal((await fromRelease(release('v3.0.0'))).latest.requiresMigrationReview, true);
  for (const tag of ['v2.7.0', 'v2.6', 'v1.9.0']) {
    assert.equal((await fromRelease(release(tag))).latest.requiresMigrationReview, false);
  }
});
test('only considers stable published releases and handles a missing latest release', async () => {
  for (const payload of [release('v2.10.0', { draft: true }), release('v2.10.0', { prerelease: true }), release('v2.10.0-rc.1'), release('v02.10')]) {
    assert.equal((await fromRelease(payload)).status, 'none');
  }
  const noRelease = createUpdateChecker({ current, fetchImpl: async () => new Response(null, { status: 404 }) });
  assert.equal((await noRelease()).status, 'none');
  assert.equal((await fromRelease(release('v2.10.0', { html_url: 'https://other.example/' }))).status, 'unavailable');
});

test('selects one matching official installer and falls back for unsupported, ambiguous or untrusted assets', async () => {
  const dmg = asset('PaperEcho-2.10.0-darwin-arm64-529d77da.dmg');
  const exe = asset('PaperEcho-2.10.0-win32-x64-529d77da-Setup.exe');
  const wrongVersion = asset('PaperEcho-2.9.0-darwin-arm64-529d77da.dmg');
  const testOnly = asset('PaperEcho-2.10.0-darwin-arm64-529d77da-TEST-ONLY.dmg');
  const fake = { ...dmg, browser_download_url: 'https://other.example/update.dmg' };
  const payload = release(undefined, { body: '<img src=x onerror=alert(1)>', assets: [dmg, exe, fake, wrongVersion, testOnly] });
  for (const [platform, arch, installer] of [['darwin', 'arm64', dmg], ['win32', 'x64', exe], ['darwin', 'x64'], ['linux', 'arm64']]) {
    const { latest } = await fromRelease(payload, { ...current, platform, arch });
    assert.equal(latest.downloadUrl, installer?.browser_download_url || null);
    assert.equal(latest.pageUrl, payload.html_url);
    assert.equal(latest.notes, payload.body);
    assert.equal(latest.publishedAt, '2026-10-01T12:00:00.000Z');
  }
  assert.equal((await fromRelease({ ...payload, assets: [dmg, asset('PaperEcho-2.10.0-darwin-arm64-aaaaaaaa.dmg')] })).latest.downloadUrl, null);
  assert.equal((await fromRelease({ ...payload, assets: [{ ...dmg, state: 'starter' }] })).latest.downloadUrl, null);
});

test('manual checks coalesce, cache successful responses and work without credentials', async () => {
  let requests = 0;
  let clock = Date.parse(published_at);
  const check = createUpdateChecker({ current, now: () => clock, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/Chip-G0202/PaperEcho/releases/latest');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).has('authorization'), false);
    requests++;
    return Response.json(release());
  } });
  assert.equal(requests, 0);
  const [first, second] = await Promise.all([check(), check()]);
  assert.deepEqual(first, second);
  clock += 60_000;
  assert.deepEqual(await check(), first);
  assert.equal(requests, 1);
  clock += 5 * 60_000;
  assert.notEqual((await check()).checkedAt, first.checkedAt);
  assert.equal(requests, 2);
});

test('reports network failure, timeout and quota separately and allows a failed network check to retry', async () => {
  let requests = 0;
  const retry = createUpdateChecker({ current, fetchImpl: async () => {
    if (++requests === 1) throw new TypeError('offline');
    return Response.json(release());
  } });
  assert.equal((await retry()).status, 'unavailable');
  assert.equal((await retry()).status, 'available');
  const timeout = createUpdateChecker({ current, timeoutMs: 5, fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json(release())), 1000);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  }) });
  assert.equal((await timeout()).status, 'timeout');
  const limited = createUpdateChecker({ current, fetchImpl: async () => new Response(null, { status: 403, headers: { 'X-RateLimit-Remaining': '0' } }) });
  assert.equal((await limited()).status, 'rate_limited');
});

test('identifies source build from code metadata without promoting it to a published version', async () => {
  const build = await readUpdateBuild();
  assert.equal(build.version, '3.0.0');
  assert.equal(build.development, true);
  assert.match(build.commit, /^[a-f0-9]{8,40}$/);
});

test('only permits trusted release and installer links from the Electron workbench', () => {
  const origin = 'http://127.0.0.1:45678';
  const page = origin + '/#system';
  const tag = `${repo}/releases/tag/v2.6`;
  const download = urlFor('v2.6', 'PaperEcho-2.6.0-win32-x64-529d77da-Setup.exe');
  for (const link of [tag, tag + '%2Bbuild.1', download, urlFor('v2.10.0', 'PaperEcho-2.10.0-darwin-arm64-529d77da.dmg')]) {
    assert.equal(allowedExternalLink(link, page, origin), true);
    assert.equal(allowedExternalLink(link, 'https://other.example/', origin), false);
  }
  for (const link of [tag + '?a=1', tag + '#fragment', tag + '/extra', tag + '-rc.1', download + '%0a', download + '\n', download.replace('github.com', 'github.com@other.example'), urlFor('v2.6', 'script.ps1')]) {
    assert.equal(allowedExternalLink(link, page, origin), false, link);
  }
});
