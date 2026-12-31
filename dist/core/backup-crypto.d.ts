export declare function isEncryptedBackup(data: Buffer): boolean;
/** Encrypts a SQLite backup buffer with AES-256-GCM (scrypt key derivation). */
export declare function encryptBackup(plain: Buffer, passphrase: string): Buffer;
/** Decrypts and authenticates a backup created by encryptBackup. */
export declare function decryptBackup(data: Buffer, passphrase: string): Buffer;
