// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { createWebAuthnManager } from '../core/auth/index.ts';
import type { WebAuthnCredential, WebAuthnRequest, WebAuthnVerifierPayload } from '../core/auth/webauthn.ts';
import type { Logger } from './logger.js';
import { mfaPolicyFromConfig } from './mfa.ts';
import type { MfaWebAuthnManager } from './mfa.ts';

/**
 * Production WebAuthn wiring.
 *
 * The ceremony rules (challenge, origin, RP ID, user presence, counters, tenant
 * and user scope) live in `createWebAuthnManager`. This module adds the parts
 * that manager leaves open: the signature check, durable credential records and
 * the deployment settings.
 *
 * The browser sends the credential public key as SPKI DER (`getPublicKey()`),
 * so the signature check uses `node:crypto` and no CBOR/COSE decoder is needed.
 * Registration uses `attestation: "none"`, so no attestation statement is
 * trusted: the record binds the credential id to the key that the user proves
 * with every later assertion.
 */

export const DEFAULT_WEBAUTHN_STORE_PATH = '/var/lib/gulogulo/mfa/webauthn-credentials.json';

export class WebAuthnConfigurationError extends Error {
  readonly code = 'WEBAUTHN_CONFIGURATION';
  constructor(message: string) {
    super(message);
    this.name = 'WebAuthnConfigurationError';
  }
}

export interface ProductionWebAuthnManager extends MfaWebAuthnManager {
  revokeCredential(input: Record<string, unknown>): unknown;
}

function loadPublicKey(material: unknown): KeyObject | null {
  if (!Buffer.isBuffer(material)) return null;
  try {
    const key = createPublicKey({ key: material, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType === 'ec') return key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
    if (key.asymmetricKeyType === 'rsa') return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : null;
  } catch {
    // An unreadable key is rejected below.
  }
  return null;
}

/** Credential id inside the attested credential data: AAGUID (16), length (2), id. */
function attestedCredentialId(data: Buffer | undefined): Buffer | null {
  if (data === undefined || data.length < 18) return null;
  const length = data.readUInt16BE(16);
  return data.length >= 18 + length ? data.subarray(18, 18 + length) : null;
}

/** Signature verifier for `createWebAuthnManager`: ES256 (P-256) and RS256 keys in SPKI DER form. */
export function createSpkiCredentialVerifier(): (payload: Readonly<WebAuthnVerifierPayload>) => boolean {
  return (payload) => {
    if (payload.operation === 'registration') {
      if (loadPublicKey(payload.credentialPublicKey) === null) return false;
      const embedded = attestedCredentialId(payload.authenticatorData.attestedCredentialData);
      return embedded !== null && embedded.equals(Buffer.from(payload.credentialId, 'base64url'));
    }
    const key = loadPublicKey(payload.credential?.publicKey);
    if (key === null || payload.signedData === undefined || payload.signature === undefined) return false;
    try {
      return verifySignature('sha256', payload.signedData, key, payload.signature);
    } catch {
      return false;
    }
  };
}

interface StoredCredential extends Omit<WebAuthnCredential, 'publicKey'> { publicKey: string }

function isStoredCredential(value: unknown): value is StoredCredential {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.credentialId === 'string' && typeof record.tenantId === 'string' && typeof record.userId === 'string'
    && typeof record.label === 'string' && typeof record.publicKey === 'string' && Number.isSafeInteger(record.signCount)
    && Number.isSafeInteger(record.createdAt) && Array.isArray(record.transports);
}

/** Credential records kept in one JSON file (mode 0600), replaced atomically on every change. */
export function createFileCredentialStore(path: string) {
  const credentials = new Map<string, WebAuthnCredential>();
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed) || !parsed.every(isStoredCredential)) throw new Error('credential store has an invalid format');
    for (const record of parsed) {
      credentials.set(record.credentialId, { ...record, publicKey: Buffer.from(record.publicKey, 'base64url') });
    }
  }
  function flush(): void {
    const records = [...credentials.values()].map((record) => ({
      ...record,
      publicKey: Buffer.isBuffer(record.publicKey) ? record.publicKey.toString('base64url') : '',
    }));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    renameSync(temporary, path);
  }
  return { credentials, flush };
}

export interface ProductionWebAuthnManagerOptions {
  origins: string[];
  rpId: string;
  storePath: string;
  requireUserVerification?: boolean;
  clock?: () => number;
}

/** Ceremony manager with a real signature verifier and durable credential records. */
export function createProductionWebAuthnManager({ origins, rpId, storePath, requireUserVerification = false, clock }: ProductionWebAuthnManagerOptions): ProductionWebAuthnManager {
  const store = createFileCredentialStore(storePath);
  store.flush();
  const manager = createWebAuthnManager({
    expectedOrigins: origins,
    rpId,
    requireUserVerification,
    credentialVerifier: createSpkiCredentialVerifier(),
    credentials: store.credentials,
    ...(clock === undefined ? {} : { clock }),
  });
  const wrapped: ProductionWebAuthnManager = {
    beginRegistration: (input) => manager.beginRegistration(input),
    beginAssertion: (input) => manager.beginAssertion(input),
    listCredentialMetadata: (input) => manager.listCredentialMetadata(input),
    completeRegistration(input) {
      const key = input.credentialPublicKey;
      const decoded = typeof key === 'string' && /^[A-Za-z0-9_-]{1,4096}$/u.test(key) ? Buffer.from(key, 'base64url') : undefined;
      const result = manager.completeRegistration({ ...input, credentialPublicKey: decoded } as WebAuthnRequest);
      if (result.registered !== true) return result;
      try {
        store.flush();
      } catch {
        // A credential that is not durable must not satisfy the factor.
        store.credentials.delete(String(input.credentialId));
        return { registered: false, code: 'STORE_UNAVAILABLE' };
      }
      return result;
    },
    completeAssertion(input) {
      const result = manager.completeAssertion(input as WebAuthnRequest);
      if (result.verified !== true) return result;
      try {
        store.flush();
      } catch {
        return { verified: false, code: 'STORE_UNAVAILABLE' };
      }
      return result;
    },
    revokeCredential(input) {
      const result = manager.revokeCredential(input as WebAuthnRequest);
      store.flush();
      return result;
    },
  };
  return Object.freeze(wrapped);
}

/**
 * Builds the manager that the production runtime injects into the MFA gate.
 *
 * - `webAuth.webauthn = disabled`: no manager.
 * - Not configured and `optional`: no manager (WebAuthn stays off, a warning is logged).
 * - Not configured and `required`: configuration error. Start-up stops, so no
 *   deployment accepts a required policy that it cannot operate.
 * - Configured but invalid or not writable: configuration error in every mode.
 */
export function resolveProductionWebAuthn({ config, environment = process.env, logger, clock }: {
  config: unknown;
  environment?: Record<string, string | undefined>;
  logger?: Logger | undefined;
  clock?: (() => Date) | undefined;
}): ProductionWebAuthnManager | undefined {
  const policy = mfaPolicyFromConfig(config);
  if (policy.webauthn === 'disabled') return undefined;
  const origins = (environment.GULOGULO_WEBAUTHN_ORIGINS ?? '').split(',').map((value) => value.trim()).filter((value) => value !== '');
  if (origins.length === 0) {
    if (policy.webauthn === 'required') {
      throw new WebAuthnConfigurationError('webAuth.webauthn is required, but GULOGULO_WEBAUTHN_ORIGINS is not set. Set it to the HTTPS origin of the web application, or set webAuth.webauthn to optional or disabled.');
    }
    logger?.warn('webauthn_not_configured', { reason: 'GULOGULO_WEBAUTHN_ORIGINS is not set' });
    return undefined;
  }
  let firstHost: string;
  try {
    firstHost = new URL(origins[0] as string).hostname;
  } catch {
    throw new WebAuthnConfigurationError('GULOGULO_WEBAUTHN_ORIGINS must contain HTTPS origins such as https://mail.example.test.');
  }
  const rpId = (environment.GULOGULO_WEBAUTHN_RP_ID ?? firstHost).trim().toLowerCase();
  const storePath = environment.GULOGULO_WEBAUTHN_STORE_PATH ?? DEFAULT_WEBAUTHN_STORE_PATH;
  try {
    return createProductionWebAuthnManager({
      origins,
      rpId,
      storePath,
      requireUserVerification: environment.GULOGULO_WEBAUTHN_REQUIRE_UV === 'true',
      ...(clock === undefined ? {} : { clock: () => clock().getTime() }),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new WebAuthnConfigurationError(`WebAuthn cannot operate: ${reason}. Check GULOGULO_WEBAUTHN_ORIGINS, GULOGULO_WEBAUTHN_RP_ID and that GULOGULO_WEBAUTHN_STORE_PATH is a writable, persistent file path.`);
  }
}
