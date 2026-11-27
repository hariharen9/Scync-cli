import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import {
  generateSSHKeyPair,
  parseSSHPrivateKey,
  computeOpenSSHFingerprint,
  detectSSHKeyType,
  looksLikeSSHPrivateKey,
} from '../ssh.js';

describe('SSH key parsing & detection (CLI)', () => {
  it('detects SSH / PEM private key headers', () => {
    expect(looksLikeSSHPrivateKey('-----BEGIN RSA PRIVATE KEY-----\nabc')).toBe(true);
    expect(looksLikeSSHPrivateKey('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toBe(true);
    expect(looksLikeSSHPrivateKey('-----BEGIN PRIVATE KEY-----\nabc')).toBe(true);
    expect(looksLikeSSHPrivateKey('-----BEGIN ENCRYPTED PRIVATE KEY-----\nabc')).toBe(true);
    expect(looksLikeSSHPrivateKey('sk-proj-123456')).toBe(false);
  });

  it('auto-derives public key, type, and fingerprint from PKCS#1 RSA PEM', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const parsed = parseSSHPrivateKey(privateKey, undefined, 'azure-vm');
    expect(parsed.type).toBe('ssh-rsa');
    expect(parsed.publicKey).toMatch(/^ssh-rsa .* azure-vm$/);
    expect(parsed.fingerprint).toMatch(/^MD5:/);
    expect(parsed.encrypted).toBe(false);
    expect(parsed.needsPassphrase).toBe(false);
  });

  it('auto-derives public key and fingerprint from generated Ed25519 PKCS#8 PEM', () => {
    const generated = generateSSHKeyPair('test-ed', 'ed25519');
    const parsed = parseSSHPrivateKey(generated.privateKey, undefined, 'test-ed');
    expect(parsed.type).toBe('ssh-ed25519');
    expect(parsed.publicKey).toBe(generated.publicKey);
    expect(parsed.fingerprint).toBe(generated.fingerprint);
  });

  it('requests passphrase for encrypted PKCS#8 PEM and decrypts when provided', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret-pass' },
    });

    const withoutPass = parseSSHPrivateKey(privateKey);
    expect(withoutPass.encrypted).toBe(true);
    expect(withoutPass.needsPassphrase).toBe(true);
    expect(withoutPass.publicKey).toBe('');

    const wrongPass = parseSSHPrivateKey(privateKey, 'wrong-pass');
    expect(wrongPass.needsPassphrase).toBe(true);
    expect(wrongPass.passphraseError).toBeTruthy();

    const withPass = parseSSHPrivateKey(privateKey, 'secret-pass', 'azure-enc');
    expect(withPass.needsPassphrase).toBe(false);
    expect(withPass.type).toBe('ssh-rsa');
    expect(withPass.publicKey).toContain('ssh-rsa ');
    expect(withPass.fingerprint).toMatch(/^MD5:/);
  });

  it('computes fingerprint and detects key type from OpenSSH public key string', () => {
    const generated = generateSSHKeyPair('test', 'ed25519');
    expect(detectSSHKeyType(generated.publicKey)).toBe('ssh-ed25519');
    expect(computeOpenSSHFingerprint(generated.publicKey)).toBe(generated.fingerprint);
  });
});
