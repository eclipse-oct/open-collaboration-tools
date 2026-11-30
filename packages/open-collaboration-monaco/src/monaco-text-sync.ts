// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import type * as monaco from 'monaco-editor';
import type * as Y from 'yjs';
import { LineEnding, YjsTextDocumentSync, YjsTextDocumentSyncOptions } from 'open-collaboration-yjs';

/**
 * Keeps a Monaco text model in sync with the shared text of a path.
 *
 * All remote changes reach the model through it, and all local changes leave through it.
 * It listens to the model for as long as it is not disposed.
 */
export class MonacoModelSync {

    readonly sync: YjsTextDocumentSync;
    /** Whether a change of the model is one that the sync is applying */
    private applying = false;
    private _suspended = false;
    private readonly listener: monaco.IDisposable;

    constructor(
        readonly path: string,
        readonly model: monaco.editor.ITextModel,
        ytext: Y.Text,
        options?: YjsTextDocumentSyncOptions
    ) {
        this.sync = new YjsTextDocumentSync(ytext, {
            getText: () => model.getValue(),
            getEol: () => model.getEOL() as LineEnding,
            // A model is edited synchronously, so an edit can neither be rejected nor overtaken
            applyChanges: async changes => {
                if (model.isDisposed()) {
                    return false;
                }
                const edits = changes.map(change => {
                    const start = model.getPositionAt(change.start);
                    const end = model.getPositionAt(change.end);
                    return {
                        range: {
                            startLineNumber: start.lineNumber,
                            startColumn: start.column,
                            endLineNumber: end.lineNumber,
                            endColumn: end.column
                        },
                        text: change.text
                    };
                });
                this.applying = true;
                try {
                    model.pushStackElement();
                    model.pushEditOperations(null, edits, () => null);
                    model.pushStackElement();
                } finally {
                    this.applying = false;
                }
                return true;
            }
        }, options);
        this.listener = model.onDidChangeContent(event => this.onDidChangeContent(event));
    }

    /**
     * While set, the changes the user makes to the model are not shared. Once it is reset, the
     * model returns to the content of the shared text.
     */
    get suspended(): boolean {
        return this._suspended;
    }

    set suspended(value: boolean) {
        if (this._suspended !== value) {
            this._suspended = value;
            if (!value) {
                // The changes that were made meanwhile have not been reported
                this.sync.refresh();
            }
        }
    }

    /**
     * Converts a position of the model to the offset of the shared text.
     */
    sharedOffsetAt(position: monaco.IPosition): number {
        return this.sync.normalizedOffset(this.model.getOffsetAt(position));
    }

    /**
     * Converts an offset of the shared text to the position of the model.
     */
    positionAt(sharedOffset: number): monaco.Position {
        return this.model.getPositionAt(this.sync.editorOffset(sharedOffset));
    }

    dispose(): void {
        this.listener.dispose();
        this.sync.dispose();
    }

    private onDidChangeContent(event: monaco.editor.IModelContentChangedEvent): void {
        if (this._suspended && !this.applying) {
            return;
        }
        if (event.changes.length === 0) {
            // Something other than the content has changed
            this.sync.refresh();
            return;
        }
        // A model only ever uses its own line ending, whatever the inserted text looked like
        const eol = this.model.getEOL();
        this.sync.onDidChangeContent(event.changes.map(change => ({
            start: change.rangeOffset,
            end: change.rangeOffset + change.rangeLength,
            text: change.text.replace(/\r\n|\r|\n/g, eol)
        })));
    }
}

/**
 * Whether two texts are the same, apart from their line endings.
 */
export function equalsIgnoringLineEndings(a: string, b: string): boolean {
    return a === b || a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');
}
