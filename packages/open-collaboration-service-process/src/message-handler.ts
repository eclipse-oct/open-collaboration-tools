// ******************************************************************************
// Copyright 2024 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import * as types from 'open-collaboration-protocol';
import { BinaryData, BinaryResponse, CloseSessionRequest, CloseTextDocument, CreateRoomRequest, DidChangeTextDocument, DidChangeTextSelection,
    fromBinaryMessage, InternalError, JoinRoomRequest, LoginRequest, OpenTextDocument,
    SessionData, toBinaryMessage } from './messages.js';
import { CollaborationInstance, CollaborationInstanceOptions } from './collaboration-instance.js';
import { CancellationToken, MessageConnection } from 'vscode-jsonrpc';

export class MessageHandler {

    protected currentCollaborationInstance?: CollaborationInstance;

    protected lastRequestId = 0;

    constructor(private octConnectionProvider: types.ConnectionProvider, private clientCommunication: MessageConnection,
        private options: CollaborationInstanceOptions = {}) {
        clientCommunication.onRequest(LoginRequest, this.login.bind(this));
        clientCommunication.onRequest(JoinRoomRequest, this.joinRoom.bind(this));
        clientCommunication.onRequest(CreateRoomRequest, this.createRoom.bind(this));
        clientCommunication.onRequest(CloseSessionRequest, async () => {
            if(this.currentCollaborationInstance && !this.currentCollaborationInstance.isDisposed) {
                await this.currentCollaborationInstance?.leaveRoom();
                this.currentCollaborationInstance = undefined;
            }
        });
        // Registered explicitly: the catch-all handlers below would forward them to the session.
        // The parameters are validated by the collaboration instance, an error is answered to the client.
        clientCommunication.onRequest(OpenTextDocument, params => this.currentCollaborationInstance?.openTextDocument(params));
        clientCommunication.onRequest(CloseTextDocument, params => this.currentCollaborationInstance?.closeTextDocument(params));
        clientCommunication.onRequest(DidChangeTextDocument, params => this.currentCollaborationInstance?.didChangeTextDocument(params));
        clientCommunication.onRequest(DidChangeTextSelection, params => this.currentCollaborationInstance?.didChangeTextSelection(params));
        clientCommunication.onError(([error]) => this.sendError(error));

        clientCommunication.onRequest(async (method, params) => {
            if(!types.isArray(params) || params.length === 0 || typeof params[params.length - 1] !== 'string') {
                throw new Error(`Invalid parameters for non service process specific request with method: ${method}, missing target`);
            }

            const target = params[params.length - 1] as string;
            const messageParams = params.slice(0, params.length - 1).map((param) => {
                if(BinaryData.is(param)) {
                    return fromBinaryMessage(param.data);
                }
                return param;
            });

            const result = await this.currentCollaborationInstance?.octConnection.sendRequest(method, target, ...messageParams);

            return BinaryData.shouldConvert(result) ? {
                type: 'binaryData',
                method,
                data: toBinaryMessage(result),
            } as BinaryResponse : result;
        });
        clientCommunication.onNotification(this.reportErrors(async (method: string, params: unknown) => {
            if(!types.isArray(params) || params.length === 0 || typeof params[params.length - 1] !== 'string') {
                throw new Error(`Invalid parameters for non service process specific notification or broadcast with method: ${method}, missing target or 'broadcast'`);
            }

            const metaDataParam = params[params.length - 1];

            const messageParams = params.slice(0, params.length - 1).map((param) => {
                if(BinaryData.is(param)) {
                    return fromBinaryMessage(param.data);
                }
                return param;
            });

            if(metaDataParam === 'broadcast') {
                this.currentCollaborationInstance?.octConnection.sendBroadcast(method, ...messageParams);
            } else {
                this.currentCollaborationInstance?.octConnection.sendNotification(method, metaDataParam, ...messageParams);
            }
        }));
    }

    /**
     * Notification handlers have no response to carry an error back. vscode-jsonrpc hands a thrown
     * error to the connection's logger, which is a no-op here (stdout is the channel to the
     * client, so the process must not log), and does not catch a rejected promise at all. Errors
     * are therefore reported to the client with an `error` notification.
     */
    protected reportErrors<P extends unknown[]>(handler: (...params: P) => unknown): (...params: P) => void {
        return (...params) => {
            try {
                Promise.resolve(handler(...params)).catch(error => this.sendError(error));
            } catch (error) {
                this.sendError(error);
            }
        };
    }

    protected sendError(error: unknown): void {
        const { message, stack } = error instanceof Error ? error : { message: String(error), stack: undefined };
        this.clientCommunication.sendNotification(InternalError, { message, stack }).catch(() => {
            // The connection to the client is gone, there is no one left to report to
        });
    }

    async login(_params: void, cancellationToken: CancellationToken = CancellationToken.None): Promise<string> {
        try {
            const authToken = await this.octConnectionProvider.login({ abortSignal: this.toAbortSignal(cancellationToken) });
            return authToken;
        } catch (error) {
            throw new Error(`Failed to login: ${error}`);
        }
    }

    async joinRoom(roomId: string, cancellationToken: CancellationToken = CancellationToken.None): Promise<SessionData> {
        try {
            const resp = await this.octConnectionProvider.joinRoom({ roomId, abortSignal: this.toAbortSignal(cancellationToken) });
            this.onConnection(await this.octConnectionProvider.connect(resp.roomToken), false);
            return {
                roomId: resp.roomId,
                roomToken: resp.roomToken,
                authToken: resp.loginToken ?? this.octConnectionProvider.authToken,
                workspace: resp.workspace
            };
        } catch (error) {
            throw new Error(`Failed to join room: ${error}`);
        }
    }

    async createRoom(workspace: types.Workspace, cancellationToken: CancellationToken = CancellationToken.None): Promise<SessionData> {
        try {
            const resp = await this.octConnectionProvider.createRoom({ abortSignal: this.toAbortSignal(cancellationToken) });
            this.onConnection(await this.octConnectionProvider.connect(resp.roomToken), true, workspace);
            return {
                roomId: resp.roomId,
                roomToken: resp.roomToken,
                authToken: resp.loginToken ?? this.octConnectionProvider.authToken,
                workspace,
            };
        } catch (error) {
            throw new Error(`Failed to create room: ${error}`);
        }
    }

    protected toAbortSignal(token: CancellationToken): AbortSignal {
        const controller = new AbortController();
        if (token.isCancellationRequested) {
            controller.abort();
        } else {
            token.onCancellationRequested(() => controller.abort());
        }
        return controller.signal;
    }

    onConnection(connection: types.ProtocolBroadcastConnection, host: boolean, workspace?: types.Workspace) {
        this.currentCollaborationInstance?.dispose();
        this.currentCollaborationInstance = new CollaborationInstance(connection, this.clientCommunication, host, workspace, this.options);
    }

    dispose() {
        this.currentCollaborationInstance?.dispose();
    }

}
