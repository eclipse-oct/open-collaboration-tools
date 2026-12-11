// ******************************************************************************
// Copyright 2024 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************
import * as types from 'open-collaboration-protocol';
import { DisposableCollection, Deferred } from 'open-collaboration-protocol';
import { LOCAL_ORIGIN, OpenCollaborationYjsProvider } from 'open-collaboration-yjs';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { ApplyEditRequest, BinaryData, BinaryResponse, ClientTextSelection, CloseTextDocumentParams, DidChangeTextDocumentParams, DidChangeTextSelectionParams, EditorOpenedNotification, GetBufferRequest, OpenTextDocumentParams, fromBinaryMessage, GetDocumentContent, JoinSessionRequest, OnInitNotification, PeerInfoNotification, PeerJoinedNotification, PeerLeftNotification, SessionClosedNotification, toBinaryMessage, UpdateTextSelection } from './messages.js';
import { MessageConnection } from 'vscode-jsonrpc';
import { VersionedClientDocument } from './versioned-client-document.js';
import { reportErrors } from './error-reporting.js';

export interface CollaborationInstanceOptions {
    /** See {@link VersionedClientDocumentOptions.editTimeout} */
    editTimeout?: number;
    /**
     * How long, in milliseconds, a guest waits for the host's documents before it reads a file from
     * the host instead. Defaults to {@link DEFAULT_HOST_STATE_TIMEOUT}.
     */
    hostStateTimeout?: number;
}

export const DEFAULT_HOST_STATE_TIMEOUT = 3000;

export class CollaborationInstance implements types.Disposable {

    protected peers = new Map<string, types.Peer>();
    protected hostInfo = new Deferred<types.Peer>();
    protected hostId?: string;
    protected peerInfo: types.Peer;

    protected yjsProvider?: OpenCollaborationYjsProvider;
    protected YjsDoc: Y.Doc;
    protected yjsAwareness;

    protected connectionDisposables: DisposableCollection = new DisposableCollection();

    private yjsDocuments = new Map<string, VersionedClientDocument>();

    protected identity = new Deferred<types.Peer>();
    /** Resolved once a guest has applied the complete state of the host's documents */
    private hostState = new Deferred();

    private encoder = new TextEncoder();
    private decoder = new TextDecoder();

    isDisposed = false;

    constructor(public octConnection: types.ProtocolBroadcastConnection, protected clientConnection: MessageConnection, protected isHost: boolean, workspace?: types.Workspace,
        protected options: CollaborationInstanceOptions = {}) {
        process.on('beforeExit', () => {
            this.leaveRoom();
        });

        if(isHost && !workspace) {
            throw new Error('Host must provide workspace');
        }
        this.YjsDoc = new Y.Doc();
        this.yjsAwareness = new awarenessProtocol.Awareness(this.YjsDoc);
        this.yjsAwareness.on('change', ((_: any, origin: string) => {
            if (origin !== LOCAL_ORIGIN) {
                this.checkSelectionUpdated();
            }
        }));

        this.connectionDisposables.push({
            dispose: () => {
                this.YjsDoc.destroy();
                this.yjsAwareness.destroy();
            }});

        this.yjsProvider = new OpenCollaborationYjsProvider(octConnection, this.YjsDoc, this.yjsAwareness, {
            resyncTimer: 10_000,
            getHostId: () => this.isHost ? undefined : this.hostId,
            onDidReceiveState: origin => {
                if (origin === this.hostId) {
                    this.hostState.resolve();
                }
            }
        });
        this.yjsProvider.connect();
        this.connectionDisposables.push(octConnection.onReconnect(() => {
            this.yjsProvider?.connect();
        }));

        octConnection.onDisconnect(() => {
            this.dispose();
        });

        octConnection.room.onClose(() => {
            this.dispose();
        });

        octConnection.onRequest(async (origin, method, ...params) => {
            const result = await this.clientConnection.sendRequest(method, ...this.convertBinaryParams(params), origin);
            return BinaryData.is(result) ? fromBinaryMessage(result.data) : result;
        });

        octConnection.onNotification((origin, method, ...params) => {
            this.clientConnection.sendNotification(method, ...this.convertBinaryParams(params), origin);
        });

        octConnection.onBroadcast((origin, method, ...params) => {
            this.clientConnection.sendNotification(method, ...this.convertBinaryParams(params), origin);
        });

        octConnection.peer.onJoinRequest(async (_, user) => {
            const accepted = await this.clientConnection.sendRequest(JoinSessionRequest, user);
            return accepted ? { workspace: workspace! } : undefined;
        });

        octConnection.peer.onInfo((_, peer) => {
            this.yjsAwareness.setLocalStateField('peer', peer.id);
            this.identity.resolve(peer);
            this.clientConnection.sendNotification(PeerInfoNotification, peer);
        });

        // The OCP connection does not await notification and broadcast handlers: their errors are
        // reported to the client, as an unhandled rejection would terminate the process.
        octConnection.editor.onOpen(reportErrors(clientConnection, async (peerId: string, documentPath: string) => {
            try {
                if (this.isHost && !this.YjsDoc.share.has(documentPath)) {
                    // editor.open is addressed at the host (see shareDocument), so this only ever
                    // fires on the host's own instance. Seed the shared text with the real file
                    // content, read via this peer's own native client, instead of leaving every
                    // peer's replica blank until the host's client opens the document. The client
                    // syncs it once it sends `document/open` for it.
                    await this.seedFromOwnFile(documentPath);
                }
            } finally {
                // Even if the file could not be read: the path comes from a guest and may not be a
                // readable file. The client decides whether it can open it, and seeds it if it does.
                if (!this.isDisposed) {
                    this.clientConnection.sendNotification(EditorOpenedNotification, documentPath, peerId);
                }
            }
        }));

        octConnection.room.onJoin(reportErrors(clientConnection, async (_: string, peer: types.Peer) => {
            if (isHost && workspace) {
                // Only initialize the user if we are the host
                const initData: types.InitData = {
                    protocol: types.VERSION,
                    host: await this.identity.promise,
                    guests: Array.from(this.peers.values()),
                    capabilities: {},
                    permissions: { readonly: false },
                    workspace: {
                        name: workspace.name ?? 'Collaboration',
                        folders: workspace.folders ?? []
                    }
                };
                octConnection.peer.init(peer.id, initData);
            }
            // Track the peer *after* building initData (a peer isn't its own
            // "guest"), so later joiners' initData.guests - and thus their
            // encryption key cache - includes everyone already in the room.
            this.peers.set(peer.id, peer);
            this.clientConnection.sendNotification(PeerJoinedNotification, peer);
        }));

        octConnection.room.onLeave((_, peer) => {
            this.peers.delete(peer.id);
            this.clientConnection.sendNotification(PeerLeftNotification, peer);
        });

        octConnection.peer.onInit((_, initData) => {
            this.peers.set(initData.host.id, initData.host);
            this.hostInfo.resolve(initData.host);
            this.hostId = initData.host.id;
            for (const guest of initData.guests) {
                this.peers.set(guest.id, guest);
            }
            // The sync of the constructor went out before the keys of the peers were known, so it reached no one
            this.yjsProvider?.connect();
            this.clientConnection.sendNotification(OnInitNotification, initData);
        });

        clientConnection.onRequest(GetDocumentContent, async (documentPath) => {
            let fileContent: types.FileData | undefined = undefined;
            // Until a guest has the host's state, a shared document may be incomplete, or even
            // empty: resolving a remote cursor at the end of a document creates it
            if (await this.hasHostState() && this.YjsDoc.share.has(documentPath)) {
                const text = this.YjsDoc.getText(documentPath);
                fileContent = {
                    content: this.encoder.encode(text.toString()),
                } as types.FileData;

            } else if (this.isHost) {
                fileContent = await this.readOwnFile(documentPath);
            } else {
                fileContent = await octConnection.fs.readFile((await this.hostInfo.promise).id, documentPath);
            }

            return {
                type: 'binaryData',
                data: toBinaryMessage(fileContent),
                method: GetDocumentContent.method,
            } as BinaryResponse;

        });
    }

    /**
     * Whether the shared documents are complete, as far as the host knows them. A guest waits for
     * the host's state for a while, see {@link CollaborationInstanceOptions.hostStateTimeout}.
     */
    private async hasHostState(): Promise<boolean> {
        if (this.isHost) {
            return true;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), this.options.hostStateTimeout ?? DEFAULT_HOST_STATE_TIMEOUT);
        });
        try {
            return await Promise.race([this.hostState.promise.then(() => true), timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Reads a file directly from this peer's own native client (e.g. Eclipse
     * or IntelliJ) over the local stdio `clientConnection`, without going
     * through the OCT server at all. Only ever call this when `this.isHost`
     * — a host reading its own file.
     *
     * Routing this through `octConnection.fs.readFile(target, path)` with
     * `target` set to this peer's own id — i.e. addressing a request at
     * *ourselves* — is not an option: the connection's encryption layer keys
     * outgoing requests by the target's public key, and a peer's own public
     * key is never registered in its own key cache (key exchange only ever
     * happens with *other* peers during their handshake). That throws
     * "No public key found for origin <ownId>", killing the whole process.
     * Talking to our own native client directly sidesteps the server (and
     * that bug) entirely, and is cheaper besides — the file is already
     * local to this process' own client.
     *
     * The native clients' `fileSystem/readFile` handlers all take
     * `(path, origin)` — the `origin` is unused by them (see the Eclipse and
     * IntelliJ plugins' `FileSystemMessageHandler`) but is passed along for
     * consistency with how `octConnection.onRequest` forwards cross-peer
     * requests to this same handler.
     */
    private async readOwnFile(documentPath: string): Promise<types.FileData> {
        const id = (await this.identity.promise).id;
        // Mirrors the decoding octConnection.onRequest's generic forwarding
        // handler above does for cross-peer requests: the native client may
        // wrap its FileContent response as a BinaryData envelope.
        const result = await this.clientConnection.sendRequest('fileSystem/readFile', documentPath, id);
        return (BinaryData.is(result) ? fromBinaryMessage(result.data) : result) as types.FileData;
    }

    private async seedFromOwnFile(documentPath: string): Promise<void> {
        const file = await this.readOwnFile(documentPath);
        if (!types.isObject<types.FileData>(file) || !(file.content instanceof Uint8Array)) {
            throw new Error(`Failed to read ${documentPath} from the client: fileSystem/readFile answered without content`);
        }
        const text = this.decoder.decode(file.content);
        if (this.isDisposed) {
            return;
        }
        const ytext = this.YjsDoc.getText(documentPath);
        if (ytext.length === 0 && text.length > 0) {
            // The shared text holds `\n` line endings only, as seeded by every other client
            ytext.insert(0, normalizeLineEndings(text));
        }
    }

    /**
     * Starts the synchronization of a document, see `document/open`.
     *
     * As a guest, the client reads the file straight from the host while the path is unshared, so
     * its content does not come from the shared document. The sync is told what the client holds,
     * so that the host's seeding update is reconciled with it, not inserted on top.
     */
    async openTextDocument(params: OpenTextDocumentParams): Promise<void> {
        if (this.isDisposed) {
            return;
        }
        if (!types.isObject<OpenTextDocumentParams>(params) || typeof params.path !== 'string' || typeof params.text !== 'string'
            || !Number.isInteger(params.version) || !Number.isInteger(params.openId)) {
            throw new Error(`Invalid document/open, the document is not synced: ${JSON.stringify(types.isObject(params) ? { ...params, text: undefined } : params)}`);
        }
        const path = params.path;
        this.yjsDocuments.get(path)?.dispose();
        const document: VersionedClientDocument = new VersionedClientDocument(path, params, this.YjsDoc.getText(path), {
            applyEdit: edit => this.clientConnection.sendRequest(ApplyEditRequest, edit),
            getBuffer: request => this.clientConnection.sendRequest(GetBufferRequest, request)
        }, {
            editTimeout: this.options.editTimeout,
            // The offsets of selections could only be estimated while the client's document was behind
            onDidSync: () => this.checkSelectionUpdated(),
            onDidChangeSelection: selections => this.updateYjsObjectSelection(path, selections),
            onDidClose: () => this.closeDocument(path, document)
        });
        this.yjsDocuments.set(path, document);
        await this.shareDocument(path, document);
    }

    /**
     * Stops the synchronization of a document, see `document/close`.
     */
    closeTextDocument(params: CloseTextDocumentParams): void {
        if (!types.isObject<CloseTextDocumentParams>(params) || typeof params.path !== 'string') {
            throw new Error(`Invalid document/close: ${JSON.stringify(params)}`);
        }
        this.closeDocument(params.path);
    }

    didChangeTextDocument(params: DidChangeTextDocumentParams): void {
        this.getOpenDocument('document/didChange', params).didChange(params.version, params.changes);
    }

    didChangeTextSelection(params: DidChangeTextSelectionParams): void {
        this.getOpenDocument('document/didChangeSelection', params).didChangeSelection(params.version, params.selections);
    }

    /**
     * Only closes the given document, if one is given.
     */
    private closeDocument(path: string, document = this.yjsDocuments.get(path)): void {
        if (document && this.yjsDocuments.get(path) === document) {
            this.yjsDocuments.delete(path);
            document.dispose();
        }
    }

    private getOpenDocument(method: string, params: { path: string }): VersionedClientDocument {
        if (!types.isObject<{ path: string }>(params) || typeof params.path !== 'string') {
            throw new Error(`Invalid ${method}: ${JSON.stringify(params)}`);
        }
        const document = this.yjsDocuments.get(params.path);
        if (!document) {
            throw new Error(`Invalid ${method}, the document ${params.path} has not been opened with document/open`);
        }
        return document;
    }

    private async shareDocument(documentPath: string, document: VersionedClientDocument): Promise<void> {
        if (this.isHost) {
            // A non-empty shared document is authoritative: it may hold unsaved guest
            // edits, and re-seeding would discard those and invalidate every relative
            // position. The sync pulls it into our client instead.
            if (this.YjsDoc.getText(documentPath).length === 0) {
                document.sync.seed();
            }
        } else {
            const hostId = (await this.hostInfo.promise).id;
            if (!this.isDisposed) {
                this.octConnection.editor.open(hostId, documentPath);
            }
        }
    }

    private selectionState: Map<string, ClientTextSelection[]> = new Map();

    checkSelectionUpdated() {
        const states = this.yjsAwareness.getStates() as Map<number, types.ClientAwareness>;

        const currentSelections: Map<string, ClientTextSelection[]> = new Map();

        for (const [clientId, state] of states.entries()) {
            if (types.ClientTextSelection.is(state.selection) && clientId !== this.yjsAwareness.clientID) {
                // Offsets are the ones of the client's document, if the client has opened it
                const sync = this.yjsDocuments.get(state.selection.path)?.sync;

                const selections = state.selection.textSelections.map(s => {
                    const start = Y.createAbsolutePositionFromRelativePosition(s.start, this.YjsDoc)?.index ?? 0;
                    const end =  Y.createAbsolutePositionFromRelativePosition(s.end, this.YjsDoc)?.index;
                    return {
                        peer: state.peer,
                        start: sync ? sync.editorOffset(start) : start,
                        end: sync ? sync.editorOffset(end ?? start) : end ?? start,
                        isReversed: s.direction === types.SelectionDirection.RightToLeft
                    };
                });
                currentSelections.has(state.selection.path) ?
                    currentSelections.get(state.selection.path)!.push(...selections) :
                    currentSelections.set(state.selection.path, selections);
            }
        }

        const documentUpdates: string[] = [];

        for (const [documentPath, selections] of currentSelections.entries()) {
            if (JSON.stringify(this.selectionState.get(documentPath)) !== JSON.stringify(selections)) {
                documentUpdates.push(documentPath);
            }
        }

        this.selectionState = currentSelections;

        for (const document of documentUpdates) {
            this.clientConnection.sendNotification(UpdateTextSelection, document, this.selectionState.get(document) ?? []);
        }

    }

    private updateYjsObjectSelection(documentPath: string, clientSelections: ClientTextSelection[]) {
        if (documentPath) {
            const ytext = this.YjsDoc.getText(documentPath);
            const sync = this.yjsDocuments.get(documentPath)?.sync;
            const toShared = (offset: number) => sync ? sync.normalizedOffset(offset) : offset;
            const selections: types.RelativeTextSelection[] = [];
            for (const clientSelection of clientSelections) {
                selections.push({
                    direction: clientSelection.isReversed ?
                        types.SelectionDirection.RightToLeft :
                        types.SelectionDirection.LeftToRight,
                    start: Y.createRelativePositionFromTypeIndex(ytext, toShared(clientSelection.start)),
                    end: Y.createRelativePositionFromTypeIndex(ytext, toShared(clientSelection.end ?? clientSelection.start))
                });
            }
            const textSelection: types.ClientTextSelection = {
                path: documentPath,
                textSelections: selections
            };
            this.setSharedSelection(textSelection);
        } else {
            this.setSharedSelection(undefined);
        }

    }

    private setSharedSelection(selection?: types.ClientSelection): void {
        this.yjsAwareness.setLocalStateField('selection', selection);
    }

    async leaveRoom(): Promise<void> {
        await this.octConnection.room.leave();
        await new Promise(resolve => setTimeout(resolve, 100));
        this.dispose();
    }

    private convertBinaryParams(params: unknown[]): unknown[] {
        return params.map(param => BinaryData.shouldConvert(param) ? { type: 'binaryData', data: toBinaryMessage(param) } as BinaryData: param);
    }

    dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;
        this.clientConnection.sendNotification(SessionClosedNotification);
        this.octConnection.dispose();
        this.yjsProvider?.dispose();
        this.yjsDocuments.forEach(document => document.dispose());
        this.yjsDocuments.clear();
        this.YjsDoc.destroy();
        this.connectionDisposables.dispose();
    }
}

function normalizeLineEndings(text: string): string {
    return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}
