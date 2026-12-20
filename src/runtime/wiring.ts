// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import { createLocalMailClients } from '../platform/contract/platform-adapter.ts';
import type { DavStore, MailClientFactories } from '../platform/contract/platform-adapter.ts';
import { createProductionApiResources } from './api-resources.ts';
import { resolveDiscoveryFromConfig } from './discovery-config.ts';
import { createRuntimeServer } from './server.ts';
import type { RuntimeServer, RuntimeServerOptions } from './server.ts';

export interface ProductionRuntimeOptions extends RuntimeServerOptions {
  /** Overrides the IMAP client factory (default: the local mail server from `createLocalMailClients`). Tests inject a fake. */
  createImapClient?: MailClientFactories['createImapClient'];
  davStore?: DavStore;
}

/**
 * The server `src/runtime/index.ts` starts in production: `createRuntimeServer`
 * with the web resource APIs wired to the real IMAP mailbox, the persistent
 * DAV stores and the tenant discovery contract instead of its defaults.
 */
export function createProductionRuntimeServer({ createImapClient, ...options }: ProductionRuntimeOptions = {}): RuntimeServer {
  const { config, logger, davStore } = options;
  // An injected contract wins; otherwise derive it from the standard `tenant` and `mail` configuration.
  const derived = options.discoveryContract === undefined ? resolveDiscoveryFromConfig(config) : undefined;
  const discoveryContract = options.discoveryContract ?? derived?.discoveryContract ?? config?.discoveryContract;
  if (discoveryContract === undefined) {
    logger?.warn('discovery_not_configured', { hint: 'set tenant.id and tenant.domain (GULOGULO_TENANT_ID, GULOGULO_TENANT_DOMAIN)' });
  }
  return createRuntimeServer({
    ...options,
    discoveryContract,
    ...(derived === undefined ? {} : { discoveryTenantId: options.discoveryTenantId ?? derived.discoveryTenantId }),
    apiResources: {
      ...createProductionApiResources({
        davStore,
        createImapClient: createImapClient ?? createLocalMailClients(config ?? {}, { logger }).createImapClient,
        discoveryContract,
      }),
      ...options.apiResources,
    },
  });
}
