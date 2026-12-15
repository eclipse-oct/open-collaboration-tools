// ******************************************************************************
// Copyright 2024 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import { Deferred, DisposableCollection, ProtocolBroadcastConnection } from 'open-collaboration-protocol';
import * as Y from 'yjs';
import * as monaco from 'monaco-editor';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as types from 'open-collaboration-protocol';
import { LOCAL_ORIGIN, OpenCollaborationYjsProvider } from 'open-collaboration-yjs';
import { debounce } from 'lodash';
import { MonacoCollabCallbacks } from './monaco-api.js';
import { DisposablePeer } from './collaboration-peer.js';
import { equalsIgnoringLineEndings, MonacoModelSync } from './monaco-text-sync.js';

export type UsersChangeEvent = () => void;
export type FileNameChangeEvent = (fileName: string) => void;
export type ProposedChangesEvent = (path: string, accepted: boolean) => void;
export type CloseProposalEvent = (path: string) => void;

export interface Disposable {
    dispose(): void;
}

export interface CollaborationInstanceOptions {
    connection: ProtocolBroadcastConnection;
    host: boolean;
    callbacks: MonacoCollabCallbacks;
    editor?: monaco.editor.IStandaloneCodeEditor;
    roomClaim: types.CreateRoomResponse | types.JoinRoomResponse;
}

export class CollaborationInstance implements Disposable {
    protected readonly yjs: Y.Doc = new Y.Doc();
    protected readonly yjsAwareness: awarenessProtocol.Awareness;
    protected readonly yjsProvider: OpenCollaborationYjsProvider;

    protected readonly identity = new Deferred<types.Peer>();
    protected readonly peers = new Map<string, DisposablePeer>();
    protected readonly decorations = new Map<DisposablePeer, monaco.editor.IEditorDecorationsCollection>();
    protected readonly usersChangedCallbacks: UsersChangeEvent[] = [];
    protected readonly fileNameChangeCallbacks: FileNameChangeEvent[] = [];
    protected readonly proposedChangesCallbacks: ProposedChangesEvent[] = [];
    protected readonly closeProposalCallbacks: CloseProposalEvent[] = [];

    protected currentPath?: string;
    /**
     * The sync between the model of the editor and the shared text of the path it displays.
     * The editor has a single model, so there is one sync at a time.
     */
    protected documentSync?: MonacoModelSync;
    protected readonly editorListeners = new DisposableCollection();
    private awarenessListening = false;
    private _stopPropagation = false;

    /** Path of the currently displayed proposal diff, if any. */
    private currentDiffPath?: string;
    /** Cleanup callback for the currently displayed built-in diff editor, if any. */
    private diffCleanup?: () => void;
    /** Re-entrancy guard so a received closeProposal does not re-broadcast. */
    private receivingCloseProposal = false;
    protected _following?: string;
    protected _fileName: string;
    protected previousFileName?: string;
    protected _workspaceName: string;

    protected connection: ProtocolBroadcastConnection;

    private activeDiffEditor?: monaco.editor.IStandaloneDiffEditor;
    private diffEditorContainer?: HTMLElement;

    /**
     * While set, the changes the user makes to the editor are not shared, and the selection is not published.
     */
    protected get stopPropagation(): boolean {
        return this._stopPropagation;
    }

    protected set stopPropagation(value: boolean) {
        this._stopPropagation = value;
        if (this.documentSync) {
            this.documentSync.suspended = value;
        }
    }

    get following(): string | undefined {
        return this._following;
    }

    get connectedUsers(): DisposablePeer[] {
        return Array.from(this.peers.values());
    }

    get ownUserData(): Promise<types.Peer> {
        return this.identity.promise;
    }

    get isHost(): boolean {
        return this.options.host;
    }

    get host(): types.Peer | undefined {
        return 'host' in this.options.roomClaim ? this.options.roomClaim.host : undefined;
    }

    get roomId(): string {
        return this.options.roomClaim.roomId;
    }

    get fileName(): string {
        return this._fileName;
    }

    get workspaceName(): string {
        return this._workspaceName;
    }

    set workspaceName(_workspaceName: string) {
        this._workspaceName = _workspaceName;
    }

    /**
     * access token for the room. allow to join or reconnect as host
     */
    get roomToken(): string {
        return this.options.roomClaim.roomToken;
    }

    onUsersChanged(callback: UsersChangeEvent) {
        this.usersChangedCallbacks.push(callback);
    }

    onFileNameChange(callback: FileNameChangeEvent) {
        this.fileNameChangeCallbacks.push(callback);
    }

    onProposedChanges(callback: ProposedChangesEvent) {
        this.proposedChangesCallbacks.push(callback);
    }

    onCloseProposal(callback: CloseProposalEvent) {
        this.closeProposalCallbacks.push(callback);
    }

    constructor(protected options: CollaborationInstanceOptions) {
        this.connection = options.connection;
        this.yjsAwareness = new awarenessProtocol.Awareness(this.yjs);
        this.yjsProvider = new OpenCollaborationYjsProvider(this.options.connection, this.yjs, this.yjsAwareness, {
            resyncTimer: 10_000,
            getHostId: () => this.isHost ? undefined : this.host?.id
        });
        this.yjsProvider.connect();

        this._fileName = 'myFile.txt';
        this._workspaceName = this.roomId;

        this.setupConnectionHandlers();
        this.setupFileSystemHandlers();
        this.options.editor && this.registerEditorEvents();
    }

    private setupConnectionHandlers(): void {
        this.connection.peer.onJoinRequest(async (_, user) => {
            const result = await this.options.callbacks.onUserRequestsAccess(user);
            return result ? {
                workspace: {
                    name: this.workspaceName,
                    folders: [this.workspaceName]
                }
            } : undefined;
        });

        this.connection.room.onJoin(async (_, peer) => {
            this.peers.set(peer.id, new DisposablePeer(this.yjsAwareness, peer));
            const initData: types.InitData = {
                protocol: '0.0.1',
                host: await this.identity.promise,
                guests: Array.from(this.peers.values()).map(e => e.peer),
                capabilities: {},
                permissions: { readonly: false },
                workspace: {
                    name: this.workspaceName,
                    folders: [this.workspaceName]
                }
            };
            this.connection.peer.init(peer.id, initData);
            this.notifyUsersChanged();
        });

        this.connection.room.onLeave(async (_, peer) => {
            const disposable = this.peers.get(peer.id);
            if (disposable) {
                this.peers.delete(peer.id);
                this.notifyUsersChanged();
            }
            this.rerenderPresence();
        });

        this.connection.peer.onInfo((_, peer) => {
            this.yjsAwareness.setLocalStateField('peer', peer.id);
            this.identity.resolve(peer);
        });

        this.connection.peer.onInit(async (_, initData) => {
            await this.initialize(initData);
        });

        this.connection.editor.onProposeChanges(async (_, path, changes) => this.onDidProposeChanges(path, changes));
        this.connection.editor.onCloseProposal((_, path) => this.onDidCloseProposal(path));
    }

    private setupFileSystemHandlers(): void {
        this.connection.fs.onReadFile(this.handleReadFile.bind(this));
        this.connection.fs.onStat(this.handleStat.bind(this));
        this.connection.fs.onReaddir(this.handleReaddir.bind(this));
        this.connection.fs.onChange(this.handleFileChange.bind(this));
    }

    private async handleReadFile(_: unknown, path: string): Promise<{ content: Uint8Array }> {
        if (path === this._fileName && this.options.editor) {
            const text = this.options.editor.getModel()?.getValue();
            const encoder = new TextEncoder();
            const content = encoder.encode(text);
            return { content };
        }
        throw new Error('Could not read file');
    }

    private async handleStat(_: unknown, path: string): Promise<{ type: types.FileType; mtime: number; ctime: number; size: number }> {
        return {
            type: path === this.workspaceName ? types.FileType.Directory : types.FileType.File,
            mtime: 0,
            ctime: 0,
            size: 0
        };
    }

    private async handleReaddir(_: unknown, path: string): Promise<Record<string, types.FileType>> {
        const uri = this.getResourceUri(path);
        if (uri) {
            return {
                [this._fileName]: types.FileType.File
            };
        }
        throw new Error('Could not read directory');
    }

    private handleFileChange(_: unknown, change: types.FileChangeEvent): void {
        const deleteChange = change.changes.find(c => c.type === types.FileChangeEventType.Delete);
        const createChange = change.changes.find(c => c.type === types.FileChangeEventType.Create);
        if (deleteChange && createChange) {
            this._fileName = createChange.path;
            const model = this.options.editor?.getModel();
            if (model) {
                this.registerTextDocument(model);
            }
        }
    }

    private async onDidProposeChanges(path: string, changes: types.TextDiffChange[]): Promise<void> {
        const editor = this.options.editor;
        if (!editor) {
            return;
        }

        const model = editor.getModel();
        if (!model) {
            return;
        }

        const originalText = model.getValue();

        // Protocol positions are 0-based; Monaco positions are 1-based
        let modifiedText = originalText;
        const sorted = [...changes].sort((a, b) => {
            const lineDiff = b.range.start.line - a.range.start.line;
            return lineDiff !== 0 ? lineDiff : b.range.start.character - a.range.start.character;
        });
        for (const change of sorted) {
            const startPos = new monaco.Position(change.range.start.line + 1, change.range.start.character + 1);
            const endPos = new monaco.Position(change.range.end.line + 1, change.range.end.character + 1);
            const startOffset = model.getOffsetAt(startPos);
            const endOffset = model.getOffsetAt(endPos);
            modifiedText = modifiedText.substring(0, startOffset) + change.text + modifiedText.substring(endOffset);
        }

        this.stopPropagation = true;

        if (this.options.callbacks.onProposeChanges) {
            this.currentDiffPath = path;
            const accept = () => {
                this.stopPropagation = false;
                model.setValue(modifiedText);
                this.notifyProposedChanges(path, true);
                this.currentDiffPath = undefined;
                if (!this.receivingCloseProposal) {
                    this.connection.editor.closeProposal(path);
                }
            };
            const reject = () => {
                this.stopPropagation = false;
                this.notifyProposedChanges(path, false);
                this.currentDiffPath = undefined;
                if (!this.receivingCloseProposal) {
                    this.connection.editor.closeProposal(path);
                }
            };
            this.options.callbacks.onProposeChanges(path, originalText, modifiedText, accept, reject);
            return;
        }

        const editorDomNode = editor.getDomNode();
        if (!editorDomNode) {
            this.stopPropagation = false;
            return;
        }

        const container = editorDomNode.parentElement!;
        editorDomNode.style.display = 'none';

        this.diffEditorContainer = document.createElement('div');
        this.diffEditorContainer.style.width = '100%';
        this.diffEditorContainer.style.height = '100%';
        this.diffEditorContainer.style.display = 'flex';
        this.diffEditorContainer.style.flexDirection = 'column';
        container.appendChild(this.diffEditorContainer);

        const buttonBar = document.createElement('div');
        buttonBar.style.display = 'flex';
        buttonBar.style.gap = '8px';
        buttonBar.style.padding = '8px';
        buttonBar.style.justifyContent = 'flex-end';
        buttonBar.style.backgroundColor = 'var(--vscode-editor-background, #1e1e1e)';
        buttonBar.style.borderBottom = '1px solid var(--vscode-panel-border, #444)';
        this.diffEditorContainer.appendChild(buttonBar);

        const acceptButton = document.createElement('button');
        acceptButton.textContent = 'Accept';
        acceptButton.style.padding = '4px 12px';
        acceptButton.style.cursor = 'pointer';
        acceptButton.style.backgroundColor = '#28a745';
        acceptButton.style.color = '#fff';
        acceptButton.style.border = 'none';
        acceptButton.style.borderRadius = '4px';
        buttonBar.appendChild(acceptButton);

        const rejectButton = document.createElement('button');
        rejectButton.textContent = 'Reject';
        rejectButton.style.padding = '4px 12px';
        rejectButton.style.cursor = 'pointer';
        rejectButton.style.backgroundColor = '#d73a49';
        rejectButton.style.color = '#fff';
        rejectButton.style.border = 'none';
        rejectButton.style.borderRadius = '4px';
        buttonBar.appendChild(rejectButton);

        const diffEditorWrapper = document.createElement('div');
        diffEditorWrapper.style.flex = '1';
        this.diffEditorContainer.appendChild(diffEditorWrapper);

        const language = model.getLanguageId();
        const originalModel = monaco.editor.createModel(originalText, language);
        const modifiedModel = monaco.editor.createModel(modifiedText, language);

        this.activeDiffEditor = monaco.editor.createDiffEditor(diffEditorWrapper, {
            readOnly: true,
            originalEditable: false,
            automaticLayout: true,
            renderSideBySide: true
        });
        this.activeDiffEditor.setModel({
            original: originalModel,
            modified: modifiedModel
        });

        const cleanup = () => {
            this.activeDiffEditor?.dispose();
            this.activeDiffEditor = undefined;
            originalModel.dispose();
            modifiedModel.dispose();
            this.diffEditorContainer?.remove();
            this.diffEditorContainer = undefined;
            editorDomNode.style.display = '';
            this.stopPropagation = false;
            this.currentDiffPath = undefined;
            this.diffCleanup = undefined;
            editor.layout();
        };

        this.currentDiffPath = path;
        this.diffCleanup = cleanup;

        acceptButton.addEventListener('click', () => {
            cleanup();
            model.setValue(modifiedText);
            this.notifyProposedChanges(path, true);
            if (!this.receivingCloseProposal) {
                this.connection.editor.closeProposal(path);
            }
        });

        rejectButton.addEventListener('click', () => {
            cleanup();
            this.notifyProposedChanges(path, false);
            if (!this.receivingCloseProposal) {
                this.connection.editor.closeProposal(path);
            }
        });
    }

    private notifyUsersChanged(): void {
        this.usersChangedCallbacks.forEach(callback => callback());
    }

    private notifyFileNameChanged(fileName: string): void {
        this.fileNameChangeCallbacks.forEach(callback => callback(fileName));
    }

    private notifyProposedChanges(path: string, accepted: boolean): void {
        this.proposedChangesCallbacks.forEach(callback => callback(path, accepted));
    }

    private notifyCloseProposal(path: string): void {
        this.closeProposalCallbacks.forEach(callback => callback(path));
    }

    /**
     * Handles a `closeProposal` broadcast received from a peer. Closes the local
     * diff view that matches the given path and notifies registered listeners.
     * The re-entrancy guard prevents the local cleanup from re-broadcasting.
     */
    private onDidCloseProposal(path: string): void {
        if (this.currentDiffPath !== path) {
            return;
        }
        this.receivingCloseProposal = true;
        try {
            this.diffCleanup?.();
            this.diffCleanup = undefined;
            this.currentDiffPath = undefined;
            this.notifyCloseProposal(path);
        } finally {
            this.receivingCloseProposal = false;
        }
    }

    /**
     * Broadcasts a `closeProposal` event so peers close the diff view for the given path.
     */
    closeProposal(path: string): void {
        this.connection.editor.closeProposal(path);
    }

    /**
     * Locally cancels the currently displayed proposal for `path`: resets
     * `stopPropagation` so local edits sync again, without broadcasting a
     * `closeProposal` (so a peer's merge editor stays open).
     */
    cancelProposal(path: string): void {
        if (this.currentDiffPath !== path) {
            return;
        }
        if (this.diffCleanup) {
            // built-in DOM diff path: cleanup already resets stopPropagation + currentDiffPath
            this.diffCleanup();
            this.diffCleanup = undefined;
        } else {
            // onProposeChanges callback path
            this.stopPropagation = false;
            this.currentDiffPath = undefined;
        }
    }

    setEditor(editor: monaco.editor.IStandaloneCodeEditor): void {
        this.options.editor = editor;
        this.registerEditorEvents();
    }

    async setFileName(fileName: string): Promise<void> {
        const oldFileName = this._fileName;
        this._fileName = fileName;
        const model = this.options.editor?.getModel();
        if (model) {
            await this.registerTextDocument(model);
            this.connection.fs.change({
                changes: [
                    {
                        type: types.FileChangeEventType.Create,
                        path: fileName
                    },
                    {
                        type: types.FileChangeEventType.Delete,
                        path: oldFileName
                    }
                ]
            });
        }
    }

    dispose() {
        this.activeDiffEditor?.dispose();
        this.activeDiffEditor = undefined;
        this.diffEditorContainer?.remove();
        this.diffEditorContainer = undefined;
        this.currentDiffPath = undefined;
        this.diffCleanup = undefined;
        this.peers.clear();
        this.unbindDocument();
        this.editorListeners.dispose();
    }

    leaveRoom() {
        this.options.connection.room.leave();
    }

    getCurrentConnection(): ProtocolBroadcastConnection {
        return this.options.connection;
    }

    protected registerEditorEvents(): void {
        const editor = this.options.editor;
        if (!editor) {
            return;
        }
        // The editor may be set more than once
        this.editorListeners.dispose();
        const text = editor.getModel();
        if (text) {
            this.registerTextDocument(text);
        }

        this.editorListeners.push(editor.onDidChangeCursorSelection(() => {
            if (!this.stopPropagation) {
                this.updateTextSelection(editor);
            }
        }));

        if (this.awarenessListening) {
            return;
        }
        this.awarenessListening = true;

        const awarenessDebounce = debounce(() => {
            this.rerenderPresence();
        }, 2000);

        this.yjsAwareness.on('change', async (_: unknown, origin: string) => {
            if (origin !== LOCAL_ORIGIN) {
                this.updateFollow();
                this.rerenderPresence();
                awarenessDebounce();
            }
        });
    }

    followUser(id?: string) {
        this._following = id;
        if (id) {
            this.updateFollow();
        }
    }

    protected updateFollow(): void {
        if (this._following) {
            let userState: types.ClientAwareness | undefined = undefined;
            const states = this.yjsAwareness.getStates() as Map<number, types.ClientAwareness>;
            for (const state of states.values()) {
                const peer = this.peers.get(state.peer);
                if (peer?.peer.id === this._following) {
                    userState = state;
                }
            }
            if (userState) {
                if (types.ClientTextSelection.is(userState.selection)) {
                    this.followSelection(userState.selection);
                }
            }
        }
    }

    protected async followSelection(selection: types.ClientTextSelection): Promise<void> {
        if (!this.options.editor) {
            return;
        }
        const model = this.options.editor.getModel();
        if (!model) {
            return;
        }
        const uri = this.getResourceUri(selection.path);

        this.currentPath = selection.path;
        if (!this.getDocumentSync(selection.path, model)) {
            // The editor shows the shared text of the path. If it has not arrived yet, the sync fills it in.
            this.bindDocument(selection.path, model, this.yjs.getText(selection.path).toString());
        }

        const filename = this.getHostPath(selection.path);
        if (this._fileName !== filename) {
            this._fileName = filename;
            this.previousFileName = filename;
            this.notifyFileNameChanged(this._fileName);
        }

        if (uri && selection.visibleRanges && selection.visibleRanges.length > 0) {
            const visibleRange = selection.visibleRanges[0];
            const range = new monaco.Range(visibleRange.start.line, visibleRange.start.character, visibleRange.end.line, visibleRange.end.character);
            this.options.editor && this.options.editor.revealRange(range);
        }
    }

    protected updateTextSelection(editor: monaco.editor.IStandaloneCodeEditor): void {
        const document = editor.getModel();
        const selections = editor.getSelections();
        if (!document || !selections) {
            return;
        }
        const path = this.currentPath;
        if (path) {
            const ytext = this.yjs.getText(path);
            // The offsets of the model are not the ones of the shared text if their line endings differ
            const sync = this.getDocumentSync(path, document);
            const offsetAt = (position: monaco.Position) => sync ? sync.sharedOffsetAt(position) : document.getOffsetAt(position);
            const textSelections: types.RelativeTextSelection[] = [];
            for (const selection of selections) {
                const start = offsetAt(selection.getStartPosition());
                const end = offsetAt(selection.getEndPosition());
                const direction = selection.getDirection() === monaco.SelectionDirection.RTL
                    ? types.SelectionDirection.RightToLeft
                    : types.SelectionDirection.LeftToRight;
                const editorSelection: types.RelativeTextSelection = {
                    start: Y.createRelativePositionFromTypeIndex(ytext, start),
                    end: Y.createRelativePositionFromTypeIndex(ytext, end),
                    direction
                };
                textSelections.push(editorSelection);
            }
            const textSelection: types.ClientTextSelection = {
                path,
                textSelections,
                visibleRanges: editor.getVisibleRanges().map(range => ({
                    start: {
                        line: range.startLineNumber,
                        character: range.startColumn
                    },
                    end: {
                        line: range.endLineNumber,
                        character: range.endColumn
                    }
                }))
            };
            this.setSharedSelection(textSelection);
        }
    }

    protected async registerTextDocument(document: monaco.editor.ITextModel): Promise<void> {
        const uri = this.getResourceUri(`${this._workspaceName}/${this._fileName}`);
        const path = this.getProtocolPath(uri);
        if (!path) {
            return;
        }
        this.currentPath = path;
        if (this.isHost) {
            const sync = this.bindDocument(path, document).sync;
            if (!sync.synced) {
                // The editor of the host holds the document, whatever the path was shared with before
                sync.seed();
            }
            return;
        }
        // The model is on its own until its content is known
        this.unbindDocument();
        const yjsText = this.yjs.getText(path);
        let content: string | undefined;
        if (yjsText.length === 0) {
            try {
                content = await this.readFile();
            } catch (error) {
                console.warn(`Failed to read '${path}' from the host`, error);
            }
        }
        if (this._fileName !== this.previousFileName) {
            this.previousFileName = this._fileName;
            this.notifyFileNameChanged(this._fileName);
        }
        if (this.currentPath !== path || this.documentSync) {
            // The editor went on to show something else while the file was read
            return;
        }
        if (yjsText.length > 0) {
            // A shared text that holds the document is authoritative
            content = yjsText.toString();
        }
        // Content that was read from the host is not part of the shared text yet. The sync leaves
        // the model alone until the host shares the path, and reconciles the two then.
        this.bindDocument(path, document, content);
    }

    /**
     * Makes the model the counterpart of the shared text of the path, replacing its content if one is given.
     */
    protected bindDocument(path: string, model: monaco.editor.ITextModel, content?: string): MonacoModelSync {
        this.unbindDocument();
        if (content !== undefined && !equalsIgnoringLineEndings(model.getValue(), content)) {
            model.setValue(content);
        }
        const documentSync: MonacoModelSync = new MonacoModelSync(path, model, this.yjs.getText(path), {
            onError: error => console.warn(`Failed to sync '${path}'`, error),
            onDidSync: () => {
                // The positions of the shared text may have had no counterpart in the model until now
                if (this.documentSync === documentSync) {
                    this.rerenderPresence();
                }
            }
        });
        documentSync.suspended = this.stopPropagation;
        this.documentSync = documentSync;
        return documentSync;
    }

    protected unbindDocument(): void {
        this.documentSync?.dispose();
        this.documentSync = undefined;
    }

    /**
     * Returns the sync of the model, if the model is the counterpart of the shared text of the path.
     */
    protected getDocumentSync(path: string, model: monaco.editor.ITextModel): MonacoModelSync | undefined {
        const documentSync = this.documentSync;
        return documentSync && documentSync.path === path && documentSync.model === model ? documentSync : undefined;
    }

    protected rerenderPresence() {
        const states = this.yjsAwareness.getStates() as Map<number, types.ClientAwareness>;
        for (const [clientID, state] of states.entries()) {
            if (clientID === this.yjs.clientID) {
                // Ignore own awareness state
                continue;
            }
            const peerId = state.peer;
            const peer = this.peers.get(peerId);
            if (!state.selection || !peer) {
                continue;
            }
            if (!types.ClientTextSelection.is(state.selection)) {
                continue;
            }
            const { path, textSelections } = state.selection;
            const selection = textSelections[0];
            if (!selection) {
                continue;
            }
            const uri = this.getResourceUri(path);
            if (uri && this.options.editor) {
                const model = this.options.editor.getModel();
                const forward = selection.direction === 1;
                let startIndex = Y.createAbsolutePositionFromRelativePosition(selection.start, this.yjs);
                let endIndex = Y.createAbsolutePositionFromRelativePosition(selection.end, this.yjs);
                if (model && startIndex && endIndex) {
                    if (startIndex.index > endIndex.index) {
                        [startIndex, endIndex] = [endIndex, startIndex];
                    }
                    const sync = this.getDocumentSync(path, model);
                    const start = sync ? sync.positionAt(startIndex.index) : model.getPositionAt(startIndex.index);
                    const end = sync ? sync.positionAt(endIndex.index) : model.getPositionAt(endIndex.index);
                    const inverted = (forward && end.lineNumber === 1) || (!forward && start.lineNumber === 1);
                    const range: monaco.IRange = {
                        startLineNumber: start.lineNumber,
                        startColumn: start.column,
                        endLineNumber: end.lineNumber,
                        endColumn: end.column
                    };
                    const contentClassNames: string[] = [peer.decoration.cursorClassName];
                    if (inverted) {
                        contentClassNames.push(peer.decoration.cursorInvertedClassName);
                    }
                    this.setDecorations(peer, [{
                        range,
                        options: {
                            className: peer.decoration.selectionClassName,
                            beforeContentClassName: !forward ? contentClassNames.join(' ') : undefined,
                            afterContentClassName: forward ? contentClassNames.join(' ') : undefined,
                            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
                        }
                    }]);
                }
            }
        }
    }

    protected setDecorations(peer: DisposablePeer, decorations: monaco.editor.IModelDeltaDecoration[]): void {
        if (this.decorations.has(peer)) {
            this.decorations.get(peer)?.set(decorations);
        } else if (this.options.editor) {
            this.decorations.set(peer, this.options.editor.createDecorationsCollection(decorations));
        }
    }

    protected setSharedSelection(selection?: types.ClientSelection): void {
        this.yjsAwareness.setLocalStateField('selection', selection);
    }

    protected updateSelectionPath(newPath: string): void {
        const currentState = this.yjsAwareness.getLocalState() as types.ClientAwareness;
        if (currentState?.selection && types.ClientTextSelection.is(currentState.selection)) {
            const newSelection: types.ClientTextSelection = {
                ...currentState.selection,
                path: newPath
            };
            this.setSharedSelection(newSelection);
        }
    }

    protected createSelectionFromRelative(selection: types.RelativeTextSelection, model: monaco.editor.ITextModel): monaco.Selection | undefined {
        const start = Y.createAbsolutePositionFromRelativePosition(selection.start, this.yjs);
        const end = Y.createAbsolutePositionFromRelativePosition(selection.end, this.yjs);
        if (start && end) {
            let anchor = model.getPositionAt(start.index);
            let head = model.getPositionAt(end.index);
            if (selection.direction === types.SelectionDirection.RightToLeft) {
                [anchor, head] = [head, anchor];
            }
            return new monaco.Selection(anchor.lineNumber, anchor.column, head.lineNumber, head.column);
        }
        return undefined;
    }

    protected getHostPath(path: string): string {
        // When creating a URI as a guest, we always prepend it with the name of the workspace
        // This just removes the workspace name from the path to get the path expected by the protocol
        const subpath = path.substring(1).split('/');
        return subpath.slice(1).join('/');
    }

    async initialize(data: types.InitData): Promise<void> {
        for (const peer of [data.host, ...data.guests]) {
            this.peers.set(peer.id, new DisposablePeer(this.yjsAwareness, peer));
        }
        this.workspaceName = data.workspace.name;
        this.notifyUsersChanged();
    }

    getProtocolPath(uri?: monaco.Uri): string | undefined {
        if (!uri) {
            return undefined;
        }
        return uri.path.startsWith('/') ? uri.path.substring(1) : uri.path;
    }

    getResourceUri(path?: string): monaco.Uri | undefined {
        return new monaco.Uri().with({ path });
    }

    async readFile(): Promise<string> {
        if (!this.currentPath) {
            return '';
        }
        // The shared text is keyed by the path that includes the workspace, the host expects the one without it
        const yjsText = this.yjs.getText(this.currentPath);
        if (yjsText.length > 0) {
            return yjsText.toString();
        }
        const file = await this.connection.fs.readFile(this.host?.id, this.getHostPath(this.currentPath));
        const decoder = new TextDecoder();
        return decoder.decode(file.content);
    }
}
