// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { PtyBackend, PtyBackendOptions, PtyBackendUnavailableError } from './pty-backend.js';

// node-pty is a native module and must never be reachable from the web extension bundle
// (see docs/terminal-sharing.md#web-build-isolation). A lazy `require` keeps it out of any static import
// graph so bundlers cannot follow it into extension-web.ts, and it also lets us turn a
// missing/broken native module into an actionable error instead of an activation crash.
type NodePtyModule = typeof import('node-pty');

function loadNodePty(): NodePtyModule {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
        return require('node-pty') as NodePtyModule;
    } catch (error) {
        throw new PtyBackendUnavailableError(error);
    }
}

/**
 * On macOS, node-pty's `pty.fork` launches the shell through a `spawn-helper` executable that ships
 * next to `pty.node`. A VSIX packaged on Windows stores it without the executable bit, and VS Code
 * keeps the zip's file modes when it installs the extension, so the spawn fails with
 * "posix_spawnp failed". Restore the bit before the first spawn. Best effort: if the extension
 * directory is read-only, the spawn reports its own error.
 *
 * @param nodePtyDir node-pty's package root (the directory holding its `package.json`)
 * @returns the helpers whose mode was changed
 */
export function ensureSpawnHelperExecutable(nodePtyDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string[] {
    if (platform !== 'darwin') {
        return [];
    }
    const fixed: string[] = [];
    // The same directories node-pty's loadNativeModule() searches for pty.node.
    for (const dir of ['build/Release', 'build/Debug', `prebuilds/${platform}-${arch}`]) {
        const helper = path.join(nodePtyDir, dir, 'spawn-helper');
        if (!fs.existsSync(helper)) {
            continue;
        }
        try {
            fs.accessSync(helper, fs.constants.X_OK);
        } catch {
            try {
                fs.chmodSync(helper, 0o755);
                fixed.push(helper);
            } catch {
                // Not writable; the spawn reports its own error.
            }
        }
    }
    return fixed;
}

let spawnHelperChecked = false;

function ensureBundledSpawnHelperExecutable(): void {
    if (spawnHelperChecked) {
        return;
    }
    spawnHelperChecked = true;
    try {
        // node-pty's main is lib/index.js; the package root is one level above it.
        ensureSpawnHelperExecutable(path.resolve(path.dirname(require.resolve('node-pty')), '..'));
    } catch {
        // Resolution failed; loadNodePty() reports the actual problem.
    }
}

export function isNodePtyAvailable(): boolean {
    try {
        loadNodePty();
        return true;
    } catch {
        return false;
    }
}

export class NodePtyBackend implements PtyBackend {

    private readonly pty: import('node-pty').IPty;

    constructor(options: PtyBackendOptions) {
        const nodePty = loadNodePty();
        ensureBundledSpawnHelperExecutable();
        this.pty = nodePty.spawn(options.shell, options.shellArgs, {
            name: options.name ?? 'xterm-256color',
            cols: options.columns,
            rows: options.rows,
            cwd: options.cwd,
            env: options.env as { [key: string]: string }
        });
    }

    write(data: string): void {
        this.pty.write(data);
    }

    resize(columns: number, rows: number): void {
        // A pty resize to a non-positive size throws; guard against transient zero-size
        // layout events from VS Code (e.g. a panel being dragged to fully collapsed).
        if (columns > 0 && rows > 0) {
            this.pty.resize(columns, rows);
        }
    }

    onData(listener: (data: string) => void): void {
        this.pty.onData(listener);
    }

    onExit(listener: (event: { code?: number; signal?: string }) => void): void {
        this.pty.onExit(event => listener({
            code: event.exitCode,
            signal: event.signal !== undefined ? String(event.signal) : undefined
        }));
    }

    kill(): void {
        try {
            this.pty.kill();
        } catch {
            // Already dead; nothing to do.
        }
    }
}
