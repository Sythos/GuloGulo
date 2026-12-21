// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createEnvironmentSecretResolver, createPlatformAdapterForTarget, createProvisionedLoginAuthenticator, resolvePlatformTarget } from './login.js';
import { ProjectedSecretFileStore, createSecretResolver } from '../core/secrets/index.ts';
import { MFA_PROTECTION_KEY_REFERENCE, createDurableMfaGate, parseMfaProtectionKey } from './mfa.ts';
import { createFixtureLoginAuthenticator, startServer, stopServer } from './server.js';
import { resolveProductionWebAuthn } from './webauthn.ts';
import { createProductionRuntimeServer } from './wiring.js';
import type { RuntimeServer } from './server.js';
import type { Logger } from './logger.js';

let runtime: RuntimeServer | undefined;
let stopping = false;

function loggerOptions(config: ReturnType<typeof loadConfig>) {
  const contract = config?.contract ?? config ?? {};
  return {
    ...config,
    version: contract.buildVersion ?? config?.buildVersion ?? '0.1.10',
    build: contract.buildDigest ?? config?.buildDigest ?? 'development',
  };
}

/**
 * `GULOGULO_FIXTURE_MODE=true` keeps using the explicit local-proof fixture
 * authenticator, unchanged, so existing fixture-driven tests/smoke checks
 * keep working. Every other run resolves the real `PlatformAdapter` for the
 * configured target (`GULOGULO_PLATFORM`, default `standalone`) and calls its
 * real identity client instead of the fixed "always reject" stub this used to
 * fall back to.
 */
function resolveLoginAuthenticator(config: ReturnType<typeof loadConfig>, logger: Logger, environment = process.env) {
  if (environment.GULOGULO_FIXTURE_MODE === 'true') {
    return createFixtureLoginAuthenticator(environment);
  }
  return createProvisionedLoginAuthenticator({ environment, config, logger });
}

/**
 * Resolves the persistent CalDAV/CardDAV storage backends
 * (`PlatformAdapter.createDavStore()`) for the `/dav/*` HTTP surface in
 * `src/runtime/server.ts`, the same way `resolveLoginAuthenticator()` above
 * resolves an identity client — same target selection
 * (`GULOGULO_PLATFORM`/`resolvePlatformTarget()`), same environment secret
 * resolver. A misconfigured or unreachable PostgreSQL target must not crash
 * server startup: on failure this logs a warning and returns `undefined`,
 * which makes every `/dav/*` request respond `503 DAV_STORE_UNAVAILABLE`
 * instead of taking the whole process down.
 */
async function resolveDavStore(config: ReturnType<typeof loadConfig>, logger: Logger, environment = process.env) {
  try {
    const resolveSecret = createEnvironmentSecretResolver(environment);
    const adapter = createPlatformAdapterForTarget(resolvePlatformTarget(environment), { environment, resolveSecret, logger });
    return await adapter.createDavStore(config);
  } catch (error) {
    const details = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {};
    logger.warn('dav_store_unavailable', { error: { name: details.name, code: details.code } });
    return undefined;
  }
}

/**
 * Builds the MFA gate with durable factor state when `GULOGULO_MFA_STATE_DIR`
 * (absolute path on a shared durable volume) is set. The 32-byte sealing key
 * comes from the secret reference `mfa/protection-key`: a projected secret file
 * in `GULOGULO_SECRETS_DIR` (file `mfa-protection-key`), or else
 * `GULOGULO_SECRET_MFA_PROTECTION_KEY`. A missing or invalid key stops the
 * start; a new key is never generated. WebAuthn uses the same settings as the
 * default gate. Without the state directory the default gate of `wiring.ts`
 * stays active and a warning is logged.
 */
async function resolveMfaGate(config: ReturnType<typeof loadConfig>, logger: Logger, environment = process.env) {
  const stateDirectory = environment.GULOGULO_MFA_STATE_DIR;
  if (typeof stateDirectory !== 'string' || stateDirectory.length === 0) {
    logger.warn('mfa_state_not_persistent', { reason: 'GULOGULO_MFA_STATE_DIR is not set' });
    return undefined;
  }
  const secretsDirectory = environment.GULOGULO_SECRETS_DIR;
  const resolveSecret = typeof secretsDirectory === 'string' && secretsDirectory.length > 0
    ? createSecretResolver(new ProjectedSecretFileStore({
      source: 'docker-secret-file',
      rootDirectory: secretsDirectory,
      references: { [MFA_PROTECTION_KEY_REFERENCE]: 'mfa-protection-key' },
    }))
    : createEnvironmentSecretResolver(environment);
  const value = await resolveSecret(MFA_PROTECTION_KEY_REFERENCE);
  if (value === undefined) throw new Error('MFA protection key is not available');
  const protectionKey = parseMfaProtectionKey(value);
  const webauthn = resolveProductionWebAuthn({ config, environment, logger });
  return createDurableMfaGate({ config, stateDirectory, protectionKey, ...(webauthn === undefined ? {} : { webauthn }) });
}

async function main() {
  const config = loadConfig();
  const logger = createLogger(loggerOptions(config));
  const authenticateLogin = resolveLoginAuthenticator(config, logger);
  const davStore = await resolveDavStore(config, logger);
  const mfaGate = await resolveMfaGate(config, logger);
  runtime = createProductionRuntimeServer({ config, logger, authenticateLogin, davStore, ...(mfaGate === undefined ? {} : { mfaGate }) });
  await startServer(runtime);

  const shutdown = async (signal: string) => {
    if (stopping) {
      return;
    }

    stopping = true;
    if (runtime !== undefined) await stopServer(runtime, { signal });
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  const logger = createLogger();
  logger.error('runtime_start_failed', { error });
  process.exitCode = 1;
});
