import path from 'node:path';

export const coreArchiveId = /^[a-f0-9]{64}$/;

export function dshCoreDirectory(env, platform = process.platform) {
  if (platform === 'darwin' && path.posix.isAbsolute(env.HOME || '')) {
    return path.posix.join(env.HOME,'Library','Application Support','PaperEcho','.startup','dsh-distributions');
  }
  if (platform === 'win32' && /^[a-z]:[\\/][^\\/]/i.test(env.LOCALAPPDATA || '')
    && env.LOCALAPPDATA.split(/[\\/]/).slice(1).every(part =>
      part && !/[. ]$|[:\x00-\x1f<>"|?*]|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) {
    return path.win32.join(env.LOCALAPPDATA,'PaperEcho','startup','dsh-distributions');
  }
  throw Object.assign(new Error('CORE_DSH_PLATFORM_PATH_UNAVAILABLE'), { code:'CORE_DSH_PLATFORM_PATH_UNAVAILABLE' });
}

export function assertWindowsDshCorePath(applicationRoot, resourceRoot, archive, env) {
  const base = dshCoreDirectory(env,'win32');
  if (typeof archive !== 'string' || !coreArchiveId.test(archive) ||
    path.win32.relative(path.win32.join(base,archive),applicationRoot) !== '' ||
    path.win32.relative(applicationRoot,resourceRoot) !== '') {
    throw Object.assign(new Error('CORE_WINDOWS_DSH_PATH_INVALID'), { code:'CORE_WINDOWS_DSH_PATH_INVALID' });
  }
  return base;
}
