import { FuseVersion, FuseV1Options as F } from '@electron/fuses';

import { readFileSync } from 'node:fs';
import path from 'node:path';
const projectPackage = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const appVersion = projectPackage.version;
export const appLicense = projectPackage.license;
export function corePackageMetadata({ version, license, correspondingSource, dependencies } = projectPackage) {
  return { name: 'paperecho-core', version, license, private: true, type: 'module', correspondingSource, dependencies };
}
export const npmProductionTreeArgs = Object.freeze(['ls', '--omit=dev', '--all', '--parseable']);
export function productionDependencyRoots(npmListing) {
  const installed = npmListing.trim().split(/\r?\n/).slice(1);
  return installed.filter(file => !installed.some(parent => parent !== file && file.startsWith(parent + path.sep)));
}
export const releaseLicenseFiles = Object.freeze([
  'LICENSE', 'LICENSES/PaperEcho-historical-MIT.txt', 'LICENSES/buffers-0.1.1-MIT.txt',
  'SOURCE.md', 'THIRD_PARTY_NOTICES.md',
]);
export const fuseConfig = Object.freeze({ version: FuseVersion.V1, strictlyRequireAllFuses: true,
  [F.RunAsNode]: true, [F.EnableCookieEncryption]: true,
  [F.EnableNodeOptionsEnvironmentVariable]: false, [F.EnableNodeCliInspectArguments]: false,
  [F.EnableEmbeddedAsarIntegrityValidation]: true, [F.OnlyLoadAppFromAsar]: true,
  [F.LoadBrowserProcessSpecificV8Snapshot]: false, [F.GrantFileProtocolExtraPrivileges]: false, [F.WasmTrapHandlers]: true });
// Only maintained defaults/templates; new config files require explicit packaging review.
const configs = new Set(['openalex_search.json', 'paperecho.config.example.json', 'preference_learning.config.json',
  'prompt-preference-learning.md', 'prompt-title-translation.md', 'pubmed_pmc_search.json',
  'review-workflow-rules.json', 'rss_sources.json', 'source_selection.json', 'title_translation.config.json']);
export function sourceAllowed(file) {
  return releaseLicenseFiles.includes(file) || file === 'desktop/electron/icons/paperecho.png' || file === 'workflow/tools/lib/ai_capabilities.cjs' || /^workflow\/tools\/.*\.(mjs|py)$/.test(file)
    || /^workflow\/tools\/web\/static\/(index\.html|app\.js|styles\.css|paperecho-mark\.svg)$/.test(file)
    || /^skills\/paperecho-(local|zotero-desktop|zotero-web)\/scripts\/run\.mjs$/.test(file)
    || file.startsWith('config/') && configs.has(file.slice(7))
    || ['desktop/electron/preload.cjs', 'desktop/electron/runtime.mjs', 'desktop/electron/headless.mjs', 'desktop/electron/main.mjs', 'desktop/electron/shell.mjs', 'tests/helpers/electron_smoke.mjs', 'tests/helpers/first_run_smoke.mjs', 'tests/helpers/packaged_probe.mjs'].includes(file);
}

// These packages use their Node entry/lib in the local backend. Their dist trees
// are duplicate browser bundles, never loaded by the HTTP renderer.
export function dependencyFileAllowed(file) {
  const name = file.replaceAll('\\', '/');
  return !/(^|\/)node_modules\/(exceljs|jszip)\/dist(?:\/|$)/.test(name)
    && !/\.(?:js|mjs|cjs)\.map$/.test(name);
}
