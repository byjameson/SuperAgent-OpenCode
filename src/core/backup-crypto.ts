import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

const MAGIC = Buffer.from("AMEBAK1\n", "ascii");
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const MIN_PASSPHRASE_LEN = 8;

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32);
}

export function isEncryptedBackup(data: Buffer): boolean {
  return data.length >= MAGIC.length && data.subarray(0, MAGIC.length).equals(MAGIC);
}

/** Encrypts a SQLite backup buffer with AES-256-GCM (scrypt key derivation). */
export function encryptBackup(plain: Buffer, passphrase: string): Buffer {
  if (!passphrase || passphrase.length < MIN_PASSPHRASE_LEN) {
    throw new Error(`backup passphrase must be at least ${MIN_PASSPHRASE_LEN} characters`);
  }
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, salt, iv, tag, ciphertext]);
}

/** Decrypts and authenticates a backup created by encryptBackup. */
export function decryptBackup(data: Buffer, passphrase: string): Buffer {
  if (!isEncryptedBackup(data)) throw new Error("not an encrypted backup");
  const header = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN;
  if (data.length < header) throw new Error("corrupted encrypted backup: truncated header");
  if (!passphrase || passphrase.length < MIN_PASSPHRASE_LEN) {
    throw new Error(`backup passphrase must be at least ${MIN_PASSPHRASE_LEN} characters`);
  }
  const salt = data.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = data.subarray(MAGIC.length + SALT_LEN, MAGIC.length + SALT_LEN + IV_LEN);
  const tag = data.subarray(MAGIC.length + SALT_LEN + IV_LEN, header);
  const ciphertext = data.subarray(header);
  try {
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("invalid backup passphrase or corrupted backup");
  }
}
