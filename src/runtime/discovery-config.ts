// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

// Derives the tenant discovery contract from the standard configuration: the
// `tenant` section names the tenant and its public domain, and the service
// ports come from the existing `mail` section. Nothing here needs a directly
// injected contract.

import { createDiscoveryContract } from '../core/dav/discovery/index.ts';

type DiscoveryContractValue = ReturnType<typeof createDiscoveryContract>;

interface DiscoveryConfigurationInput {
  readonly tenant?: {
    readonly id?: string | null;
    readonly domain?: string | null;
    readonly publicOrigin?: string | null;
    readonly mailHost?: string | null;
  };
  readonly mail?: {
    readonly imapsPort?: number;
    readonly smtpSubmissionPort?: number;
    readonly smtpSubmissionTls?: string;
    readonly smtpImplicitTlsPort?: number;
    readonly pop3sEnabled?: boolean;
  };
}

export interface ResolvedDiscovery {
  readonly discoveryContract: DiscoveryContractValue;
  readonly discoveryTenantId: string;
}

function discoveryConfigError(message: string, cause?: unknown): Error & { code: string } {
  const error = new Error(`Invalid configuration: ${message}`, cause === undefined ? undefined : { cause }) as Error & { code: string };
  error.code = 'INVALID_CONFIGURATION';
  return error;
}

/**
 * Returns the discovery contract and tenant id for a configuration, or
 * `undefined` when the tenant section is absent (discovery stays disabled).
 * Throws a clear configuration error when the section is partial or invalid.
 */
export function resolveDiscoveryFromConfig(config: DiscoveryConfigurationInput | undefined): ResolvedDiscovery | undefined {
  const tenant = config?.tenant;
  const id = tenant?.id ?? null;
  const domain = tenant?.domain ?? null;
  if (id === null && domain === null && (tenant?.publicOrigin ?? null) === null && (tenant?.mailHost ?? null) === null) {
    return undefined;
  }
  if (id === null || domain === null) {
    throw discoveryConfigError('tenant.id and tenant.domain are both required to publish discovery');
  }
  // `createProvisionedLoginAuthenticator()` uses the lowercase email domain as the session tenant id.
  // With any other id, no production user can read `/api/discovery`.
  if (id !== domain.toLowerCase()) {
    throw discoveryConfigError('tenant.id must be the tenant domain in lowercase, because sign-in uses the email domain as the tenant identifier');
  }

  const mail = config?.mail ?? {};
  const origin = tenant?.publicOrigin ?? `https://${domain}`;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch (error) {
    throw discoveryConfigError('tenant.publicOrigin must be a valid HTTPS origin', error);
  }
  const mailHost = tenant?.mailHost ?? domain;
  const smtpTlsMode = mail.smtpSubmissionTls ?? 'starttls';
  const smtpPort = smtpTlsMode === 'implicit' ? (mail.smtpImplicitTlsPort ?? 465) : (mail.smtpSubmissionPort ?? 587);
  const davEndpoint = { host: parsedOrigin.hostname, port: parsedOrigin.port === '' ? 443 : Number(parsedOrigin.port) };

  try {
    const discoveryContract = createDiscoveryContract({
      tenantId: id,
      domain,
      origin,
      services: {
        imap: { host: mailHost, port: mail.imapsPort ?? 993, tlsMode: 'implicit' },
        smtp: { host: mailHost, port: smtpPort, tlsMode: smtpTlsMode },
        pop3s: { enabled: mail.pop3sEnabled === true, host: mailHost },
        caldav: davEndpoint,
        carddav: davEndpoint,
      },
    });
    return { discoveryContract, discoveryTenantId: id };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw discoveryConfigError(`tenant discovery contract is invalid (${reason})`, error);
  }
}
