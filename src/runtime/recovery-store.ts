// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { createRecoveryCodeManager } from '../core/auth/index.ts';
import type { RecoveryEntry, RecoveryRecord } from '../core/auth/recovery-codes.ts';
import type { MfaRecoveryManager } from './mfa.ts';

export const DEFAULT_RECOVERY_STORE_PATH = '/var/lib/gulogulo/mfa/recovery-codes.json';

interface StoredEntry { key: string; salt: string; digest: string; usedAt: number | null }
interface StoredRecord {
  factorId: string;
  tenantId: string;
  userId: string;
  createdAt: number;
  revokedAt: number | null;
  usedAt: number | null;
  codes: StoredEntry[];
}

function isStoredRecord(value: unknown): value is StoredRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.factorId === 'string' && typeof record.tenantId === 'string' && typeof record.userId === 'string'
    && Number.isSafeInteger(record.createdAt) && Array.isArray(record.codes)
    && record.codes.every((entry: unknown) => {
      const item = entry as Record<string, unknown> | null;
      return item !== null && typeof item === 'object' && typeof item.key === 'string'
        && typeof item.salt === 'string' && typeof item.digest === 'string';
    });
}

/**
 * Recovery-code records kept in one JSON file (mode 0600), replaced atomically
 * on every change. The file holds salted digests only, never clear codes.
 */
export function createFileRecoveryStore(path: string) {
  const factors = new Map<string, RecoveryRecord>();
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed) || !parsed.every(isStoredRecord)) throw new Error('recovery store has an invalid format');
    for (const record of parsed) {
      const codes = new Map<string, RecoveryEntry>();
      for (const entry of record.codes) {
        codes.set(entry.key, { salt: Buffer.from(entry.salt, 'base64url'), digest: Buffer.from(entry.digest, 'base64url'), usedAt: entry.usedAt ?? undefined });
      }
      factors.set(record.factorId, {
        factorId: record.factorId,
        tenantId: record.tenantId,
        userId: record.userId,
        createdAt: record.createdAt,
        revokedAt: record.revokedAt ?? undefined,
        usedAt: record.usedAt ?? undefined,
        codes,
      });
    }
  }
  function flush(): void {
    const records: StoredRecord[] = [...factors.values()].map((record) => ({
      factorId: record.factorId,
      tenantId: record.tenantId,
      userId: record.userId,
      createdAt: record.createdAt,
      revokedAt: record.revokedAt ?? null,
      usedAt: record.usedAt ?? null,
      codes: [...record.codes.entries()].map(([key, entry]) => ({
        key,
        salt: entry.salt.toString('base64url'),
        digest: entry.digest.toString('base64url'),
        usedAt: entry.usedAt ?? null,
      })),
    }));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    renameSync(temporary, path);
  }
  return { factors, flush };
}

/**
 * Recovery-code manager with durable records. The manager changes records in
 * place, so every enrollment and every use writes the file before it returns.
 */
export function createDurableRecoveryManager({ path, clock }: { path: string; clock: () => number }): MfaRecoveryManager {
  const store = createFileRecoveryStore(path);
  store.flush();
  const manager = createRecoveryCodeManager({ clock, factors: store.factors });
  const durable: MfaRecoveryManager = {
    enroll(input) {
      const result = manager.enroll(input);
      try {
        store.flush();
      } catch (error) {
        // Codes that are not durable must not reach the user.
        store.factors.delete(result.factor.factorId);
        throw error;
      }
      return result;
    },
    consume(input) {
      const result = manager.consume(input);
      // A used code must stay used after a restart, so a failed write fails the step.
      try {
        store.flush();
      } catch {
        return { recovered: false };
      }
      return result;
    },
    listFactorMetadata: (input) => manager.listFactorMetadata(input),
  };
  return Object.freeze(durable);
}
