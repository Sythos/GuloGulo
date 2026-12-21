// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { dirname, resolve } from 'node:path';

import { createDurableFactorStore, createRecoveryCodeManager, recoveryFactorCodec } from '../core/auth/index.ts';
import { createLocalMailClients } from '../platform/contract/platform-adapter.ts';
import type { DavStore, MailClientFactories } from '../platform/contract/platform-adapter.ts';
import { createProductionApiResources } from './api-resources.ts';
import { loadConfig } from './config.js';
import { resolveDiscoveryFromConfig } from './discovery-config.ts';
import { createDefaultMfaGate, mfaPolicyFromConfig } from './mfa.ts';
import type { MfaWebAuthnManager } from './mfa.ts';
import { createRuntimeServer } from './server.ts';
import type { RuntimeServer, RuntimeServerOptions } from './server.ts';
import { DEFAULT_WEBAUTHN_STORE_PATH, resolveProductionWebAuthn } from './webauthn.ts';

export interface ProductionRuntimeOptions extends RuntimeServerOptions {
  /** Overrides the IMAP client factory (default: the local mail server from `createLocalMailClients`). Tests inject a fake. */
  createImapClient?: MailClientFactories['createImapClient'];
  davStore?: DavStore;
  /** Overrides the WebAuthn manager (default: built from the `GULOGULO_WEBAUTHN_*` settings). */
  webauthn?: MfaWebAuthnManager;
  /** Environment that holds the `GULOGULO_WEBAUTHN_*` settings (default: `process.env`). */
  environment?: Record<string, string | undefined>;
}

/**
 * The server `src/runtime/index.ts` starts in production: `createRuntimeServer`
 * with the web resource APIs wired to the real IMAP mailbox, the persistent
 * DAV stores and the tenant discovery contract instead of its defaults.
 */
export function createProductionRuntimeServer({ createImapClient, webauthn, environment, ...options }: ProductionRuntimeOptions = {}): RuntimeServer {
  const { config, logger, davStore } = options;
  // An injected contract wins; otherwise derive it from the standard `tenant` and `mail` configuration.
  const derived = options.discoveryContract === undefined ? resolveDiscoveryFromConfig(config) : undefined;
  const discoveryContract = options.discoveryContract ?? derived?.discoveryContract ?? config?.discoveryContract;
  if (discoveryContract === undefined) {
    logger?.warn('discovery_not_configured', { hint: 'set tenant.id and tenant.domain (GULOGULO_TENANT_ID, GULOGULO_TENANT_DOMAIN)' });
  }
  // A required WebAuthn policy that cannot operate throws here, so start-up stops instead of locking every user out at login.
  const mfaGate = options.mfaGate ?? (() => {
    const mfaConfig = config ?? loadConfig();
    const resolvedWebauthn = webauthn ?? resolveProductionWebAuthn({ config: mfaConfig, ...(environment === undefined ? {} : { environment }), logger, clock: options.clock });
    // Recovery codes must outlive a restart whenever the WebAuthn credentials do, so they go in the same directory.
    const recovery = resolvedWebauthn !== undefined && webauthn === undefined && mfaPolicyFromConfig(mfaConfig).recoveryCodes
      ? createRecoveryCodeManager({
        clock: () => (options.clock ?? (() => new Date()))().getTime(),
        factors: createDurableFactorStore({
          file: resolve(dirname((environment ?? process.env).GULOGULO_WEBAUTHN_STORE_PATH ?? DEFAULT_WEBAUTHN_STORE_PATH), 'recovery-factors.json'),
          codec: recoveryFactorCodec,
        }),
      })
      : undefined;
    return createDefaultMfaGate({
      config: mfaConfig,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(resolvedWebauthn === undefined ? {} : { webauthn: resolvedWebauthn }),
      ...(recovery === undefined ? {} : { recovery }),
    });
  })();
  const localMailClients = createLocalMailClients(config ?? {}, { logger });
  // An injected IMAP factory also serves the live-update stream and the idle probe, so no route opens a second, real IMAP connection.
  const mailClients = options.mailClients ?? (createImapClient === undefined ? undefined : { createImapClient, createSmtpClient: localMailClients.createSmtpClient });
  return createRuntimeServer({
    ...options,
    ...(mailClients === undefined ? {} : { mailClients }),
    discoveryContract,
    ...(derived === undefined ? {} : { discoveryTenantId: options.discoveryTenantId ?? derived.discoveryTenantId }),
    mfaGate,
    apiResources: {
      ...createProductionApiResources({
        davStore,
        createImapClient: createImapClient ?? localMailClients.createImapClient,
        discoveryContract,
      }),
      ...options.apiResources,
    },
  });
}
