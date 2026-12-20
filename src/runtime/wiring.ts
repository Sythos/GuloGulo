// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { createLocalMailClients } from '../platform/contract/platform-adapter.ts';
import type { DavStore, MailClientFactories } from '../platform/contract/platform-adapter.ts';
import { createProductionApiResources } from './api-resources.ts';
import { loadConfig } from './config.js';
import { createDefaultMfaGate, mfaPolicyFromConfig } from './mfa.ts';
import type { MfaWebAuthnManager } from './mfa.ts';
import { createDurableRecoveryManager, DEFAULT_RECOVERY_STORE_PATH } from './recovery-store.ts';
import { createRuntimeServer } from './server.ts';
import type { RuntimeServer, RuntimeServerOptions } from './server.ts';
import { resolveProductionWebAuthn } from './webauthn.ts';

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
  // A required WebAuthn policy that cannot operate throws here, so start-up stops instead of locking every user out at login.
  const mfaGate = options.mfaGate ?? (() => {
    const mfaConfig = config ?? loadConfig();
    const resolvedWebauthn = webauthn ?? resolveProductionWebAuthn({ config: mfaConfig, ...(environment === undefined ? {} : { environment }), logger, clock: options.clock });
    // Recovery codes must outlive a restart whenever the WebAuthn credentials do.
    const recovery = resolvedWebauthn !== undefined && webauthn === undefined && mfaPolicyFromConfig(mfaConfig).recoveryCodes
      ? createDurableRecoveryManager({
        path: (environment ?? process.env).GULOGULO_RECOVERY_STORE_PATH ?? DEFAULT_RECOVERY_STORE_PATH,
        clock: () => (options.clock ?? (() => new Date()))().getTime(),
      })
      : undefined;
    return createDefaultMfaGate({
      config: mfaConfig,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(resolvedWebauthn === undefined ? {} : { webauthn: resolvedWebauthn }),
      ...(recovery === undefined ? {} : { recovery }),
    });
  })();
  return createRuntimeServer({
    ...options,
    mfaGate,
    apiResources: {
      ...createProductionApiResources({
        davStore,
        createImapClient: createImapClient ?? createLocalMailClients(config ?? {}, { logger }).createImapClient,
        discoveryContract: options.discoveryContract ?? config?.discoveryContract,
      }),
      ...options.apiResources,
    },
  });
}
