import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { sourceAllowed, releaseLicenseFiles, dependencyFileAllowed } from '../../desktop/electron/package-policy.mjs';
import { validCoreFile } from './core-payload.mjs';

export async function collectCore(repository, git, npm, build) {
  const sources=git('ls-files','-z','workflow/tools','config','skills','desktop/browser-workbench').split('\0').filter(Boolean)
    .filter(file=>sourceAllowed(file) || file==='desktop/browser-workbench/start.mjs');
  const files=new Map();
  async function add(relative) {
    const file=path.join(repository,relative);
    const stat=await fs.lstat(file);
    if (!validCoreFile(relative) || !stat.isFile() || stat.nlink!==1 || await fs.realpath(file)!==file) throw new Error('CORE_SOURCE_PATH_UNSAFE');
    files.set(relative,(await fs.readFile(file)).toString('base64'));
  }
  for (const relative of [...sources,...releaseLicenseFiles]) await add(relative);
  const nested=npm(['ls','--omit=dev','--all','--parseable']).trim().split(/\r?\n/).slice(1);
  const roots=nested.filter(file=>!nested.some(parent=>parent!==file&&file.startsWith(parent+path.sep)));
  if (!roots.length) throw new Error('PRODUCTION_DEPENDENCIES_REQUIRED');
  async function addPackage(directory) {
    if (await fs.realpath(directory)!==directory) throw new Error('CORE_DEPENDENCY_PATH_UNSAFE');
    for (const entry of await fs.readdir(directory,{withFileTypes:true})) {
      if (entry.name==='.bin') continue;
      const file=path.join(directory,entry.name);
      const relative=path.relative(repository,file).split(path.sep).join('/');
      if (!dependencyFileAllowed(relative)) continue;
      if (entry.isDirectory()) await addPackage(file);
      else {
        if (/\.(?:node|dll|dylib|exe|pem|key)$/i.test(entry.name) || /^\.env(?:$|\.)/.test(entry.name)) throw new Error('CORE_DEPENDENCY_UNREVIEWED');
        await add(relative);
      }
    }
  }
  for (const root of roots) {
    if (!root.startsWith(path.join(repository,'node_modules')+path.sep)) throw new Error('CORE_DEPENDENCY_PATH_UNSAFE');
    await addPackage(root);
  }
  const {version,license,correspondingSource,dependencies}=JSON.parse(await fs.readFile(path.join(repository,'package.json')));
  files.set('package.json',Buffer.from(JSON.stringify({name:'paperecho-core',version,type:'module',private:true,license,correspondingSource,dependencies})).toString('base64'));
  files.set('build-identity.json',Buffer.from(JSON.stringify({...build,version})).toString('base64'));
  return gzipSync(JSON.stringify([...files].sort(([a],[b])=>a.localeCompare(b))));
}
