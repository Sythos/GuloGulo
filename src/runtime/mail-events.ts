// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

// Server-Sent Events stream for `/api/events`. One stream opens one IMAP IDLE
// connection that uses the signed-in user's own mail login, so a stream can
// only ever see the mailbox of the session that opened it. The stream carries
// metadata only (event name, mailbox, sequence); it never carries message
// content. The caller owns authentication; this module owns the stream life.

import type { ServerResponse } from 'node:http';

import type { ImapClient } from '../core/mail/imap-client.ts';

/** The server ends a stream after this time. The browser reconnects and gets a fresh IMAP connection. */
export const MAIL_EVENT_STREAM_MAX_LIFETIME_MS = 10 * 60_000;
export const MAIL_EVENT_HEARTBEAT_MS = 25_000;
const MAILBOX = 'INBOX';

export interface MailEventStreamOptions {
  readonly response: ServerResponse;
  readonly createImapClient: () => ImapClient;
  readonly mailAddress: string;
  readonly password: string;
  /** Cancels a stream that is still starting and ends an open one. */
  readonly signal: AbortSignal;
  /** False when the session is no longer signed in. The stream then does not open. */
  readonly isActive: () => boolean;
  readonly heartbeatMs?: number;
  readonly maxLifetimeMs?: number;
  readonly logger?: { readonly warn?: (event: string, details?: Record<string, unknown>) => void };
}

export interface MailEventStream {
  /** Cancels the startup or ends the open stream. Safe to call more than once. */
  readonly close: () => void;
}

/**
 * Opens the IMAP IDLE watch first. Rejects when the watch cannot start or the
 * stream is cancelled, before any byte is written, so the caller can answer
 * with a normal error status. The stream ends when the IMAP connection is
 * lost, so the browser polls again and reconnects.
 */
export async function openMailEventStream(options: MailEventStreamOptions): Promise<void> {
  const { response, mailAddress, password, signal } = options;
  const client = options.createImapClient();
  const timers: { heartbeat?: ReturnType<typeof setInterval>; lifetime?: ReturnType<typeof setTimeout> } = {};
  let idleSession: { readonly stop: () => Promise<void> } | undefined;
  let sequence = 0;
  let opened = false;
  let closed = false;
  let watchLost = false;

  function write(chunk: string): void {
    if (!opened || closed || response.writableEnded || response.destroyed) return;
    // Heartbeats and events both pass here, so an expired session ends the stream.
    if (!options.isActive()) {
      close();
      return;
    }
    response.write(chunk);
  }

  function close(): void {
    if (closed) return;
    closed = true;
    clearInterval(timers.heartbeat);
    clearTimeout(timers.lifetime);
    const session = idleSession;
    void (async () => {
      try {
        await session?.stop();
        await client.logout();
      } catch {
        client.close();
      }
    })();
    if (!response.writableEnded) response.end();
  }

  function assertActive(): void {
    if (signal.aborted || watchLost || !options.isActive()) throw new Error('mail event stream was cancelled');
  }

  async function start(): Promise<void> {
    try {
      assertActive();
      await client.connect();
      assertActive();
      await client.login(mailAddress, password);
      assertActive();
      await client.select(MAILBOX);
      assertActive();
      idleSession = await client.idle((event) => {
        if (event.kind !== 'exists') return;
        sequence += 1;
        const data = JSON.stringify({ eventType: 'mail.new', source: 'imap-idle', mailbox: MAILBOX, sequence, eventId: `mail-${sequence}` });
        write(`id: ${sequence}\nevent: mail.new\ndata: ${data}\n\n`);
      }, () => {
        watchLost = true;
        if (opened) close();
      });
      assertActive();
    } catch (error) {
      client.close();
      throw error;
    }

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    opened = true;
    write('retry: 5000\n\n');
    timers.heartbeat = setInterval(() => write(': keep-alive\n\n'), options.heartbeatMs ?? MAIL_EVENT_HEARTBEAT_MS);
    timers.heartbeat.unref?.();
    timers.lifetime = setTimeout(close, options.maxLifetimeMs ?? MAIL_EVENT_STREAM_MAX_LIFETIME_MS);
    timers.lifetime.unref?.();
  }

  // An IMAP step can take many seconds, so a cancellation does not wait for it.
  const cancelled = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      if (opened) { close(); return; }
      client.close();
      reject(new Error('mail event stream was cancelled'));
    }, { once: true });
  });
  await Promise.race([start(), cancelled]);
}

/** Tracks starting and open streams per session so logout can close every one of them. */
export function createMailEventRegistry() {
  const streams = new Map<string, Set<MailEventStream>>();
  return Object.freeze({
    add(sessionId: string, stream: MailEventStream): void {
      const set = streams.get(sessionId) ?? new Set<MailEventStream>();
      set.add(stream);
      streams.set(sessionId, set);
    },
    remove(sessionId: string, stream: MailEventStream): void {
      const set = streams.get(sessionId);
      if (set === undefined) return;
      set.delete(stream);
      if (set.size === 0) streams.delete(sessionId);
    },
    closeSession(sessionId: string): void {
      const set = streams.get(sessionId);
      streams.delete(sessionId);
      if (set !== undefined) for (const stream of set) stream.close();
    },
    closeAll(): void {
      for (const sessionId of [...streams.keys()]) this.closeSession(sessionId);
    },
    size(): number {
      let total = 0;
      for (const set of streams.values()) total += set.size;
      return total;
    },
  });
}

export type MailEventRegistry = ReturnType<typeof createMailEventRegistry>;
