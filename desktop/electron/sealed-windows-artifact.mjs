// Candidate transport for a public Actions repository. The private key stays with the recipient.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, privateDecrypt, publicEncrypt, randomBytes, constants } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, link, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const magic = Buffer.from('PAPERECHO-SETUP-1\n');
const wrappedLength = 384; // 3072-bit RSA OAEP.
const ivLength = 12;
const tagLength = 16;
const headerLength = magic.length + wrappedLength + ivLength;
const oaep = { oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING };

function recipient() {
  const encoded = process.env.PAPERECHO_ARTIFACT_RECIPIENT || '';
  if (encoded.length > 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('ARTIFACT_PUBLIC_KEY_REQUIRED');
  const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength !== 3072)
    throw new Error('ARTIFACT_RSA3072_REQUIRED');
  return key;
}

async function seal(input, output) {
  const key = randomBytes(32);
  const iv = randomBytes(ivLength);
  const header = Buffer.concat([magic, publicEncrypt({ ...oaep, key: recipient() }, key), iv]);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const file = await open(output, 'wx', 0o600);
  try {
    await file.writeFile(header);
  } finally {
    await file.close();
  }
  await pipeline(createReadStream(input), cipher, createWriteStream(output, { flags: 'a' }));
  await appendFile(output, cipher.getAuthTag());
}

async function unseal(input, output, privateKeyPath) {
  const file = await open(input, 'r');
  const { size } = await file.stat();
  const header = Buffer.alloc(headerLength);
  const tag = Buffer.alloc(tagLength);
  try {
    if (size <= headerLength + tagLength) throw new Error('ARTIFACT_INCOMPLETE');
    const first = await file.read(header, 0, header.length, 0);
    const last = await file.read(tag, 0, tag.length, size - tag.length);
    if (first.bytesRead !== header.length || last.bytesRead !== tag.length) throw new Error('ARTIFACT_INCOMPLETE');
  } finally {
    await file.close();
  }
  if (!header.subarray(0, magic.length).equals(magic)) throw new Error('ARTIFACT_HEADER_INVALID');
  const key = privateDecrypt({ ...oaep, key: createPrivateKey(await readFile(privateKeyPath)) },
    header.subarray(magic.length, magic.length + wrappedLength));
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(-ivLength));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const temp = await mkdtemp(path.join(path.dirname(path.resolve(output)), '.unseal-'));
  try {
    const partial = path.join(temp, 'candidate');
    await pipeline(createReadStream(input, { start: header.length, end: size - tag.length - 1 }),
      decipher, createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    await link(partial, output);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const [operation, input, output, keyFile] = process.argv.slice(2);
if (operation === 'check-recipient') recipient();
else if (operation === 'seal' && input && output) await seal(input, output);
else if (operation === 'unseal' && input && output && keyFile) await unseal(input, output, keyFile);
else throw new Error('ARTIFACT_COMMAND_INVALID');
