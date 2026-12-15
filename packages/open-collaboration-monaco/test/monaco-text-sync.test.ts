// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import { afterEach, describe, expect, test } from 'vitest';
import type * as monaco from 'monaco-editor';
import * as Y from 'yjs';
import { equalsIgnoringLineEndings, MonacoModelSync } from '../src/monaco-text-sync.js';

type Eol = '\n' | '\r\n';

interface Change {
    rangeOffset: number;
    rangeLength: number;
    text: string;
}

/**
 * Behaves like a Monaco text model as far as the sync is concerned: it is edited synchronously,
 * uses a single line ending, and reports every change before the edit returns. The changes of an
 * event all address the content as it was before, and come last one first.
 */
class FakeModel {

    disposed = false;
    private readonly listeners = new Set<(event: { changes: Change[] }) => void>();

    constructor(private value: string, private eol: Eol = '\n') {
    }

    get model(): monaco.editor.ITextModel {
        return this as unknown as monaco.editor.ITextModel;
    }

    getValue(): string {
        return this.value;
    }

    getEOL(): string {
        return this.eol;
    }

    isDisposed(): boolean {
        return this.disposed;
    }

    getOffsetAt(position: monaco.IPosition): number {
        const lines = this.value.split(this.eol);
        let offset = 0;
        for (let i = 0; i < position.lineNumber - 1; i++) {
            offset += lines[i].length + this.eol.length;
        }
        return offset + position.column - 1;
    }

    getPositionAt(offset: number): monaco.IPosition {
        const lines = this.value.split(this.eol);
        let lineNumber = 1;
        for (const line of lines) {
            if (offset <= line.length) {
                break;
            }
            offset -= line.length + this.eol.length;
            lineNumber++;
        }
        return { lineNumber, column: offset + 1 };
    }

    pushStackElement(): void {
        // The fake has no undo stack
    }

    pushEditOperations(_before: unknown, edits: Array<{ range: monaco.IRange, text: string | null }>): null {
        this.apply(edits.map(edit => {
            const start = this.getOffsetAt({ lineNumber: edit.range.startLineNumber, column: edit.range.startColumn });
            const end = this.getOffsetAt({ lineNumber: edit.range.endLineNumber, column: edit.range.endColumn });
            return { rangeOffset: start, rangeLength: end - start, text: edit.text ?? '' };
        }));
        return null;
    }

    onDidChangeContent(listener: (event: { changes: Change[] }) => void): monaco.IDisposable {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    /** What the user does */
    edit(start: number, end: number, text: string): void {
        this.apply([{ rangeOffset: start, rangeLength: end - start, text }]);
    }

    setValue(text: string): void {
        this.edit(0, this.value.length, text);
    }

    setEOL(eol: Eol): void {
        const previous = this.value;
        this.eol = eol;
        this.value = previous.replace(/\r\n|\r|\n/g, eol);
        this.fire([{ rangeOffset: 0, rangeLength: previous.length, text: this.value }]);
    }

    private apply(changes: Change[]): void {
        const sorted = changes
            .map(change => ({ ...change, text: change.text.replace(/\r\n|\r|\n/g, this.eol) }))
            .sort((a, b) => b.rangeOffset - a.rangeOffset);
        for (const change of sorted) {
            this.value = this.value.substring(0, change.rangeOffset) + change.text + this.value.substring(change.rangeOffset + change.rangeLength);
        }
        this.fire(sorted);
    }

    private fire(changes: Change[]): void {
        for (const listener of [...this.listeners]) {
            listener({ changes });
        }
    }
}

describe('MonacoModelSync', () => {

    const syncs: MonacoModelSync[] = [];

    afterEach(() => {
        syncs.splice(0).forEach(sync => sync.dispose());
    });

    /**
     * Two documents of two peers. Updates of the remote document reach the local one when
     * `deliver` is called, updates of the local document are counted and reach the remote one right away.
     */
    function createPeers() {
        const remote = new Y.Doc();
        const local = new Y.Doc();
        const pending: Uint8Array[] = [];
        const sent: Uint8Array[] = [];
        remote.on('update', (update: Uint8Array, origin: unknown) => {
            if (origin !== 'network') {
                pending.push(update);
            }
        });
        local.on('update', (update: Uint8Array, origin: unknown) => {
            if (origin !== 'network') {
                sent.push(update);
                Y.applyUpdate(remote, update, 'network');
            }
        });
        return {
            remoteText: remote.getText('file'),
            localText: local.getText('file'),
            sent,
            deliver: () => pending.splice(0).forEach(update => Y.applyUpdate(local, update, 'network'))
        };
    }

    function createSync(model: FakeModel, ytext: Y.Text): MonacoModelSync {
        const sync = new MonacoModelSync('file', model.model, ytext, {
            onError: error => {
                throw error;
            }
        });
        syncs.push(sync);
        return sync;
    }

    test('does not duplicate content that the host shares after the model already got it', async () => {
        const { remoteText, localText, sent, deliver } = createPeers();
        // The guest has read the file from the host, the shared text has not arrived yet
        const model = new FakeModel('hello\nworld');
        const sync = createSync(model, localText);
        expect(sync.sync.synced).toBe(false);

        remoteText.insert(0, 'hello\nworld');
        deliver();
        await sync.sync.flush();

        expect(model.getValue()).toBe('hello\nworld');
        expect(localText.toString()).toBe('hello\nworld');
        expect(sync.sync.synced).toBe(true);
        expect(sent).toHaveLength(0);
    });

    test('lets a shared text that holds the document replace the content of the model', async () => {
        const { remoteText, localText, deliver } = createPeers();
        remoteText.insert(0, 'shared');
        deliver();
        const model = new FakeModel('something else');
        const sync = createSync(model, localText);
        await sync.sync.flush();

        expect(model.getValue()).toBe('shared');
        expect(localText.toString()).toBe('shared');
    });

    test('applies a remote change to the model without sending it back', async () => {
        const { remoteText, localText, sent, deliver } = createPeers();
        remoteText.insert(0, 'hello world');
        deliver();
        const model = new FakeModel('hello world');
        const sync = createSync(model, localText);

        remoteText.insert(5, ',');
        remoteText.delete(7, 5);
        remoteText.insert(7, 'there');
        deliver();
        await sync.sync.flush();

        expect(model.getValue()).toBe('hello, there');
        expect(sent).toHaveLength(0);
    });

    test('writes a change of the user to the shared text', () => {
        const { remoteText, localText, deliver } = createPeers();
        remoteText.insert(0, 'hello world');
        deliver();
        const model = new FakeModel('hello world');
        createSync(model, localText);

        model.edit(6, 11, 'there');

        expect(localText.toString()).toBe('hello there');
        expect(remoteText.toString()).toBe('hello there');
    });

    test('writes a replacement of the whole content to the shared text', () => {
        const { remoteText, localText, deliver } = createPeers();
        remoteText.insert(0, 'before');
        deliver();
        const model = new FakeModel('before');
        createSync(model, localText);

        model.setValue('after');

        expect(remoteText.toString()).toBe('after');
    });

    test('translates between the line endings of the model and the shared text', async () => {
        const { remoteText, localText, deliver } = createPeers();
        remoteText.insert(0, 'one\ntwo\nthree');
        deliver();
        const model = new FakeModel('one\r\ntwo\r\nthree', '\r\n');
        const sync = createSync(model, localText);
        expect(sync.sync.synced).toBe(true);

        // In front of 'three': offset 10 of the model, offset 8 of the shared text
        expect(sync.sharedOffsetAt({ lineNumber: 3, column: 1 })).toBe(8);
        expect(sync.positionAt(8)).toEqual({ lineNumber: 3, column: 1 });

        model.edit(10, 10, 'and\r\n');
        expect(remoteText.toString()).toBe('one\ntwo\nand\nthree');

        remoteText.insert(4, 'or\n');
        deliver();
        await sync.sync.flush();
        expect(model.getValue()).toBe('one\r\nor\r\ntwo\r\nand\r\nthree');
        expect(localText.toString()).toBe('one\nor\ntwo\nand\nthree');
    });

    test('follows a switch of the line ending of the model', async () => {
        const { remoteText, localText, sent, deliver } = createPeers();
        remoteText.insert(0, 'one\ntwo');
        deliver();
        const model = new FakeModel('one\ntwo');
        const sync = createSync(model, localText);

        model.setEOL('\r\n');
        expect(sent).toHaveLength(0);

        model.edit(5, 5, '2: ');
        expect(remoteText.toString()).toBe('one\n2: two');
        await sync.sync.flush();
        expect(model.getValue()).toBe('one\r\n2: two');
    });

    test('does not share the changes made while it is suspended, and takes them back afterwards', async () => {
        const { remoteText, localText, sent, deliver } = createPeers();
        remoteText.insert(0, 'hello');
        deliver();
        const model = new FakeModel('hello');
        const sync = createSync(model, localText);

        sync.suspended = true;
        model.edit(5, 5, ' world');
        expect(sent).toHaveLength(0);

        // Remote changes still reach the model
        remoteText.insert(0, '> ');
        deliver();
        await sync.sync.flush();
        expect(model.getValue()).toBe('> hello');

        model.edit(7, 7, '?');
        sync.suspended = false;
        await sync.sync.flush();
        expect(model.getValue()).toBe('> hello');

        model.edit(7, 7, '!');
        expect(remoteText.toString()).toBe('> hello!');
        expect(sent).toHaveLength(1);
    });

    test('shares a change that is made right after it is resumed', async () => {
        const { remoteText, localText, deliver } = createPeers();
        remoteText.insert(0, 'hello');
        deliver();
        const model = new FakeModel('hello');
        const sync = createSync(model, localText);

        sync.suspended = true;
        model.edit(0, 0, 'unshared ');
        sync.suspended = false;
        model.setValue('accepted');
        await sync.sync.flush();

        expect(model.getValue()).toBe('accepted');
        expect(remoteText.toString()).toBe('accepted');
    });

    test('leaves the model alone once it is disposed', async () => {
        const { remoteText, localText, sent, deliver } = createPeers();
        remoteText.insert(0, 'hello');
        deliver();
        const model = new FakeModel('hello');
        const sync = createSync(model, localText);
        sync.dispose();

        model.edit(5, 5, ' world');
        remoteText.insert(0, '> ');
        deliver();
        await sync.sync.flush();

        expect(model.getValue()).toBe('hello world');
        expect(sent).toHaveLength(0);
    });
});

describe('equalsIgnoringLineEndings', () => {

    test('compares texts apart from their line endings', () => {
        expect(equalsIgnoringLineEndings('a\r\nb', 'a\nb')).toBe(true);
        expect(equalsIgnoringLineEndings('a\nb', 'a\nb')).toBe(true);
        expect(equalsIgnoringLineEndings('a\nb', 'a\n\nb')).toBe(false);
    });
});
