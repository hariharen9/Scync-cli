import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';

export interface GeneratedSSHKeyPair {
  publicKey: string;
  privateKey: string;
  fingerprint: string;
  type: 'ssh-rsa' | 'ssh-ed25519';
}

export interface ParsedSSHPrivateKey {
  publicKey: string;
  fingerprint: string;
  type: string;
  encrypted: boolean;
  needsPassphrase: boolean;
  passphraseError?: string;
}

const SSH_PRIVATE_KEY_HEADER_RE = /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/;

/** Returns true if the given text looks like a PEM or OpenSSH private key. */
export function looksLikeSSHPrivateKey(text: string): boolean {
  return SSH_PRIVATE_KEY_HEADER_RE.test(text);
}

/** Computes the MD5 colon-separated fingerprint of an OpenSSH public key line. */
export function computeOpenSSHFingerprint(publicKey: string): string {
  const b64 = publicKey.trim().split(/\s+/)[1];
  if (!b64) return 'Unknown';
  try {
    const raw = Buffer.from(b64, 'base64');
    const hex = createHash('md5').update(raw).digest('hex');
    return `MD5:${hex.match(/.{2}/g)?.join(':')}`;
  } catch {
    return 'Unknown';
  }
}

/** Detects the SSH key type prefix from an OpenSSH public key string. */
export function detectSSHKeyType(publicKey: string): string {
  const firstToken = publicKey.trim().split(/\s+/)[0];
  if (firstToken && (firstToken.startsWith('ssh-') || firstToken.startsWith('ecdsa-'))) {
    return firstToken;
  }
  return 'ssh-rsa';
}

function pack(data: string | Uint8Array): Buffer {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

function md5Fingerprint(pubBlob: Buffer): string {
  const hex = createHash('md5').update(pubBlob).digest('hex');
  return `MD5:${hex.match(/.{2}/g)?.join(':')}`;
}

function readOpenSSHString(buf: Buffer, offset: number): { bytes: Buffer; nextOffset: number } | null {
  if (offset + 4 > buf.length) return null;
  const len = buf.readUInt32BE(offset);
  const start = offset + 4;
  if (start + len > buf.length) return null;
  return { bytes: buf.subarray(start, start + len), nextOffset: start + len };
}

function parseOpenSSHPrivateKeyBlob(pem: string, comment?: string): ParsedSSHPrivateKey | null {
  const match = pem.match(/-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/);
  if (!match) return null;

  const raw = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  if (raw.subarray(0, 15).toString('utf8') !== 'openssh-key-v1\0') return null;

  let offset = 15;
  const cipher = readOpenSSHString(raw, offset);
  if (!cipher) return null;
  offset = cipher.nextOffset;

  const kdf = readOpenSSHString(raw, offset);
  if (!kdf) return null;
  offset = kdf.nextOffset;

  const kdfOpts = readOpenSSHString(raw, offset);
  if (!kdfOpts) return null;
  offset = kdfOpts.nextOffset;

  if (offset + 4 > raw.length) return null;
  const numKeys = raw.readUInt32BE(offset);
  offset += 4;
  if (numKeys < 1) return null;

  const pubBlobRes = readOpenSSHString(raw, offset);
  if (!pubBlobRes) return null;

  const pubBlob = pubBlobRes.bytes;
  const keyTypeRes = readOpenSSHString(pubBlob, 0);
  const keyType = keyTypeRes ? keyTypeRes.bytes.toString('utf8') : 'ssh-ed25519';
  const pubB64 = pubBlob.toString('base64');
  const publicKey = comment ? `${keyType} ${pubB64} ${comment}` : `${keyType} ${pubB64}`;

  return {
    publicKey,
    fingerprint: md5Fingerprint(pubBlob),
    type: keyType,
    encrypted: cipher.bytes.toString('utf8') !== 'none',
    needsPassphrase: false,
  };
}

function base64UrlToBuffer(b64url: string): Buffer {
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64');
}

function publicKeyToOpenSSH(pubKey: KeyObject, comment?: string): { publicKey: string; fingerprint: string; type: string } | null {
  const jwk = pubKey.export({ format: 'jwk' });
  if (pubKey.asymmetricKeyType === 'rsa' && jwk.e && jwk.n) {
    const eBuf = base64UrlToBuffer(jwk.e);
    let nBuf = base64UrlToBuffer(jwk.n);
    if (nBuf[0] & 0x80) nBuf = Buffer.concat([Buffer.from([0]), nBuf]);
    const pubBlob = Buffer.concat([pack('ssh-rsa'), pack(eBuf), pack(nBuf)]);
    const b64 = pubBlob.toString('base64');
    return {
      publicKey: comment ? `ssh-rsa ${b64} ${comment}` : `ssh-rsa ${b64}`,
      fingerprint: md5Fingerprint(pubBlob),
      type: 'ssh-rsa',
    };
  }
  if (pubKey.asymmetricKeyType === 'ed25519' && jwk.x) {
    const pubBlob = Buffer.concat([pack('ssh-ed25519'), pack(base64UrlToBuffer(jwk.x))]);
    const b64 = pubBlob.toString('base64');
    return {
      publicKey: comment ? `ssh-ed25519 ${b64} ${comment}` : `ssh-ed25519 ${b64}`,
      fingerprint: md5Fingerprint(pubBlob),
      type: 'ssh-ed25519',
    };
  }
  return null;
}

/**
 * Parses an imported SSH private key (PKCS#1 RSA, PKCS#8 RSA/Ed25519, or OpenSSH)
 * and derives its OpenSSH public key, key type, and MD5 fingerprint when possible.
 */
export function parseSSHPrivateKey(
  pemInput: string,
  passphrase?: string,
  comment?: string
): ParsedSSHPrivateKey {
  const pem = pemInput.trim();
  if (!pem) {
    return { publicKey: '', fingerprint: 'Unknown', type: 'ssh-rsa', encrypted: false, needsPassphrase: false };
  }

  if (pem.includes('-----BEGIN OPENSSH PRIVATE KEY-----')) {
    try {
      const parsed = parseOpenSSHPrivateKeyBlob(pem, comment);
      if (parsed) return parsed;
    } catch {
      // Fall through
    }
    return { publicKey: '', fingerprint: 'Unknown', type: 'ssh-ed25519', encrypted: false, needsPassphrase: false };
  }

  const isEncrypted = pem.includes('Proc-Type: 4,ENCRYPTED') || pem.includes('DEK-Info:') || pem.includes('-----BEGIN ENCRYPTED PRIVATE KEY-----');
  if (isEncrypted && !passphrase) {
    return {
      publicKey: '',
      fingerprint: 'Unknown',
      type: 'ssh-rsa',
      encrypted: true,
      needsPassphrase: true,
    };
  }

  try {
    const privKey = createPrivateKey(isEncrypted ? { key: pem, passphrase } : pem);
    const pubKey = createPublicKey(privKey);
    const info = publicKeyToOpenSSH(pubKey, comment);
    if (info) {
      return { ...info, encrypted: isEncrypted, needsPassphrase: false };
    }
    const type = privKey.asymmetricKeyType === 'ec' ? 'ecdsa' : 'ssh-rsa';
    return { publicKey: '', fingerprint: 'Unknown', type, encrypted: isEncrypted, needsPassphrase: false };
  } catch {
    if (isEncrypted) {
      return {
        publicKey: '',
        fingerprint: 'Unknown',
        type: 'ssh-rsa',
        encrypted: true,
        needsPassphrase: true,
        passphraseError: 'Incorrect passphrase or unsupported encrypted key format.',
      };
    }
    const type = pem.includes('EC PRIVATE KEY') ? 'ecdsa' : 'ssh-rsa';
    return { publicKey: '', fingerprint: 'Unknown', type, encrypted: false, needsPassphrase: false };
  }
}

/** Generates an SSH key pair (RSA-4096 or Ed25519) using Node crypto. */
export function generateSSHKeyPair(
  comment = 'scync-generated',
  type: 'rsa' | 'ed25519' = 'ed25519'
): GeneratedSSHKeyPair {
  if (type === 'rsa') {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 4096,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const info = publicKeyToOpenSSH(createPublicKey(publicKey), comment)!;
    return {
      publicKey: info.publicKey,
      privateKey,
      fingerprint: info.fingerprint,
      type: 'ssh-rsa',
    };
  }

  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const info = publicKeyToOpenSSH(createPublicKey(publicKey), comment)!;
  return {
    publicKey: info.publicKey,
    privateKey,
    fingerprint: info.fingerprint,
    type: 'ssh-ed25519',
  };
}
