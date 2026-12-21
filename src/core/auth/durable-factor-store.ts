// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

import type { RecoveryEntry, RecoveryRecord } from './recovery-codes.ts';
import type { TotpRecord } from './totp.ts';

/**
 * Store contract used by the TOTP and recovery-code managers. A plain `Map`
 * satisfies it. A durable store adds `withLock`, which makes a read-check-write
 * sequence atomic across processes.
 */
export interface FactorStore<T> {
  get(id: string): T | undefined;
  set(id: string, record: T): unknown;
  delete(id: string): boolean;
  has(id: string): boolean;
  values(): Iterable<T>;
  withLock?<R>(operation: () => R): R;
}

export interface FactorCodec<T> {
  encode(record: T): unknown;
  decode(value: unknown): T;
}

export interface DurableFactorStoreOptions<T extends { factorId: string }> {
  /** Absolute path of the JSON state file. The directory is created when it is missing. */
  readonly file: string;
  readonly codec: FactorCodec<T>;
  readonly lockTimeoutMs?: number;
}

interface LockDatabase { exec(sql: string): void; close(): void }
interface SqliteModule { DatabaseSync: new (path: string, options?: { timeout?: number }) => LockDatabase }

export class FactorStoreError extends Error {
  readonly code: 'FACTOR_STORE_UNAVAILABLE' | 'FACTOR_STORE_INVALID';

  constructor(code: 'FACTOR_STORE_UNAVAILABLE' | 'FACTOR_STORE_INVALID') {
    super(`Factor store operation failed: ${code}`);
    this.name = 'FactorStoreError';
    this.code = code;
  }
}

const STATE_VERSION = 1;
const FILE_MODE = 0o600;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;

/**
 * The lock is a SQLite write lock on the `.lock` file. The kernel holds it for
 * the owner: a paused owner keeps it, and the kernel frees it when the owner
 * exits. The runtime never removes the lock file. The module loads at run time
 * so the in-memory mode starts without it.
 */
function loadSqlite(): SqliteModule {
  const sqlite = process.getBuiltinModule?.('node:sqlite') as SqliteModule | undefined;
  if (sqlite === undefined || typeof sqlite.DatabaseSync !== 'function') throw new FactorStoreError('FACTOR_STORE_UNAVAILABLE');
  return sqlite;
}

function fileSignature(file: string): string | null {
  try {
    const info = statSync(file);
    return `${info.ino}:${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new FactorStoreError('FACTOR_STORE_UNAVAILABLE');
  }
}

/**
 * Make a rename durable. Some platforms cannot open a directory; they do not
 * need or support this step, so only those errors are ignored.
 */
function syncDirectory(directory: string): void {
  let handle: number;
  try {
    handle = openSync(directory, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EISDIR' || code === 'EPERM' || code === 'EACCES') return;
    throw error;
  }
  try {
    fsyncSync(handle);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'ENOTSUP') throw error;
  } finally {
    closeSync(handle);
  }
}

/**
 * Write-through cache over one JSON state file. Every read first checks whether
 * another process changed the file. Every write goes to disk (temporary file,
 * `fsync`, atomic rename) before the call returns. Any read or write error
 * throws, so a caller never continues with state that is not stored.
 */
export function createDurableFactorStore<T extends { factorId: string }>({
  file,
  codec,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
}: DurableFactorStoreOptions<T>): FactorStore<T> {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new FactorStoreError('FACTOR_STORE_INVALID');
  const lockFile = `${file}.lock`;
  const sqlite = loadSqlite();
  let cache = new Map<string, T>();
  // `undefined` forces a reload from disk on the next read.
  let signature: string | null | undefined;
  let depth = 0;

  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Create the lock file with a private mode. Never reopen an existing lock file with `node:fs`.
    try {
      closeSync(openSync(lockFile, 'wx', FILE_MODE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } catch {
    throw new FactorStoreError('FACTOR_STORE_UNAVAILABLE');
  }

  function refresh(): void {
    const current = fileSignature(file);
    if (current === signature) return;
    if (current === null) {
      cache = new Map();
      signature = current;
      return;
    }
    let loaded: Map<string, T>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const state = parsed as { version?: unknown; factors?: unknown };
      if (state === null || typeof state !== 'object' || state.version !== STATE_VERSION || !Array.isArray(state.factors)) {
        throw new FactorStoreError('FACTOR_STORE_INVALID');
      }
      loaded = new Map();
      for (const value of state.factors) {
        const record = codec.decode(value);
        loaded.set(record.factorId, record);
      }
    } catch (error) {
      throw error instanceof FactorStoreError ? error : new FactorStoreError('FACTOR_STORE_INVALID');
    }
    cache = loaded;
    signature = current;
  }

  function persist(): void {
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      const payload = Buffer.from(JSON.stringify({ version: STATE_VERSION, factors: [...cache.values()].map((record) => codec.encode(record)) }), 'utf8');
      const handle = openSync(temporary, 'wx', FILE_MODE);
      try {
        // A write can be short. Repeat until the whole payload is written.
        let offset = 0;
        while (offset < payload.length) {
          const written = writeSync(handle, payload, offset, payload.length - offset);
          if (written <= 0) throw new Error('Short write');
          offset += written;
        }
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, file);
      syncDirectory(dirname(file));
      signature = fileSignature(file);
    } catch {
      try { unlinkSync(temporary); } catch { /* The temporary file may not exist. */ }
      // The cache holds a change that is not on disk. Reload before the next use.
      signature = undefined;
      throw new FactorStoreError('FACTOR_STORE_UNAVAILABLE');
    }
  }

  function acquire(): LockDatabase {
    let database: LockDatabase | undefined;
    try {
      database = new sqlite.DatabaseSync(lockFile, { timeout: lockTimeoutMs });
      database.exec('BEGIN IMMEDIATE');
      return database;
    } catch {
      try { database?.close(); } catch { /* The database is already closed. */ }
      throw new FactorStoreError('FACTOR_STORE_UNAVAILABLE');
    }
  }

  function withLock<R>(operation: () => R): R {
    if (depth > 0) return operation();
    const lock = acquire();
    depth += 1;
    try {
      refresh();
      return operation();
    } catch (error) {
      // A failed operation can leave a changed record in the cache. Reload from disk.
      signature = undefined;
      throw error;
    } finally {
      depth -= 1;
      try { lock.close(); } catch { /* Closing ends the transaction and frees the lock. */ }
    }
  }

  return Object.freeze({
    get(id: string) {
      refresh();
      return cache.get(id);
    },
    has(id: string) {
      refresh();
      return cache.has(id);
    },
    values() {
      refresh();
      return [...cache.values()];
    },
    set(id: string, record: T) {
      withLock(() => {
        cache.set(id, record);
        persist();
      });
      return undefined;
    },
    delete(id: string) {
      return withLock(() => {
        const removed = cache.delete(id);
        if (removed) persist();
        return removed;
      });
    },
    withLock,
  });
}

export const totpFactorCodec: FactorCodec<TotpRecord> = Object.freeze({
  encode: (record: TotpRecord) => ({ ...record }),
  decode(value: unknown): TotpRecord {
    const record = value as TotpRecord;
    if (record === null || typeof record !== 'object' || typeof record.factorId !== 'string' || typeof record.tenantId !== 'string'
      || typeof record.userId !== 'string' || typeof record.encryptedSecret !== 'string'
      || (record.status !== 'pending' && record.status !== 'active' && record.status !== 'revoked')) {
      throw new FactorStoreError('FACTOR_STORE_INVALID');
    }
    return { ...record };
  },
});

export const recoveryFactorCodec: FactorCodec<RecoveryRecord> = Object.freeze({
  encode: (record: RecoveryRecord) => ({
    ...record,
    codes: [...record.codes].map(([key, entry]) => [key, { salt: entry.salt.toString('base64url'), digest: entry.digest.toString('base64url'), usedAt: entry.usedAt }]),
  }),
  decode(value: unknown): RecoveryRecord {
    const record = value as Omit<RecoveryRecord, 'codes'> & { codes: unknown };
    if (record === null || typeof record !== 'object' || typeof record.factorId !== 'string' || typeof record.tenantId !== 'string'
      || typeof record.userId !== 'string' || !Array.isArray(record.codes)) {
      throw new FactorStoreError('FACTOR_STORE_INVALID');
    }
    const codes = new Map<string, RecoveryEntry>();
    for (const item of record.codes as unknown[]) {
      const [key, entry] = item as [unknown, { salt?: unknown; digest?: unknown; usedAt?: unknown }];
      if (typeof key !== 'string' || typeof entry?.salt !== 'string' || typeof entry.digest !== 'string') throw new FactorStoreError('FACTOR_STORE_INVALID');
      codes.set(key, {
        salt: Buffer.from(entry.salt, 'base64url'),
        digest: Buffer.from(entry.digest, 'base64url'),
        usedAt: typeof entry.usedAt === 'number' ? entry.usedAt : undefined,
      });
    }
    return { ...record, codes };
  },
});
