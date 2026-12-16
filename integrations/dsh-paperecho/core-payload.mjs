import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export const hash = value => createHash('sha256').update(value).digest('hex');
const maxPayload = 96 * 1024 * 1024;
const json = bytes => JSON.parse(bytes.toString('utf8'));

export function validCoreFile(name) {
  return typeof name === 'string' && name.length <= 300 && !/[\\:]/.test(name) &&
    name.split('/').every(part => /^[a-zA-Z0-9@._+-]+$/.test(part) &&
      !/^\.{1,2}$/.test(part) && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

async function directory(target) {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory() || await fs.realpath(target) !== target) throw new Error('CORE_DEPLOY_PATH_UNSAFE');
  return stat;
}

export async function deployCore(payload, expected, base, protectDirectory) {
  if (process.platform === 'win32' && !protectDirectory) throw new Error('CORE_WINDOWS_DSH_DIRECTORY_UNVERIFIED');
  if (!Buffer.isBuffer(payload) || payload.length > maxPayload || hash(payload) !== expected ||
    !path.isAbsolute(base) || path.normalize(base) !== base) throw new Error('CORE_PAYLOAD_INVALID');
  const entries = json(gunzipSync(payload,{maxOutputLength:maxPayload}));
  if (!Array.isArray(entries) || entries.length > 12000) throw new Error('CORE_PAYLOAD_INVALID');
  const names = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || !validCoreFile(entry[0]) ||
      typeof entry[1] !== 'string' || names.has(entry[0].toLowerCase())) throw new Error('CORE_PAYLOAD_INVALID');
    names.add(entry[0].toLowerCase());
  }
  if (!names.has('workflow/tools/runner/cli.mjs') || !names.has('package.json')) throw new Error('CORE_PAYLOAD_INVALID');
  let anchor=base;
  for (;;) {
    try { await directory(anchor); break; }
    catch (error) { if(error.code !== 'ENOENT' || path.dirname(anchor) === anchor) throw error; anchor=path.dirname(anchor); }
  }
  const guard = protectDirectory && await protectDirectory(base);
  try { return await deployProtected(entries, names, expected, base); }
  finally { await guard?.release(); }
}

async function deployProtected(entries, names, expected, base) {
  if (process.platform !== 'win32') await fs.mkdir(base,{recursive:true,mode:0o700});
  const rootInfo=await directory(base);
  if (process.platform !== 'win32' && (rootInfo.mode & 0o077 || rootInfo.uid !== process.getuid())) throw new Error('CORE_DEPLOY_PATH_UNSAFE');
  const stable=path.join(base,expected);
  const verify=async () => {
    await directory(stable);
    for (const [name,encoded] of entries) {
      const target=path.join(stable,name);
      const stat=await fs.lstat(target);
      if (!stat.isFile() || stat.nlink !== 1 || await fs.realpath(target) !== target ||
        !(await fs.readFile(target)).equals(Buffer.from(encoded,'base64'))) throw new Error('CORE_DEPLOY_CHANGED');
    }
    // Reject surplus files, which can affect Node's module or package resolution.
    let seen=0;
    async function visit(dir) {
      for (const entry of await fs.readdir(dir,{withFileTypes:true})) {
        const file=path.join(dir,entry.name);
        if (entry.isDirectory()) await visit(file);
        else if (++seen > entries.length || !names.has(path.relative(stable,file).split(path.sep).join('/').toLowerCase())) throw new Error('CORE_DEPLOY_CHANGED');
      }
    }
    await visit(stable);
    return stable;
  };
  try { return await verify(); }
  catch (error) {
    if (error.code !== 'ENOENT' || await fs.lstat(stable).then(()=>true,x=>{if(x.code==='ENOENT')return false;throw x;})) throw error;
  }
  const stage=await fs.mkdtemp(path.join(base,'.candidate-'));
  try {
    for (const [name,encoded] of entries) {
      const target=path.join(stage,name);
      await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
      await fs.writeFile(target,Buffer.from(encoded,'base64'),{flag:'wx',mode:0o600});
    }
    try { await fs.rename(stage,stable); }
    catch (error) { if (!['EEXIST','ENOTEMPTY','EPERM'].includes(error.code)) throw error; }
    return await verify();
  } finally { await fs.rm(stage,{recursive:true,force:true}); }
}
