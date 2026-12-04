// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import { MessageConnection } from 'vscode-jsonrpc';
import { InternalError } from './messages.js';

/**
 * Reports an error to the client with an `error` notification. The service process must not log:
 * stdout is the channel to the client.
 */
export function sendError(connection: MessageConnection, error: unknown): void {
    const { message, stack } = error instanceof Error ? error : { message: String(error), stack: undefined };
    connection.sendNotification(InternalError, { message, stack }).catch(() => {
        // The connection to the client is gone, there is no one left to report to
    });
}

/**
 * Wraps a handler whose caller has no way to carry an error back, and reports its errors to the
 * client instead (see {@link sendError}). That is the case for notification handlers:
 * - vscode-jsonrpc hands a thrown error to the connection's logger, a no-op here, and does not catch
 *   a rejected promise at all.
 * - the OCP connection calls notification and broadcast handlers without awaiting them.
 *
 * An unhandled rejection would terminate the whole service process.
 */
export function reportErrors<P extends unknown[]>(connection: MessageConnection, handler: (...params: P) => unknown): (...params: P) => void {
    return (...params) => {
        try {
            Promise.resolve(handler(...params)).catch(error => sendError(connection, error));
        } catch (error) {
            sendError(connection, error);
        }
    };
}
