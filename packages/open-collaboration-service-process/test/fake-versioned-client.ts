// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import { Deferred } from 'open-collaboration-protocol';
import { applyTextChanges } from 'open-collaboration-yjs';
import type { MessageConnection } from 'vscode-jsonrpc';
import {
    ApplyEditParams, ApplyEditRequest, ApplyEditResult, CloseTextDocument, DidChangeTextDocument, DidChangeTextSelection, DocumentBuffer,
    GetBufferRequest, OpenTextDocument, TextDocumentInsert
} from '../src/messages.js';

/**
 * A native client that follows the rules of `document/applyEdit`: it handles requests in the order
 * it received them, applies an edit only to the version it addresses, back to front, and reports
 * it as one `document/didChange` before it answers.
 */
export class FakeVersionedClient {

    version = 0;
    openId = 1;
    readonly edits: ApplyEditParams[] = [];
    /** Runs once, after the next edit has arrived and before the client looks at it */
    beforeApply?: () => void;
    /** The next edit is never answered */
    dropNextEdit = false;
    /** How many of the next `document/getBuffer` requests fail */
    failGetBuffer = 0;
    /**
     * Runs once, after the client read its buffer for the next `document/getBuffer` and before it
     * answers. Changes made here break the protocol: the answer is older than their `document/didChange`.
     */
    afterReadBuffer?: () => void;
    /** While set, the client handles no request, like an IntelliJ EDT blocked by a modal dialog */
    gate?: Deferred<void>;
    open = true;
    /** Requests are handled one after the other, in the order they arrived */
    private queue: Promise<unknown> = Promise.resolve();

    /** Errors answered to the `document/*` requests this client sent */
    readonly requestErrors: Error[] = [];

    constructor(readonly connection: MessageConnection, readonly path: string, public text: string) {
        connection.onRequest(ApplyEditRequest, params => this.enqueue(() => this.applyEdit(params)));
        connection.onRequest(GetBufferRequest, params => this.enqueue(() => this.getBuffer(params)));
    }

    /** Opens the document with the service process */
    sendOpen(): void {
        this.send(this.connection.sendRequest(OpenTextDocument, { path: this.path, text: this.text, version: this.version, openId: this.openId }));
    }

    /** Opens the document anew, with a new counter that starts at `version` */
    reopen(version = 0): void {
        this.open = true;
        this.openId++;
        this.version = version;
        this.sendOpen();
    }

    close(): void {
        this.open = false;
        this.send(this.connection.sendRequest(CloseTextDocument, { path: this.path }));
    }

    private isOpen(params: { path: string, openId: number }): boolean {
        return this.open && params.path === this.path && params.openId === this.openId;
    }

    /** The user changes the buffer */
    type(start: number, end: number, text: string, versionStep = 1): void {
        this.change([{ startOffset: start, endOffset: end, text }], versionStep);
    }

    selectAt(offset: number, version = this.version): void {
        this.send(this.connection.sendRequest(DidChangeTextSelection, { path: this.path, version, selections: [{ start: offset, end: offset, isReversed: false }] }));
    }

    private getBuffer(params: { path: string, openId: number }): DocumentBuffer | null {
        if (this.failGetBuffer > 0) {
            this.failGetBuffer--;
            throw new Error('The client failed to read its buffer');
        }
        const buffer = this.isOpen(params) ? { text: this.text, version: this.version } : null;
        const afterReadBuffer = this.afterReadBuffer;
        this.afterReadBuffer = undefined;
        afterReadBuffer?.();
        return buffer;
    }

    private applyEdit(params: ApplyEditParams): ApplyEditResult | Promise<never> {
        this.edits.push(params);
        if (this.dropNextEdit) {
            this.dropNextEdit = false;
            return new Promise<never>(() => {});
        }
        const beforeApply = this.beforeApply;
        this.beforeApply = undefined;
        beforeApply?.();
        if (!this.isOpen(params)) {
            return { result: 'notOpen' };
        }
        if (params.baseVersion !== this.version) {
            return { result: 'outdated' };
        }
        this.change(params.changes);
        return { result: 'applied' };
    }

    private change(changes: TextDocumentInsert[], versionStep = 1): void {
        this.text = applyTextChanges(this.text, changes.map(change => ({
            start: change.startOffset,
            end: change.endOffset ?? change.startOffset,
            text: change.text
        })));
        this.version += versionStep;
        this.send(this.connection.sendRequest(DidChangeTextDocument, { path: this.path, version: this.version, changes }));
    }

    /**
     * Like a real client, does not wait for the answer before it sends the next message: the
     * service process handles them in the order they were sent.
     */
    private send(request: Promise<void>): void {
        request.catch(error => this.requestErrors.push(error));
    }

    private enqueue<T>(handle: () => T | Promise<T>): Promise<T> {
        const result = this.queue.then(async () => {
            await this.gate?.promise;
            return handle();
        });
        // A dropped request must not hold up the ones behind it
        this.queue = Promise.race([result, new Promise(resolve => setTimeout(resolve, 0))]).catch(() => undefined);
        return result;
    }
}
