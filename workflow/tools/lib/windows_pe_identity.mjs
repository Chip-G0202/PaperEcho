const fail = code => { throw new Error(code); };

export function peIdentity(bytes, fileSize = bytes.length) {
  if (bytes.length < 256 || bytes.readUInt16LE(0) !== 0x5a4d) fail('RELEASE_PE_INVALID');
  const offset = bytes.readUInt32LE(0x3c);
  if (offset + 176 > bytes.length || bytes.readUInt32LE(offset) !== 0x4550
    || bytes.readUInt16LE(offset + 4) !== 0x8664 || bytes.readUInt16LE(offset + 24) !== 0x20b
    || bytes.readUInt16LE(offset + 20) < 152 || bytes.readUInt32LE(offset + 24 + 108) < 5) fail('RELEASE_ARCH_MISMATCH');
  const certificateOffset = bytes.readUInt32LE(offset + 24 + 112 + 32), certificateBytes = bytes.readUInt32LE(offset + 24 + 112 + 36);
  if ((certificateOffset === 0) !== (certificateBytes === 0) || certificateOffset + certificateBytes > fileSize) fail('RELEASE_PE_INVALID');
  return { arch: 'x64', signature: certificateBytes ? 'UNVERIFIED' : 'NOT_SIGNED' };
}
