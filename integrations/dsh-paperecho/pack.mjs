import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseLicenseFiles } from '../../desktop/electron/package-policy.mjs';

const source = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(source, '../..');
const git = (...args) => execFileSync('git', args, { cwd:repository, encoding:'utf8' }).trim();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

const [destination,...flags] = process.argv.slice(2);
const coreFlag = flags.find(flag => /^--core-payload=.+$/.test(flag));
const candidateFlag = flags.find(flag => /^--candidate=[0-9a-f]{40}$/.test(flag));
if (!destination || destination.startsWith('-') || flags.some(flag=>!['--release','--application',candidateFlag,coreFlag].includes(flag))
    || coreFlag && !flags.includes('--application')
    || new Set(flags).size!==flags.length || candidateFlag && (flags.includes('--release') || !flags.includes('--application'))) {
  throw new Error('Usage: node integrations/dsh-paperecho/pack.mjs <output-directory> [--application] [--release | --candidate=<full-commit>] [--core-payload=<verified-core.payload.gz>]');
}
const output = path.resolve(destination);
const { version: coreVersion, license } = JSON.parse(await fs.readFile(path.join(repository,'package.json')));
if (typeof coreVersion !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(coreVersion)) {
  throw new Error('PAPERECHO_VERSION_INVALID');
}
const commit = git('rev-parse','HEAD');
const release = flags.includes('--release');
const candidateCommit = candidateFlag?.slice('--candidate='.length);
const candidate = candidateCommit ? { candidate:true } : {};
const dirty = Boolean(git('status','--porcelain'));
const application = flags.includes('--application');
if (candidateCommit && (dirty || candidateCommit !== commit)) {
  throw new Error('CANDIDATE_REQUIRES_CLEAN_MATCHING_COMMIT');
}
const distribution = release || Boolean(candidateCommit);
const manifest = JSON.parse(await fs.readFile(path.join(source,'package.json')));
const adapterVersion = manifest.version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(adapterVersion)) throw new Error('PLUGIN_VERSION_INVALID');
if (release && (dirty || !git('tag','--points-at','HEAD').split('\n').includes('dsh-v'+adapterVersion))) {
  throw new Error('RELEASE_REQUIRES_CLEAN_MATCHING_DSH_TAG');
}
if (manifest.license !== license || !license) throw new Error('PLUGIN_LICENSE_MISMATCH');
const files = new Set();
for await (const file of fs.glob(manifest.files, {cwd:source})) files.add(file);
const payload = new Map();
for (const file of [...files].sort()) {
  if (path.isAbsolute(file) || file.split(path.sep).includes('..')) throw new Error('PLUGIN_PATH_INVALID');
  const original = path.join(source,file);
  if (!(await fs.lstat(original)).isFile() || await fs.realpath(original) !== original) throw new Error('PLUGIN_PATH_INVALID');
  payload.set(file,await fs.readFile(original));
}
const npmEntry = process.env.npm_execpath;
const npm = args => execFileSync(npmEntry ? process.execPath : 'npm', npmEntry ? [npmEntry,...args] : args, {encoding:'utf8',cwd:repository});
for (const file of releaseLicenseFiles) {
  payload.set(file,await fs.readFile(path.join(repository,file)));
  manifest.files.push(file);
}
let coreSourceCommit;
if (application) {
  coreSourceCommit = commit;
  const { collectCore } = await import('./collect-core.mjs');
  const generated = await collectCore(repository,git,npm,{gitCommit:commit,dirty,development:!distribution,...candidate});
  let core = generated;
  if (coreFlag) {
    const previous = await fs.readFile(coreFlag.slice('--core-payload='.length));
    const entries = bytes => new Map(JSON.parse(gunzipSync(bytes,{maxOutputLength:96*1024*1024})));
    const prior = entries(previous), current = entries(generated);
    const old = JSON.parse(Buffer.from(prior.get('build-identity.json'),'base64').toString());
    if (!/^[a-f0-9]{40}$/.test(old.gitCommit) || old.version !== coreVersion || old.dirty !== false || old.development !== false ||
        prior.size !== current.size || [...current].some(([name, bytes]) => name !== 'build-identity.json' && prior.get(name) !== bytes)) {
      throw new Error('PLUGIN_CORE_REUSE_CONTENT_MISMATCH');
    }
    git('merge-base','--is-ancestor',old.gitCommit,commit);
    coreSourceCommit = old.gitCommit;
    core = previous;
  }
  payload.set('core.payload.gz',core);
  manifest.files.push('core.payload.gz','core-payload.mjs');
  payload.set('core-payload.mjs',await fs.readFile(path.join(source,'core-payload.mjs')));
  for (const file of ['dsh_core_location.mjs','restore_filesystem.mjs']) {
    manifest.files.push(file);
    payload.set(file,await fs.readFile(path.join(repository,'workflow/tools/lib',file)));
  }
  for (const file of ['application.js','client.js']) {
    manifest.files.push(file);
    payload.set(file,await fs.readFile(path.join(source,file)));
  }
  manifest.exports['.']='./application.js';
  manifest.exports['./client']='./client.js';
  manifest.dsh.client={platform:'web',immediately:true,inject:['@deepseek-ai/dsh-client-ui-layout','@deepseek-ai/dsh-client-ui-sidebar']};
  manifest.paperecho = { coreSha256:digest(core) };
}
const fingerprint = digest(JSON.stringify([manifest, [...payload].map(([file,bytes])=>[file,digest(bytes)])]));
const version = distribution ? adapterVersion : `${adapterVersion}-dev.${git('rev-list','--count','HEAD')}.g${commit.slice(0,12)}.p${fingerprint.slice(0,12)}`;
await fs.mkdir(output,{recursive:true});
const staging = await fs.mkdtemp(path.join(output,'.dsh-pack-'));
try {
  for (const [file,bytes] of payload) {
    const target = path.join(staging,file);
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,bytes);
  }
  const receipt = { schemaVersion:1, coreVersion, pluginVersion:version, license, sourceCommit:commit, sourceFingerprint:fingerprint, ...(application && {coreSourceCommit, coreSha256:manifest.paperecho.coreSha256}), ...candidate };
  const buildFile = 'build-identity.json';
  await fs.writeFile(path.join(staging,buildFile),JSON.stringify(receipt,null,2)+'\n');
  await fs.writeFile(path.join(staging,'package.json'),JSON.stringify({...manifest,version,files:[...manifest.files,buildFile]},null,2)+'\n');
  const args = ['pack',staging,'--offline','--ignore-scripts','--json','--pack-destination',output];
  const [packed] = JSON.parse(npm(args));
  const expected = [...payload.keys(), 'package.json', buildFile].map(file=>file.split(path.sep).join('/')).sort();
  if (JSON.stringify(packed.files.map(row=>row.path).sort()) !== JSON.stringify(expected)) throw new Error('PLUGIN_PACKAGE_CONTENT_MISMATCH');
  const archive = path.join(output,packed.filename);
  const bytes = await fs.readFile(archive);
  console.log(JSON.stringify({...receipt,archive,bytes:bytes.length,sha256:digest(bytes),files:expected}));
} finally {
  await fs.rm(staging,{recursive:true,force:true});
}
