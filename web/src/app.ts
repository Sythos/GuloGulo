/*
SPDX-License-Identifier: MIT
SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
Author: Sythos (https://www.sythos.net)
*/


/* @gulogulo-browser-source */

type JsonRecord = Record<string, unknown>;
type Metadata = Record<string, string | number | boolean>;
type WebConfig = { [K in keyof typeof DEFAULT_WEB_CONFIG]: string };
type ApiOptions = Omit<RequestInit, 'body'> & { body?: unknown };
type BrowserEnvironment = Pick<Window, 'fetch' | 'localStorage' | 'setInterval' | 'clearInterval'> & {
  navigator?: { credentials?: CredentialsContainer };
  Intl?: typeof Intl;
  EventSource?: typeof EventSource;
};
type StreamState = 'connected' | 'error' | 'unsupported';
type StreamOptions = {
  windowRef?: BrowserEnvironment;
  path?: string;
  onMail?: (metadata: Metadata) => void;
  onCalendar?: (metadata: Metadata) => void;
  onContacts?: (metadata: Metadata) => void;
  onState?: (state: StreamState) => void;
};
type MailMessage = JsonRecord & { id: string };
type ApiClient = { request(path: string, options?: ApiOptions): Promise<JsonRecord>; setCsrfToken(value: unknown): boolean };
type ApplicationState = {
  authentication: 'checking' | AuthenticationView;
  activeView: string;
  activeFolder: string;
  messages: MailMessage[];
  calendarEvents: JsonRecord[];
  contacts: JsonRecord[];
  selectedMessage: MailMessage | undefined;
  timeZone: string;
  account: AuthenticatedSession['user'] | undefined;
  eventStream: { close(): void } | undefined;
  imapIdleAvailable: boolean | undefined;
  eventStreamConnected: boolean;
  mailAutoRefreshTimer: number | undefined;
  mfa?: { token: string; pending: JsonRecord | undefined } | undefined;
};

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function mailMessages(value: unknown): MailMessage[] {
  return records(value).filter((message): message is MailMessage => typeof message.id === 'string');
}

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

function errorDetails(value: unknown): { message?: string; code?: string; status?: number } {
  if (value instanceof ApiError) return value;
  if (value instanceof Error) return { message: value.message };
  const candidate = record(value);
  return {
    ...(typeof candidate.message === 'string' ? { message: candidate.message } : {}),
    ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
    ...(typeof candidate.status === 'number' ? { status: candidate.status } : {}),
  };
}

function base64UrlToBytes(value: unknown) {
  const text = typeof value === 'string' ? value.replace(/-/gu, '+').replace(/_/gu, '/') : '';
  const binary = atob(text.padEnd(Math.ceil(text.length / 4) * 4, '='));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesToBase64Url(value: ArrayBuffer | null | undefined) {
  if (!value) return '';
  let binary = '';
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

const DEFAULT_WEB_CONFIG = Object.freeze({
  apiBase: '/api',
  eventsPath: '/api/events',
  calendarPath: '/calendar/events',
  contactsPath: '/contacts',
  caldavDiscoveryPath: '/discovery',
  carddavDiscoveryPath: '/discovery',
  locale: 'en',
});

const FOLDER_LABELS = Object.freeze({
  inbox: 'Inbox',
  starred: 'Starred',
  sent: 'Sent',
  drafts: 'Drafts',
  trash: 'Trash',
});

const VIEW_LABELS = Object.freeze({
  mail: 'Mail',
  calendar: 'Calendar',
  contacts: 'Contacts',
});

const DISCOVERY_PATHS = Object.freeze({
  calendar: 'caldavDiscoveryPath',
  contacts: 'carddavDiscoveryPath',
});

const DISCOVERY_SERVICES = Object.freeze({
  calendar: 'caldav',
  contacts: 'carddav',
});

type DiscoveryState = 'available' | 'unavailable' | 'invalid';

/**
 * Decides how the second-factor form offers recovery codes. A recovery code can
 * stand in for any enrolled factor that is still outstanding. `recoveryOnly`
 * means no TOTP factor is outstanding, so the code entry exists only for it.
 */
function readRecoveryOptions(challenge: unknown) {
  const view = record(challenge);
  const factors = records(view.factors).filter((factor) => !factor.satisfied);
  const totpOutstanding = factors.some((factor) => factor.type === 'totp');
  const recoverable = view.recoveryAvailable === true && factors.some((factor) => factor.enrolled === true);
  return { totpOutstanding, recoverable, recoveryOnly: recoverable && !totpOutstanding };
}

/**
 * Reads one service from the `/api/discovery` response. The server lists only
 * enabled services, so a missing entry means unavailable. A payload without a
 * `services` array is invalid and never counts as successful discovery.
 */
function readDiscoveryService(payload: unknown, service: 'caldav' | 'carddav'): DiscoveryState {
  const services = record(payload).services;
  if (!Array.isArray(services)) return 'invalid';
  const entries = services.filter((entry): entry is JsonRecord => entry !== null && typeof entry === 'object' && !Array.isArray(entry));
  if (entries.length !== services.length) return 'invalid';
  const entry = entries.find((candidate) => candidate.name === service);
  if (entry === undefined) return 'unavailable';
  return typeof entry.host === 'string' && entry.host !== '' ? 'available' : 'invalid';
}

const REALTIME_METADATA_KEYS = new Set([
  'eventId',
  'eventType',
  'type',
  'version',
  'source',
  'tenantId',
  'userId',
  'resourceId',
  'resource',
  'messageId',
  'calendarId',
  'contactId',
  'folder',
  'mailbox',
  'operation',
  'status',
  'sequence',
  'occurredAt',
  'changedAt',
]);

const DANGEROUS_ELEMENTS = new Set([
  'base',
  'embed',
  'form',
  'iframe',
  'object',
  'script',
  'style',
  'svg',
  'template',
]);

const SAFE_URL_PROTOCOLS = new Set(['cid:', 'https:', 'mailto:']);
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type AuthenticatedSession = Readonly<{
  authenticated: true;
  csrfToken: string;
  user: Readonly<{ email: string; [key: string]: unknown }>;
}>;

type AuthenticationView = 'signed-in' | 'signed-out';

function asString(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function readAuthenticatedSession(payload: unknown): AuthenticatedSession | undefined {
  if (!isRecord(payload)) return undefined;
  const candidate = payload;
  const user = candidate.user;
  if (!isRecord(user)) return undefined;
  const email = asString(user.email).trim();
  const csrfToken = asString(candidate.csrfToken);
  if (!email || !CSRF_TOKEN_PATTERN.test(csrfToken) || candidate.authenticated === false) return undefined;
  return Object.freeze({
    authenticated: true,
    csrfToken,
    user: Object.freeze({ ...user, email }),
  });
}

function renderAuthenticationView(documentRef: Document, authenticated: boolean): AuthenticationView {
  const loginShell = documentRef.querySelector<HTMLElement>('#login-shell');
  const appShell = documentRef.querySelector<HTMLElement>('#app-shell');
  const skipLink = documentRef.querySelector<HTMLAnchorElement>('#skip-link');
  if (loginShell) loginShell.hidden = authenticated;
  if (appShell) appShell.hidden = !authenticated;
  const logoutPending = documentRef.querySelector<HTMLElement>('#logout-pending');
  if (logoutPending) logoutPending.hidden = true;
  if (skipLink) {
    skipLink.href = authenticated ? '#main-content' : '#login-form';
    skipLink.textContent = authenticated ? 'Skip to main content' : 'Skip to sign in';
  }
  if (documentRef.body) documentRef.body.dataset.authState = authenticated ? 'signed-in' : 'signed-out';
  return authenticated ? 'signed-in' : 'signed-out';
}

/**
 * True only when the server confirms the logout (HTTP 2xx) or reports that no session exists (HTTP 401).
 * After a CSRF_INVALID rejection, the function gets a new token from GET /session and sends the logout one more time.
 */
async function requestLogout(api: Pick<ApiClient, 'request'>): Promise<boolean> {
  const submit = () => api.request('/session/logout', { method: 'POST', body: {} });
  try {
    try {
      await submit();
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'CSRF_INVALID') throw error;
      await api.request('/session');
      await submit();
    }
    return true;
  } catch (error) {
    return error instanceof ApiError && error.status === 401;
  }
}

function parseRealtimeMetadata(value: unknown): Metadata | undefined {
  let payload: unknown;
  try {
    payload = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    return undefined;
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return undefined;
  }

  if (!isRecord(payload)) return undefined;
  const metadata: Metadata = {};
  for (const key of REALTIME_METADATA_KEYS) {
    const candidate = payload[key];
    if (typeof candidate === 'string' || typeof candidate === 'number' || typeof candidate === 'boolean') {
      metadata[key] = candidate;
    }
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function normaliseTimeZone(value: unknown) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
    return undefined;
  }

  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
    return value;
  } catch {
    return undefined;
  }
}

function detectBrowserTimeZone(windowRef: BrowserEnvironment = globalThis) {
  try {
    return normaliseTimeZone(windowRef.Intl?.DateTimeFormat?.().resolvedOptions?.().timeZone) ?? 'UTC';
  } catch {
    return 'UTC';
  }
}

function readManualTimeZone(windowRef: BrowserEnvironment = globalThis) {
  try {
    return normaliseTimeZone(windowRef.localStorage?.getItem('gulogulo.timezone'));
  } catch {
    return undefined;
  }
}

function writeManualTimeZone(windowRef: BrowserEnvironment, timeZone: string) {
  try {
    if (timeZone === 'auto' || !timeZone) {
      windowRef.localStorage?.removeItem('gulogulo.timezone');
    } else {
      windowRef.localStorage?.setItem('gulogulo.timezone', timeZone);
    }
  } catch {
    // Storage is an optional preference, never an authentication boundary.
  }
}

const DEFAULT_MAIL_REFRESH_INTERVAL_MINUTES = 5;

function readManualMailRefreshIntervalMinutes(windowRef: BrowserEnvironment = globalThis) {
  try {
    const stored = Number.parseInt(windowRef.localStorage?.getItem('gulogulo.mailRefreshIntervalMinutes') ?? '', 10);
    return Number.isInteger(stored) && stored >= 1 && stored <= 60 ? stored : DEFAULT_MAIL_REFRESH_INTERVAL_MINUTES;
  } catch {
    return DEFAULT_MAIL_REFRESH_INTERVAL_MINUTES;
  }
}

function writeManualMailRefreshIntervalMinutes(windowRef: BrowserEnvironment, minutes: number) {
  try {
    windowRef.localStorage?.setItem('gulogulo.mailRefreshIntervalMinutes', String(minutes));
  } catch {
    // Storage is an optional preference, never an authentication boundary.
  }
}

function formatDateTime(value: unknown, timeZone: string, locale = 'en') {
  const date = typeof value === 'number' || typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.valueOf())) {
    return 'Unknown date';
  }

  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function formatMessageTime(message: unknown, userTimeZone: string, locale = 'en') {
  const fields = record(message);
  const local = formatDateTime(fields.date, userTimeZone, locale);
  const senderTimeZone = normaliseTimeZone(fields.senderTimeZone);
  if (!senderTimeZone || senderTimeZone === userTimeZone) {
    return local;
  }

  return `${local} (${formatDateTime(fields.date, senderTimeZone, locale)})`;
}

function sanitiseUrl(value: unknown) {
  const candidate = asString(value).trim();
  try {
    const url = new URL(candidate, 'https://gulogulo.invalid');
    if (url.origin === 'https://gulogulo.invalid' && !candidate.startsWith('/')) {
      return undefined;
    }
    if (!SAFE_URL_PROTOCOLS.has(url.protocol)) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

function sanitiseMessageHtml(html: unknown, documentRef = globalThis.document) {
  if (!documentRef?.createElement) {
    return undefined;
  }

  const template = documentRef.createElement('template');
  // eslint-disable-next-line no-unsanitized/property -- parses into a detached, inert template; the walker below strips dangerous nodes/attributes before anything reaches the live DOM
  template.innerHTML = asString(html);
  const walker = documentRef.createTreeWalker(template.content, 1);
  const nodes = [];
  let current = walker.nextNode();
  while (current) {
    nodes.push(current);
    current = walker.nextNode();
  }

  for (const node of nodes) {
    if (node.nodeType !== 1) continue;
    const element = documentRef.defaultView?.Element;
    if (!element || !(node instanceof element)) continue;
    const name = asString(node.nodeName).toLowerCase();
    if (DANGEROUS_ELEMENTS.has(name)) {
      node.remove();
      continue;
    }

    for (const attribute of [...node.attributes]) {
      const attributeName = attribute.name.toLowerCase();
      if (attributeName.startsWith('on') || attributeName === 'style' || attributeName === 'srcdoc') {
        node.removeAttribute(attribute.name);
      }
    }

    for (const attributeName of ['href', 'src', 'cite', 'action']) {
      if (!node.hasAttribute(attributeName)) {
        continue;
      }
      const safeValue = sanitiseUrl(node.getAttribute(attributeName));
      if (!safeValue) {
        node.removeAttribute(attributeName);
      } else {
        node.setAttribute(attributeName, safeValue);
      }
    }

    if (name === 'a' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  }

  return template.content;
}

function buildWebConfig(documentRef = globalThis.document) {
  const body = documentRef?.body;
  return Object.freeze({
    ...DEFAULT_WEB_CONFIG,
    apiBase: asString(body?.dataset?.apiBase, DEFAULT_WEB_CONFIG.apiBase),
    eventsPath: asString(body?.dataset?.eventsPath, DEFAULT_WEB_CONFIG.eventsPath),
    calendarPath: asString(body?.dataset?.calendarPath, DEFAULT_WEB_CONFIG.calendarPath),
    contactsPath: asString(body?.dataset?.contactsPath, DEFAULT_WEB_CONFIG.contactsPath),
    caldavDiscoveryPath: asString(body?.dataset?.caldavDiscoveryPath, DEFAULT_WEB_CONFIG.caldavDiscoveryPath),
    carddavDiscoveryPath: asString(body?.dataset?.carddavDiscoveryPath, DEFAULT_WEB_CONFIG.carddavDiscoveryPath),
  });
}

function createApiClient({ fetchFn = globalThis.fetch, documentRef = globalThis.document, config = DEFAULT_WEB_CONFIG }: {
  fetchFn?: typeof fetch; documentRef?: Document; config?: WebConfig;
} = {}): ApiClient {
  const csrfElement = () => documentRef?.querySelector<HTMLMetaElement>('meta[name="csrf-token"]');
  const csrfToken = () => asString(csrfElement()?.content);
  const base = config.apiBase.replace(/\/$/, '');

  function setCsrfToken(value: unknown): boolean {
    const element = csrfElement();
    if (!element) return false;
    const token = asString(value);
    element.content = CSRF_TOKEN_PATTERN.test(token) ? token : '';
    return element.content.length > 0;
  }

  async function request(path: string, options: ApiOptions = {}): Promise<JsonRecord> {
    const method = asString(options.method, 'GET').toUpperCase();
    const headers = new Headers(options.headers ?? {});
    headers.set('accept', 'application/json');
    if (method !== 'GET' && method !== 'HEAD') {
      headers.set('content-type', 'application/json');
      const token = csrfToken();
      if (token) {
        headers.set('x-csrf-token', token);
      }
    }

    const response = await fetchFn(`${base}${path.startsWith('/') ? path : `/${path}`}`, {
      ...options,
      method,
      headers,
      credentials: 'include',
      body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
    });
    const contentType = response.headers?.get?.('content-type') ?? '';
    const payload = record(contentType.includes('json') ? await response.json() : undefined);
    if (!response.ok) {
      const details = record(payload.error);
      const error = new ApiError(asString(details.message, asString(payload.message, `Request failed with HTTP ${response.status}`)), response.status, asString(details.code));
      throw error;
    }
    const responseToken = payload?.csrfToken ?? response.headers?.get?.('x-csrf-token');
    if (responseToken !== undefined && responseToken !== null) setCsrfToken(responseToken);
    return payload;
  }

  return Object.freeze({ request, setCsrfToken });
}

function createEventStream({
  windowRef = globalThis,
  path = DEFAULT_WEB_CONFIG.eventsPath,
  onMail,
  onCalendar,
  onContacts,
  onState,
}: StreamOptions = {}) {
  const EventSourceRef = windowRef.EventSource;
  if (typeof EventSourceRef !== 'function') {
    onState?.('unsupported');
    return Object.freeze({ close() {} });
  }

  const source = new EventSourceRef(path, { withCredentials: true });
  source.addEventListener('open', () => onState?.('connected'));
  source.addEventListener('error', () => onState?.('error'));
  const metadataEvent = (callback: ((metadata: Metadata) => void) | undefined) => (event: Event) => {
    const metadata = parseRealtimeMetadata('data' in event ? event.data : undefined);
    if (!metadata) {
      onState?.('error');
      return;
    }
    callback?.(metadata);
  };
  source.addEventListener('mail.new', metadataEvent(onMail));
  source.addEventListener('calendar.changed', metadataEvent(onCalendar));
  source.addEventListener('contacts.changed', metadataEvent(onContacts));
  return Object.freeze({ close: () => source.close() });
}

function createWebApplication(documentRef = globalThis.document, windowRef: BrowserEnvironment = globalThis, injected: Partial<WebConfig> & { api?: ApiClient } = {}) {
  const config = { ...buildWebConfig(documentRef), ...injected };
  const api = injected.api ?? createApiClient({ fetchFn: windowRef.fetch?.bind(windowRef), documentRef, config });
  const state: ApplicationState = {
    authentication: 'checking',
    activeView: 'mail',
    activeFolder: 'inbox',
    messages: [],
    calendarEvents: [],
    contacts: [],
    selectedMessage: undefined,
    timeZone: readManualTimeZone(windowRef) ?? detectBrowserTimeZone(windowRef),
    account: undefined,
    eventStream: undefined,
    imapIdleAvailable: undefined,
    eventStreamConnected: false,
    mailAutoRefreshTimer: undefined,
  };

  function get(selector: '#login-submit' | '#logout-retry' | '#mfa-passkey-button' | '#calendar-discovery-button' | '#contacts-discovery-button'): HTMLButtonElement | null;
  function get(selector: '#login-password' | '#mfa-code' | '#mfa-use-recovery' | '#compose-to' | '#compose-subject'): HTMLInputElement | null;
  function get(selector: '#compose-dialog' | '#preferences-dialog' | '#about-dialog'): HTMLDialogElement | null;
  function get(selector: '#message-date'): HTMLTimeElement | null;
  function get(selector: '#mfa-otpauth'): HTMLAnchorElement | null;
  function get(selector: string): HTMLElement | null;
  function get(selector: string): HTMLElement | null { return documentRef.querySelector<HTMLElement>(selector); }
  function setText(selector: string, text: string) {
    const element = get(selector);
    if (element) element.textContent = text;
  }
  const status = get('#app-status');
  const listState = get('#list-state');
  const connectionState = get('#connection-state');

  function setLoginBusy(busy: boolean) {
    const form = get('#login-form');
    const submit = get('#login-submit');
    if (form) form.setAttribute('aria-busy', String(busy));
    if (submit) submit.disabled = busy;
  }

  function setLoginError(message = '') {
    const error = get('#login-error');
    if (!error) return;
    error.textContent = message;
    error.hidden = !message;
  }

  function setMfaError(message = '') {
    const error = get('#mfa-error');
    if (!error) return;
    error.textContent = message;
    error.hidden = !message;
  }

  /** Shows exactly one of the sign-in steps: the password form, the second-factor form, or the one-time recovery codes. */
  function showLoginStep(step: 'password' | 'mfa' | 'recovery') {
    const sections = { password: '#login-form', mfa: '#mfa-form', recovery: '#mfa-recovery' };
    for (const [name, selector] of Object.entries(sections)) {
      const section = get(selector);
      if (section) section.hidden = name !== step;
    }
  }

  function showMfa(challenge: JsonRecord) {
    state.mfa = { token: asString(challenge.mfaToken), pending: undefined };
    const factors = records(challenge.factors);
    const totp = factors.find((factor) => factor.type === 'totp' && !factor.satisfied);
    const passkey = factors.find((factor) => factor.type === 'webauthn' && !factor.satisfied);
    const password = get('#login-password');
    if (password) password.value = '';
    setMfaError('');
    setLoginBusy(false);
    showLoginStep('mfa');
    const { recoverable, recoveryOnly } = readRecoveryOptions(challenge);
    const recoveryRow = get('#mfa-recovery-row');
    if (recoveryRow) recoveryRow.hidden = !recoverable || recoveryOnly;
    // Not disabled: a disabled checkbox is left out of the form data, and the request would then send "totp".
    const useRecovery = get('#mfa-use-recovery');
    if (useRecovery) useRecovery.checked = recoveryOnly;
    setText('#mfa-code-label', recoveryOnly ? 'Recovery code' : 'Code');
    const code = get('#mfa-code');
    if (code) {
      code.value = '';
      code.inputMode = recoveryOnly ? 'text' : 'numeric';
    }
    const enroll = get('#mfa-enroll');
    if (enroll) enroll.hidden = true;
    const passkeyRow = get('#mfa-passkey');
    if (passkeyRow) passkeyRow.hidden = !passkey;
    const totpRow = get('#mfa-totp');
    if (totpRow) totpRow.hidden = !totp && !recoverable;
    if (passkey) {
      setText('#mfa-passkey-text', passkey.enrolled ? 'Use your security key or passkey to continue.' : 'Register a security key or passkey to continue.');
    }
    if (!totp) {
      get('#mfa-passkey-button')?.focus?.();
      return;
    }
    if (!totp.enrolled) void beginTotpEnrollment();
    get('#mfa-code')?.focus?.();
  }

  async function beginTotpEnrollment() {
    try {
      const payload = await api.request('/session/mfa/totp/enroll', { method: 'POST', body: { mfaToken: state.mfa?.token } });
      const totp = record(payload.totp);
      setText('#mfa-secret', asString(totp.secret));
      const link = get('#mfa-otpauth');
      if (link) link.href = asString(totp.otpauthUri, '#');
      const enrollment = get('#mfa-enroll');
      if (enrollment) enrollment.hidden = false;
    } catch {
      setMfaError('Two-step verification could not be set up. Try again.');
    }
  }

  async function submitMfa(event: Event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement)) return;
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }
    const data = new FormData(form);
    setMfaError('');
    try {
      const payload = await api.request('/session/mfa/verify', {
        method: 'POST',
        body: {
          mfaToken: state.mfa?.token,
          method: data.get('useRecovery') === 'on' ? 'recovery' : 'totp',
          code: asString(data.get('code')).trim(),
        },
      });
      await finishMfaStep(payload);
    } catch (error) {
      reportMfaFailure(error, 'Verification failed. Check the code and try again.');
    }
  }

  /** Handles the server answer of a second-factor step: another factor, the recovery codes, or the signed-in session. */
  async function finishMfaStep(payload: JsonRecord) {
    if (payload?.mfaRequired === true) {
      showMfa(payload);
      return;
    }
    const codes = Array.isArray(payload.recoveryCodes) ? payload.recoveryCodes.map((code: unknown) => asString(code)) : [];
    state.mfa = undefined;
    if (codes.length === 0) {
      await enterWorkspace(payload);
      return;
    }
    const list = get('#mfa-recovery-list');
    if (list) {
      list.replaceChildren(...codes.map((code) => {
        const item = documentRef.createElement('li');
        const text = documentRef.createElement('code');
        text.textContent = code;
        item.append(text);
        return item;
      }));
    }
    showLoginStep('recovery');
    state.mfa = { token: '', pending: payload };
    get('#mfa-recovery-continue')?.focus?.();
  }

  function reportMfaFailure(error: unknown, message: string) {
    if (errorDetails(error).code === 'MFA_CHALLENGE_INVALID') {
      state.mfa = undefined;
      showLogin({ message: 'Your sign-in expired. Sign in again.' });
      return;
    }
    setMfaError(errorDetails(error).status === 429 ? 'Too many attempts. Wait a moment and try again.' : message);
    get('#mfa-error')?.focus?.();
  }

  /** Security key step: asks the server for the ceremony, runs it with the standard credential API, and sends the result back. */
  async function submitPasskey() {
    const credentials = windowRef.navigator?.credentials;
    const token = state.mfa?.token;
    const button = get('#mfa-passkey-button');
    if (!credentials || !token) {
      setMfaError('This browser cannot use a security key. Use another browser or contact your administrator.');
      return;
    }
    setMfaError('');
    if (button) button.disabled = true;
    try {
      const started = await api.request('/session/mfa/webauthn/options', { method: 'POST', body: { mfaToken: token } });
      const ceremony = record(started.webauthn);
      const options = record(ceremony.options);
      const challenge = asString(options.challenge);
      let body: JsonRecord;
      if (ceremony.ceremony === 'registration') {
        const rp = record(options.rp);
        const user = record(options.user);
        const created = await credentials.create({
          publicKey: {
            challenge: base64UrlToBytes(challenge),
            rp: { id: asString(rp.id), name: asString(rp.name) },
            user: { id: base64UrlToBytes(user.id), name: asString(user.name), displayName: asString(user.displayName) },
            pubKeyCredParams: (Array.isArray(options.pubKeyCredParams) ? options.pubKeyCredParams : []).map((alg: unknown) => ({ type: 'public-key' as const, alg: Number(alg) })),
            timeout: Number(options.timeout) || 300_000,
            attestation: 'none',
            authenticatorSelection: { userVerification: record(options.authenticatorSelection).userVerification === 'required' ? 'required' : 'preferred' },
          },
        }) as PublicKeyCredential | null;
        if (!created) throw new DOMException('No credential was created.', 'NotAllowedError');
        const response = created.response as AuthenticatorAttestationResponse;
        body = {
          mfaToken: token,
          challenge,
          credentialId: bytesToBase64Url(created.rawId),
          clientDataJSON: bytesToBase64Url(response.clientDataJSON),
          authenticatorData: bytesToBase64Url(response.getAuthenticatorData()),
          credentialPublicKey: bytesToBase64Url(response.getPublicKey()),
          transports: (response.getTransports?.() ?? []).filter((transport) => ['usb', 'nfc', 'ble', 'internal', 'hybrid'].includes(transport)),
          label: 'Security key',
        };
      } else {
        const obtained = await credentials.get({
          publicKey: {
            challenge: base64UrlToBytes(challenge),
            rpId: asString(options.rpId),
            timeout: Number(options.timeout) || 300_000,
            userVerification: options.userVerification === 'required' ? 'required' : 'preferred',
            allowCredentials: records(options.allowCredentials).map((entry) => ({ type: 'public-key' as const, id: base64UrlToBytes(entry.id) })),
          },
        }) as PublicKeyCredential | null;
        if (!obtained) throw new DOMException('No credential was returned.', 'NotAllowedError');
        const response = obtained.response as AuthenticatorAssertionResponse;
        body = {
          mfaToken: token,
          challenge,
          credentialId: bytesToBase64Url(obtained.rawId),
          clientDataJSON: bytesToBase64Url(response.clientDataJSON),
          authenticatorData: bytesToBase64Url(response.authenticatorData),
          signature: bytesToBase64Url(response.signature),
        };
      }
      const payload = await api.request('/session/mfa/webauthn/complete', { method: 'POST', body });
      await finishMfaStep(payload);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        // The user closed the prompt or it timed out: nothing was granted, so the same button starts it again.
        setMfaError('The security key request was cancelled or timed out. Try again.');
        get('#mfa-error')?.focus?.();
      } else {
        reportMfaFailure(error, 'The security key could not be verified. Try again.');
      }
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function finishRecoveryStep() {
    const payload = state.mfa?.pending;
    state.mfa = undefined;
    get('#mfa-recovery-list')?.replaceChildren?.();
    if (payload) await enterWorkspace(payload);
  }

  function showLogin({ message = '', focus = true } = {}) {
    state.mfa = undefined;
    showLoginStep('password');
    state.authentication = 'signed-out';
    state.account = undefined;
    state.eventStream?.close();
    state.eventStream = undefined;
    state.imapIdleAvailable = undefined;
    state.eventStreamConnected = false;
    stopMailAutoRefresh();
    renderIdleNotice();
    api.setCsrfToken?.('');
    renderAuthenticationView(documentRef, false);
    setLoginBusy(false);
    setLoginError(message);
    const password = get('#login-password');
    if (password) password.value = '';
    if (focus) {
      const target = message ? get('#login-error') : get('#login-email');
      target?.focus?.();
    }
  }

  // The server did not confirm the logout. Hide private content, keep the CSRF token for the retry,
  // and do not claim that the session is closed.
  function showLogoutPending() {
    state.eventStream?.close();
    state.eventStream = undefined;
    stopMailAutoRefresh();
    const appShell = get('#app-shell');
    if (appShell) appShell.hidden = true;
    const loginShell = get('#login-shell');
    if (loginShell) loginShell.hidden = true;
    const pending = get('#logout-pending');
    if (pending) pending.hidden = false;
    if (documentRef.body) documentRef.body.dataset.authState = 'logout-pending';
    get('#logout-pending-error')?.focus?.();
  }

  function startEventStream() {
    if (state.eventStream) return;
    state.eventStream = createEventStream({
      windowRef,
      path: config.eventsPath,
      onState: setConnectionState,
      onMail: () => void loadFolder(state.activeFolder),
      onCalendar: () => {
        if (state.activeView === 'calendar') void loadCalendar();
        else announce('Calendar changed. Open Calendar to refresh the view.');
      },
      onContacts: () => {
        if (state.activeView === 'contacts') void loadContacts();
        else announce('Contacts changed. Open Contacts to refresh the view.');
      },
    });
  }

  async function enterWorkspace(payload: unknown, { focus = true } = {}) {
    const session = readAuthenticatedSession(payload);
    if (!session) throw new Error('The authentication response was incomplete.');
    api.setCsrfToken?.(session.csrfToken);
    state.authentication = 'signed-in';
    state.account = session.user;
    setText('#account-label', session.user.email);
    setText('#account-name', session.user.email);
    setLoginError('');
    setLoginBusy(false);
    renderAuthenticationView(documentRef, true);
    startEventStream();
    void checkImapIdleAvailability();
    await loadFolder('inbox');
    if (focus) get('#main-content')?.focus?.();
  }

  function announce(message: string, tone = 'info') {
    if (!status) return;
    status.textContent = message;
    status.dataset.tone = tone;
    status.hidden = !message;
  }

  function setConnectionState(value: StreamState) {
    const connected = value === 'connected' && state.authentication === 'signed-in';
    if (connected !== state.eventStreamConnected) {
      state.eventStreamConnected = connected;
      // Skip until the IMAP IDLE probe has answered; it applies the timer itself.
      if (state.imapIdleAvailable !== undefined) applyMailAutoRefresh();
      // The server does not replay events missed while the stream was closed.
      if (connected && state.imapIdleAvailable !== undefined) void loadFolder(state.activeFolder);
    }
    if (!connectionState) return;
    const labels = { connected: 'Live updates connected', error: 'Live updates unavailable', unsupported: 'Live updates unavailable' };
    connectionState.textContent = labels[value] ?? 'Connecting…';
    connectionState.dataset.state = value;
  }

  function renderIdleNotice() {
    const notice = get('#idle-notice');
    if (notice) notice.hidden = state.imapIdleAvailable !== false;
  }

  function stopMailAutoRefresh() {
    if (state.mailAutoRefreshTimer !== undefined) {
      windowRef.clearInterval(state.mailAutoRefreshTimer);
      state.mailAutoRefreshTimer = undefined;
    }
  }

  function applyMailAutoRefresh() {
    stopMailAutoRefresh();
    // Polling stops only when IMAP IDLE works AND the browser event stream is
    // open. An IDLE capability alone does not prove that events reach the browser.
    if (state.imapIdleAvailable === true && state.eventStreamConnected) return;
    if (state.imapIdleAvailable === undefined) return;
    const minutes = readManualMailRefreshIntervalMinutes(windowRef);
    state.mailAutoRefreshTimer = windowRef.setInterval(() => void loadFolder(state.activeFolder), minutes * 60_000);
  }

  async function checkImapIdleAvailability() {
    try {
      const payload = await api.request('/mail/idle-status');
      state.imapIdleAvailable = payload?.imapIdleAvailable === true;
    } catch {
      // Unknown is treated the same as unavailable: manual refresh always
      // works, so failing to learn the real IMAP IDLE capability should
      // never leave the mailbox looking live when it might not be.
      state.imapIdleAvailable = false;
    }
    renderIdleNotice();
    applyMailAutoRefresh();
  }

  function renderTimeZone() {
    const readout = get('#timezone-readout');
    if (readout) readout.textContent = state.timeZone;
    const help = get('#timezone-help');
    if (help) help.textContent = `Times are shown in ${state.timeZone}. The sender's local equivalent is shown in parentheses when it differs.`;
  }

  function renderDiscoveryStatus(view: 'calendar' | 'contacts', discovery: unknown, { checked = true, error = false } = {}) {
    const service = view === 'calendar' ? 'CalDAV' : 'CardDAV';
    const status = get(`#${view}-discovery-status`);
    const manual = get(`#${view}-manual-status`);
    if (!status || !manual || !checked) return;

    status.dataset.state = error ? 'error' : 'pending';
    if (error) {
      status.textContent = `Automatic ${service} discovery is unavailable right now.`;
      manual.dataset.configState = 'manual-fallback';
      manual.textContent = 'Manual configuration remains the fallback; this browser shell does not collect DAV credentials.';
      return;
    }

    const result = readDiscoveryService(discovery, DISCOVERY_SERVICES[view]);
    if (result === 'available') {
      status.dataset.state = 'ready';
      status.textContent = `Automatic ${service} discovery is available.`;
    } else if (result === 'unavailable') {
      status.dataset.state = 'error';
      status.textContent = `Automatic ${service} discovery is unavailable: the server does not offer ${service}.`;
    } else {
      status.dataset.state = 'error';
      status.textContent = `Automatic ${service} discovery returned an invalid response.`;
    }
    manual.dataset.configState = 'manual-fallback';
    manual.textContent = 'Manual configuration remains available through the authenticated server API; credentials stay server-side.';
  }

  function renderCalendarEvents(events: unknown = []) {
    const list = get('#calendar-list');
    const listState = get('#calendar-list-state');
    if (!list || !listState) return;
    list.replaceChildren();
    listState.dataset.tone = '';
    const safeEvents = records(events);
    if (!safeEvents.length) {
      listState.textContent = 'No calendar events were returned by the server.';
      return;
    }
    listState.textContent = `${safeEvents.length} event${safeEvents.length === 1 ? '' : 's'}`;
    for (const event of safeEvents) {
      const item = documentRef.createElement('li');
      item.className = 'module-list-item';
      const title = documentRef.createElement('strong');
      title.textContent = asString(event.summary ?? event.title, 'Untitled event');
      item.append(title);
      const start = asString(event.start ?? event.startDate);
      if (start) {
        const time = documentRef.createElement('time');
        time.dateTime = start;
        time.textContent = formatDateTime(start, state.timeZone, config.locale);
        item.append(time);
      }
      const location = asString(event.location);
      if (location) {
        const details = documentRef.createElement('span');
        details.textContent = location;
        item.append(details);
      }
      list.append(item);
    }
  }

  function renderContacts(contacts: unknown = []) {
    const list = get('#contacts-list');
    const listState = get('#contacts-list-state');
    if (!list || !listState) return;
    list.replaceChildren();
    listState.dataset.tone = '';
    const safeContacts = records(contacts);
    if (!safeContacts.length) {
      listState.textContent = 'No contacts were returned by the server.';
      return;
    }
    listState.textContent = `${safeContacts.length} contact${safeContacts.length === 1 ? '' : 's'}`;
    for (const contact of safeContacts) {
      const item = documentRef.createElement('li');
      item.className = 'module-list-item';
      const name = documentRef.createElement('strong');
      name.textContent = asString(contact.displayName ?? contact.name, 'Unnamed contact');
      item.append(name);
      const email = asString(contact.email ?? contact.emailAddress);
      if (email) {
        const details = documentRef.createElement('span');
        details.textContent = email;
        item.append(details);
      }
      const organization = asString(contact.organization ?? contact.organizationName);
      if (organization) {
        const details = documentRef.createElement('span');
        details.textContent = organization;
        item.append(details);
      }
      list.append(item);
    }
  }

  function renderMessages() {
    const list = get('#message-list');
    if (!list) return;
    list.replaceChildren();
    if (!state.messages.length) {
      if (listState) listState.textContent = 'No messages in this folder.';
      return;
    }
    if (listState) listState.textContent = `${state.messages.length} message${state.messages.length === 1 ? '' : 's'}`;

    for (const message of state.messages) {
      const item = documentRef.createElement('li');
      item.className = 'message-list-item';
      const button = documentRef.createElement('button');
      button.type = 'button';
      button.className = message.id === state.selectedMessage?.id ? 'is-selected' : '';
      if (message.unread) button.classList.add('is-unread');
      button.dataset.messageId = asString(message.id);
      const sender = documentRef.createElement('span');
      sender.className = 'message-sender';
      sender.textContent = asString(message.from, 'Unknown sender');
      const date = documentRef.createElement('time');
      date.className = 'message-list-date';
      date.dateTime = asString(message.date);
      date.textContent = formatMessageTime(message, state.timeZone, config.locale);
      const subject = documentRef.createElement('span');
      subject.className = 'message-subject';
      subject.textContent = asString(message.subject, '(No subject)');
      const preview = documentRef.createElement('span');
      preview.className = 'message-preview';
      preview.textContent = asString(message.preview);
      button.append(sender, date, subject, preview);
      button.addEventListener('click', () => void selectMessage(message));
      item.append(button);
      list.append(item);
    }
  }

  function renderMessage(message: MailMessage | undefined) {
    const empty = get('#message-empty');
    const content = get('#message-content');
    if (!message) {
      if (empty) empty.hidden = false;
      if (content) content.hidden = true;
      return;
    }
    if (empty) empty.hidden = true;
    if (content) content.hidden = false;
    setText('#message-folder-label', asString(record(FOLDER_LABELS)[state.activeFolder], 'Mail') ?? 'Mail');
    setText('#message-subject', asString(message.subject, '(No subject)'));
    setText('#message-from', asString(message.from, 'Unknown sender'));
    setText('#message-to', asString(message.to, 'Unknown recipient'));
    const date = get('#message-date');
    if (date) {
      date.dateTime = asString(message.date);
      date.textContent = formatMessageTime(message, state.timeZone, config.locale);
    }
    const body = get('#message-body');
    if (!body) return;
    body.replaceChildren();
    const safeFragment = asString(message.html) ? sanitiseMessageHtml(message.html, documentRef) : undefined;
    if (safeFragment) {
      body.append(safeFragment);
    } else {
      const text = documentRef.createElement('p');
      text.textContent = asString(message.text, 'This message has no displayable body.');
      body.append(text);
    }
    renderAttachments(message.attachments);
  }

  function renderAttachments(attachments: unknown = []) {
    const section = get('#attachment-section');
    const list = get('#attachment-list');
    if (!section || !list) return;
    list.replaceChildren();
    const safeAttachments = records(attachments);
    section.hidden = safeAttachments.length === 0;
    for (const attachment of safeAttachments) {
      const item = documentRef.createElement('li');
      const link = documentRef.createElement('a');
      const url = sanitiseUrl(attachment.downloadUrl);
      if (!url) continue;
      link.href = url;
      link.textContent = `${asString(attachment.name, 'Attachment')} (${asString(attachment.contentType, 'file')})`;
      link.setAttribute('download', '');
      item.append(link);
      list.append(item);
    }
  }

  async function loadFolder(folder = state.activeFolder, query = '') {
    state.activeFolder = folder;
    for (const button of documentRef.querySelectorAll<HTMLElement>('[data-folder]')) {
      const active = button.dataset.folder === folder;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    setText('#active-folder-label', asString(record(FOLDER_LABELS)[folder], 'Mail') ?? 'Mail');
    if (listState) listState.textContent = 'Loading messages…';
    try {
      const params = new URLSearchParams({ folder });
      if (query) params.set('q', query);
      const payload = await api.request(`/mail/messages?${params.toString()}`);
      state.messages = mailMessages(payload.messages);
      renderMessages();
      announce('Messages updated.');
    } catch (error) {
      state.messages = [];
      renderMessages();
      if (listState) {
        listState.textContent = 'Messages could not be loaded.';
        listState.dataset.tone = 'error';
      }
      announce(asString(errorDetails(error).message, 'Messages could not be loaded.'), 'error');
    }
  }

  async function loadCalendar() {
    const listState = get('#calendar-list-state');
    if (listState) {
      listState.dataset.tone = '';
      listState.textContent = 'Loading calendar events…';
    }
    try {
      const payload = await api.request(config.calendarPath);
      state.calendarEvents = records(payload.events);
      renderCalendarEvents(state.calendarEvents);
      announce('Calendar updated.');
    } catch (error) {
      state.calendarEvents = [];
      renderCalendarEvents(state.calendarEvents);
      if (listState) {
        listState.textContent = 'Calendar events could not be loaded.';
        listState.dataset.tone = 'error';
      }
      announce(asString(errorDetails(error).message, 'Calendar events could not be loaded.'), 'error');
    }
  }

  async function loadContacts() {
    const listState = get('#contacts-list-state');
    if (listState) {
      listState.dataset.tone = '';
      listState.textContent = 'Loading contacts…';
    }
    try {
      const payload = await api.request(config.contactsPath);
      state.contacts = records(payload.contacts);
      renderContacts(state.contacts);
      announce('Contacts updated.');
    } catch (error) {
      state.contacts = [];
      renderContacts(state.contacts);
      if (listState) {
        listState.textContent = 'Contacts could not be loaded.';
        listState.dataset.tone = 'error';
      }
      announce(asString(errorDetails(error).message, 'Contacts could not be loaded.'), 'error');
    }
  }

  async function checkDiscovery(view: 'calendar' | 'contacts') {
    const pathKey = DISCOVERY_PATHS[view];
    if (!pathKey) return;
    const status = get(`#${view}-discovery-status`);
    const button = get(`#${view}-discovery-button`);
    if (status) {
      status.dataset.state = 'pending';
      status.textContent = `Checking automatic ${view === 'calendar' ? 'CalDAV' : 'CardDAV'} discovery…`;
    }
    if (button instanceof HTMLButtonElement) button.disabled = true;
    try {
      const payload = await api.request(config[pathKey]);
      renderDiscoveryStatus(view, payload, { checked: true });
    } catch {
      renderDiscoveryStatus(view, undefined, { checked: true, error: true });
    } finally {
      if (button instanceof HTMLButtonElement) button.disabled = false;
    }
  }

  async function setView(view = 'mail') {
    const nextView = Object.hasOwn(VIEW_LABELS, view) ? view : 'mail';
    state.activeView = nextView;
    for (const button of documentRef.querySelectorAll<HTMLElement>('[data-view]')) {
      const active = button.dataset.view === nextView;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    for (const panel of documentRef.querySelectorAll<HTMLElement>('[data-view-panel]')) {
      const active = panel.dataset.viewPanel === nextView;
      panel.hidden = !active;
      panel.setAttribute('aria-hidden', String(!active));
    }
    if (nextView === 'mail') await loadFolder(state.activeFolder);
    if (nextView === 'calendar') await loadCalendar();
    if (nextView === 'contacts') await loadContacts();
  }

  async function selectMessage(message: MailMessage) {
    state.selectedMessage = message;
    renderMessages();
    renderMessage(message);
    try {
      const payload = await api.request(`/mail/messages/${encodeURIComponent(message.id)}`);
      state.selectedMessage = mailMessages([payload.message])[0] ?? message;
      renderMessage(state.selectedMessage);
    } catch {
      // The list preview remains available when the detail request is unavailable.
    }
  }

  async function submitCompose(event: Event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement)) return;
    const data = new FormData(form);
    try {
      await api.request('/mail/send', {
        method: 'POST',
        body: { to: data.get('to'), subject: data.get('subject'), text: data.get('body') },
      });
      form.reset();
      get('#compose-dialog')?.close();
      announce('Message accepted for delivery.', 'success');
    } catch (error) {
      announce(asString(errorDetails(error).message, 'Message could not be sent.'), 'error');
    }
  }

  async function submitPreferences(event: Event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement)) return;
    const data = new FormData(form);
    const selectedTimeZone = asString(data.get('timezone'), 'auto');
    const nextTimeZone = selectedTimeZone === 'auto' ? detectBrowserTimeZone(windowRef) : normaliseTimeZone(selectedTimeZone);
    if (!nextTimeZone) {
      announce('Choose a valid timezone.', 'error');
      return;
    }
    state.timeZone = nextTimeZone;
    writeManualTimeZone(windowRef, selectedTimeZone);
    renderTimeZone();
    renderMessages();
    if (state.selectedMessage) renderMessage(state.selectedMessage);
    const requestedMinutes = Number.parseInt(asString(data.get('mailRefreshIntervalMinutes')), 10);
    const mailRefreshIntervalMinutes = Number.isInteger(requestedMinutes) && requestedMinutes >= 1 && requestedMinutes <= 60
      ? requestedMinutes
      : DEFAULT_MAIL_REFRESH_INTERVAL_MINUTES;
    writeManualMailRefreshIntervalMinutes(windowRef, mailRefreshIntervalMinutes);
    applyMailAutoRefresh();
    try {
      await api.request('/preferences', {
        method: 'POST',
        body: {
          timeZone: selectedTimeZone,
          signature: data.get('signature'),
          vacationEnabled: data.get('vacationEnabled') === 'on',
          vacationMessage: data.get('vacationMessage'),
          mailRefreshIntervalMinutes,
        },
      });
      get('#preferences-dialog')?.close();
      announce('Preferences saved.', 'success');
    } catch (error) {
      announce(asString(errorDetails(error).message, 'Preferences could not be saved.'), 'error');
    }
  }

  async function submitLogin(event: Event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement)) return;
    if (!form.checkValidity()) {
      form.reportValidity();
      return;
    }
    const data = new FormData(form);
    setLoginError('');
    setLoginBusy(true);
    try {
      const payload = await api.request('/session/login', {
        method: 'POST',
        body: {
          email: asString(data.get('email')).trim(),
          password: asString(data.get('password')),
          rememberMe: data.get('rememberMe') === 'on',
        },
      });
      if (payload?.mfaRequired === true) {
        form.reset();
        showMfa(payload);
        return;
      }
      await enterWorkspace(payload);
      form.reset();
    } catch (error) {
      const message = errorDetails(error).status === 429
        ? 'Sign-in is temporarily unavailable. Wait a moment and try again.'
        : 'Sign-in failed. Check your details and try again.';
      showLogin({ message });
    }
  }

  async function loadSystemInfo() {
    // /healthz is public and deliberately safe (see doc/observability.md):
    // no credential, token, path, or mailbox content ever appears in it, so
    // this is fetched directly rather than through api.request (which
    // targets /api and adds a CSRF token this unauthenticated endpoint does
    // not need).
    try {
      const response = await windowRef.fetch('/healthz', { headers: { accept: 'application/json' } });
      const payload = record(await response.json());
      const runtimeLabel = payload.runtime === 'bun' ? 'Bun' : 'Node.js';
      const runtimeVersion = asString(payload.runtime_version);
      const runtimeText = runtimeVersion ? `${runtimeLabel} ${runtimeVersion}` : runtimeLabel;
      const badge = get('#runtime-badge-label');
      if (badge) badge.textContent = runtimeLabel;
      const version = get('#about-version');
      if (version) version.textContent = asString(payload.version, '—');
      const build = get('#about-build');
      if (build) build.textContent = asString(payload.build_digest, '—');
      const runtime = get('#about-runtime');
      if (runtime) runtime.textContent = runtimeText;
    } catch {
      // Best-effort only: an unreachable /healthz never blocks the rest of
      // the app, it just leaves the badge/dialog at their placeholder text.
    }
  }

  function bindEvents() {
    get('#login-form')?.addEventListener('submit', (event) => void submitLogin(event));
    get('#mfa-form')?.addEventListener('submit', (event) => void submitMfa(event));
    get('#mfa-passkey-button')?.addEventListener('click', () => void submitPasskey());
    get('#mfa-cancel')?.addEventListener('click', () => showLogin());
    get('#mfa-recovery-continue')?.addEventListener('click', () => void finishRecoveryStep());
    get('#compose-button')?.addEventListener('click', () => get('#compose-dialog')?.showModal());
    get('#preferences-button')?.addEventListener('click', () => get('#preferences-dialog')?.showModal());
    get('#about-button')?.addEventListener('click', () => get('#about-dialog')?.showModal());
    get('#compose-form')?.addEventListener('submit', (event) => void submitCompose(event));
    get('#preferences-form')?.addEventListener('submit', (event) => void submitPreferences(event));
    const signOut = () => void (async () => {
      const retry = get('#logout-retry');
      if (retry) retry.disabled = true;
      const confirmed = await requestLogout(api);
      if (retry) retry.disabled = false;
      if (confirmed) showLogin();
      else showLogoutPending();
    })();
    get('#logout-button')?.addEventListener('click', signOut);
    get('#logout-retry')?.addEventListener('click', signOut);
    get('#search-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      if (event.currentTarget instanceof HTMLFormElement) void loadFolder(state.activeFolder, asString(new FormData(event.currentTarget).get('query')).trim());
    });
    for (const button of documentRef.querySelectorAll<HTMLElement>('[data-folder]')) {
      button.addEventListener('click', () => void loadFolder(button.dataset.folder));
    }
    for (const button of documentRef.querySelectorAll<HTMLElement>('[data-view]')) {
      button.addEventListener('click', () => void setView(button.dataset.view));
    }
    get('#calendar-refresh-button')?.addEventListener('click', () => void loadCalendar());
    get('#contacts-refresh-button')?.addEventListener('click', () => void loadContacts());
    get('#calendar-discovery-button')?.addEventListener('click', () => void checkDiscovery('calendar'));
    get('#contacts-discovery-button')?.addEventListener('click', () => void checkDiscovery('contacts'));
    get('#navigation-toggle')?.addEventListener('click', (event) => {
      const navigation = get('#navigation');
      if (!navigation) return;
      const open = navigation.classList.toggle('is-open');
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.setAttribute('aria-expanded', String(open));
    });
    for (const button of documentRef.querySelectorAll<HTMLElement>('[data-close-dialog]')) {
      button.addEventListener('click', () => documentRef.querySelector<HTMLDialogElement>(`#${button.dataset.closeDialog}`)?.close());
    }
    get('#reply-button')?.addEventListener('click', () => {
      const dialog = get('#compose-dialog');
      const message = state.selectedMessage;
      if (!dialog || !message) return;
      const recipient = get('#compose-to');
      if (recipient) recipient.value = asString(message.from);
      const subject = get('#compose-subject');
      if (subject) subject.value = `Re: ${asString(message.subject, '')}`.trim();
      dialog.showModal();
    });
    get('#archive-button')?.addEventListener('click', () => void (async () => {
      if (!state.selectedMessage) return;
      try {
        await api.request(`/mail/messages/${encodeURIComponent(state.selectedMessage.id)}/archive`, { method: 'POST', body: {} });
        await loadFolder(state.activeFolder);
        renderMessage(undefined);
        announce('Message archived.', 'success');
      } catch (error) {
        announce(asString(errorDetails(error).message, 'Message could not be archived.'), 'error');
      }
    })());
  }

  async function start() {
    renderTimeZone();
    bindEvents();
    void loadSystemInfo();
    setLoginBusy(true);
    documentRef.body.dataset.authState = 'checking';
    try {
      const payload = await api.request('/session');
      await enterWorkspace(payload, { focus: false });
    } catch {
      // A missing or invalid server-side session returns to the credential form.
      showLogin({ focus: false });
    }
    return Object.freeze({ state, loadFolder, loadCalendar, loadContacts, setView, selectMessage, showLogin, close: () => state.eventStream?.close() });
  }

  return Object.freeze({ state, start, loadFolder, loadCalendar, loadContacts, setView, selectMessage, sanitiseMessageHtml });
}

export {
  buildWebConfig,
  createApiClient,
  createEventStream,
  createWebApplication,
  detectBrowserTimeZone,
  formatDateTime,
  formatMessageTime,
  normaliseTimeZone,
  parseRealtimeMetadata,
  readAuthenticatedSession,
  readDiscoveryService,
  readRecoveryOptions,
  renderAuthenticationView,
  requestLogout,
  sanitiseMessageHtml,
};

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const application = createWebApplication(document, window);
  void application.start();
}
