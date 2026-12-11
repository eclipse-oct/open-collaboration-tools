// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as types from 'open-collaboration-protocol';
import { OpenCollaborationYjsProvider } from 'open-collaboration-yjs';
import { createMessageConnection, MessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';
import { CollaborationInstance } from '../src/collaboration-instance.js';
import { BinaryResponse, fromBinaryMessage, GetDocumentContent } from '../src/messages.js';

const PATH = 'folder/file.txt';
/** The content of the host's file on disk */
const CONTENT = 'hello world';
const HOST_ID = 'host-peer';
const GUEST_ID = 'guest-peer';

type AnyHandler = (origin: string, ...params: unknown[]) => unknown;

interface FakeConnection {
    connection: types.ProtocolBroadcastConnection;
    /** The handlers registered through `on*` methods, keyed like `sync.onAwarenessUpdate` */
    handlers: Map<string, AnyHandler>;
    /** Every other call, keyed like `sync.awarenessUpdate` */
    calls: Array<{ method: string, args: unknown[] }>;
}

/**
 * Records the handlers and calls of an OCP connection, without any server or encryption behind it.
 * `overrides` answers calls by key, everything else resolves to `undefined`.
 */
function createFakeConnection(overrides: Record<string, (...args: unknown[]) => unknown> = {}): FakeConnection {
    const handlers = new Map<string, AnyHandler>();
    const calls: Array<{ method: string, args: unknown[] }> = [];
    const member = (method: string, key: string) => (...args: unknown[]) => {
        if (key.startsWith('on')) {
            handlers.set(method, args[0] as AnyHandler);
            return { dispose: () => { } };
        }
        calls.push({ method, args });
        return overrides[method] ? overrides[method](...args) : Promise.resolve(undefined);
    };
    const group = (name: string) => new Proxy({}, {
        get: (_target, key) => typeof key === 'string' ? member(`${name}.${key}`, key) : undefined
    });
    const groups = new Map<string, object>();
    const connection = new Proxy({}, {
        get: (_target, key) => {
            if (typeof key !== 'string' || key === 'then') {
                return undefined;
            }
            if (['room', 'peer', 'fs', 'editor', 'sync', 'chat', 'terminal'].includes(key)) {
                if (!groups.has(key)) {
                    groups.set(key, group(key));
                }
                return groups.get(key);
            }
            return member(key, key);
        }
    }) as types.ProtocolBroadcastConnection;
    return { connection, handlers, calls };
}

function peer(id: string, host: boolean): types.Peer {
    return {
        id,
        host,
        name: id,
        metadata: { encryption: { publicKey: '' }, compression: { supported: [] } }
    } as unknown as types.Peer;
}

const disposables: Array<() => void> = [];

afterEach(() => {
    disposables.forEach(dispose => dispose());
    disposables.length = 0;
});

interface Guest {
    oct: FakeConnection;
    client: MessageConnection;
    /** The number of calls the guest made before it received `peer/init` */
    callsBeforeInit: number;
}

/**
 * A guest that has received peer/init, but not the host's documents yet. The host's file is
 * available through `fileSystem/readFile`.
 */
function createGuest(hostStateTimeout?: number): Guest {
    const clientToService = new PassThrough();
    const serviceToClient = new PassThrough();
    const client = createMessageConnection(new StreamMessageReader(serviceToClient), new StreamMessageWriter(clientToService));
    const service = createMessageConnection(new StreamMessageReader(clientToService), new StreamMessageWriter(serviceToClient));
    client.listen();
    service.listen();

    const oct = createFakeConnection({
        'fs.readFile': async () => ({ content: new TextEncoder().encode(CONTENT) })
    });
    const instance = new CollaborationInstance(oct.connection, service, false, undefined, { hostStateTimeout });
    disposables.push(() => {
        instance.dispose();
        client.dispose();
        service.dispose();
    });

    const initData = {
        protocol: types.VERSION,
        host: peer(HOST_ID, true),
        guests: [],
        capabilities: {},
        permissions: { readonly: false },
        workspace: { name: 'workspace', folders: ['folder'] }
    } as unknown as types.InitData;
    const callsBeforeInit = oct.calls.length;
    oct.handlers.get('peer.onInit')!(HOST_ID, initData);
    return { oct, client, callsBeforeInit };
}

interface Host {
    oct: FakeConnection;
    doc: Y.Doc;
    text: Y.Text;
    awareness: awarenessProtocol.Awareness;
}

/** The host's documents, synced by a real provider */
function createHost(): Host {
    const doc = new Y.Doc();
    const text = doc.getText(PATH);
    const awareness = new awarenessProtocol.Awareness(doc);
    const oct = createFakeConnection();
    const provider = new OpenCollaborationYjsProvider(oct.connection, doc, awareness, { resyncTimer: 0 });
    disposables.push(() => {
        provider.dispose();
        awareness.destroy();
        doc.destroy();
    });
    return { oct, doc, text, awareness };
}

/**
 * Answers the sync request the guest sent after peer/init with the host's complete state.
 */
function receiveHostState(guest: Guest, host: Host): void {
    const request = guest.oct.calls.slice(guest.callsBeforeInit).find(call => call.method === 'sync.dataUpdate');
    expect(request, 'the guest must have asked for the shared documents').toBeDefined();
    host.oct.handlers.get('sync.onDataUpdate')!(GUEST_ID, request!.args[0]);
    const answer = host.oct.calls.filter(call => call.method === 'sync.dataUpdate' && call.args[0] === GUEST_ID).at(-1);
    expect(answer, 'the host must have answered with its state').toBeDefined();
    guest.oct.handlers.get('sync.onDataUpdate')!(HOST_ID, answer!.args[1]);
}

/**
 * Delivers the host's cursor in `PATH` to the guest, the way the host's provider sends it.
 */
function receiveHostCursor(guest: Guest, host: Host, offset: number): void {
    const position = Y.createRelativePositionFromTypeIndex(host.text, offset);
    host.awareness.setLocalState({
        peer: HOST_ID,
        selection: {
            path: PATH,
            textSelections: [{ direction: types.SelectionDirection.LeftToRight, start: position, end: position }]
        }
    });
    const update = host.oct.calls.filter(call => call.method === 'sync.awarenessUpdate').at(-1);
    expect(update, 'the host must have sent its cursor').toBeDefined();
    guest.oct.handlers.get('sync.onAwarenessUpdate')!(HOST_ID, update!.args[0]);
}

async function getDocumentContent(guest: Guest): Promise<string> {
    const response = await guest.client.sendRequest(GetDocumentContent, PATH) as unknown as BinaryResponse;
    const file = fromBinaryMessage(response.data) as types.FileData;
    return new TextDecoder().decode(file.content);
}

describe('CollaborationInstance GetDocumentContent as a guest', () => {

    test('reads a file the host has not shared from the host', async () => {
        const guest = createGuest();
        receiveHostState(guest, createHost());

        expect(await getDocumentContent(guest)).toBe(CONTENT);
    });

    test('waits for the host\'s state when a cursor at the end of the document arrived first', async () => {
        const guest = createGuest();
        const host = createHost();
        host.text.insert(0, 'unsaved ' + CONTENT);
        // A position at the end refers to no character, but to the document by name. Resolving it
        // creates the document in the guest's Y.Doc - empty, as its content has not arrived yet.
        receiveHostCursor(guest, host, host.text.length);

        const content = getDocumentContent(guest);
        // Let the request arrive before the host's state does
        await new Promise(resolve => setTimeout(resolve, 50));
        receiveHostState(guest, host);

        expect(await content).toBe('unsaved ' + CONTENT);
    });

    test('answers with a shared document that was emptied without saving', async () => {
        const guest = createGuest();
        const host = createHost();
        host.text.insert(0, CONTENT);
        host.text.delete(0, host.text.length);
        receiveHostState(guest, host);

        expect(await getDocumentContent(guest)).toBe('');
    });

    test('reads the file from the host if the host\'s state does not arrive in time', async () => {
        const guest = createGuest(50);
        const host = createHost();
        host.text.insert(0, CONTENT);
        receiveHostCursor(guest, host, host.text.length);

        expect(await getDocumentContent(guest)).toBe(CONTENT);
    });
});

describe('CollaborationInstance as a guest', () => {

    test('asks for the shared documents and the cursors once it received peer/init', () => {
        const guest = createGuest();

        // Before peer/init, the guest knows no peer to encrypt a broadcast for
        const methods = guest.oct.calls.slice(guest.callsBeforeInit).map(call => call.method);
        expect(methods).toContain('sync.dataUpdate');
        expect(methods).toContain('sync.awarenessQuery');
    });
});
