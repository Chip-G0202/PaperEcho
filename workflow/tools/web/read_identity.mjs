import fs from 'node:fs/promises';
import path from 'node:path';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { assertRestoreWritable } from '../recovery/restore_transaction_status.mjs';
import { readBoundedBytes } from '../lib/atomic_json.mjs';
import { secureCredentialFile } from '../lib/credential_file_security.mjs';
import { assertRuntimeDataPath, workbenchLeaseRoot } from '../lib/runtime_config.mjs';

function readIdentityKeyPath(dataRoot) {
  const file = path.join(workbenchLeaseRoot(dataRoot), 'dsh-read-identity.pem');
  assertRuntimeDataPath({ layout: 'installed', userDataRoot: path.resolve(dataRoot) }, file);
  return file;
}

// The owner loads the key after claiming the workspace lease. Cache loss
// changes the key, so clients must obtain and explicitly trust the new pin.
export async function workbenchReadIdentity(dataRoot, { create = false } = {}) {
  const file = readIdentityKeyPath(dataRoot);
  const present = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  let privateKey;
  if (present) {
    if (!present.isFile() || present.nlink !== 1) throw new Error('READ_IDENTITY_UNSAFE');
    await secureCredentialFile(file, { checkOnly: true });
    privateKey = createPrivateKey(await readBoundedBytes(dataRoot, file, { maxBytes: 512 }));
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('READ_IDENTITY_INVALID');
  } else {
    if (!create) return null;
    ({ privateKey } = generateKeyPairSync('ed25519'));
    const temporary = file + '.' + randomUUID() + '.tmp';
    assertRestoreWritable(file);
    let handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await secureCredentialFile(temporary);
      await handle.writeFile(privateKey.export({ type: 'pkcs8', format: 'pem' }));
      await handle.sync();
      await handle.close();
      handle = null;
      assertRestoreWritable(file);
      await fs.rename(temporary, file);
    } finally {
      await handle?.close();
      await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  return { privateKey, publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url') };
}
