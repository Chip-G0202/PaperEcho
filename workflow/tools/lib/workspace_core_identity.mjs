import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const stableFormat = new RegExp(`^${uuid}:\\d+:\\d+$`);
const stamp = st => `${st.dev}:${st.ino}:${st.birthtimeNs}`;

// A kernel device number locates the mounted volume now. It is not persisted
// as the authority for APFS identity across boots.
export async function workspaceCoreIdentity(directory, stat) {
  const workspaceIdentity = `${stat.dev}:${stat.ino}`;
  const result = {workspaceIdentity};
  if (process.platform !== 'darwin' || stat.birthtimeNs <= 0n) return result;
  const options = {env:{LC_ALL:'C',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},timeout:3000,maxBuffer:65536};
  try {
    const {stdout:deviceText} = await execute('/usr/bin/stat',['-f','%Sd',directory],options);
    const device = deviceText.trim();
    if (!/^disk\d+(?:s\d+)+$/.test(device)) return result;
    const {stdout:plist} = await execute('/usr/sbin/diskutil',['info','-plist',`/dev/${device}`],options);
    const field = name => plist.match(new RegExp(`<key>${name}</key>\\s*<string>([^<]+)</string>`))?.[1];
    const volume = field('VolumeUUID')?.toLowerCase();
    if (field('FilesystemType') !== 'apfs' || field('DeviceIdentifier') !== device || !volume || !new RegExp(`^${uuid}$`).test(volume)) return result;
    const after = await fs.lstat(directory,{bigint:true});
    if (!after.isDirectory() || stamp(after) !== stamp(stat) || await fs.realpath(directory) !== directory) return result;
    return {...result,workspaceVolumeIdentity:`${volume}:${stat.ino}:${stat.birthtimeNs}`};
  } catch {
    return result;
  }
}

export function matchesWorkspaceCoreIdentity(binding, current) {
  if (binding.workspaceVolumeIdentity === undefined) return binding.workspaceIdentity === current.workspaceIdentity;
  return stableFormat.test(binding.workspaceVolumeIdentity) &&
    binding.workspaceVolumeIdentity === current.workspaceVolumeIdentity;
}
