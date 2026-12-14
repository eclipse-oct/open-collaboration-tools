// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ensureSpawnHelperExecutable } from '../../src/terminal/node-pty-backend.js';

function modeOf(file: string): string {
    return fs.statSync(file).mode.toString(8).slice(-3);
}

// A Windows filesystem has no executable bit, so these assertions cannot hold there.
describe.skipIf(process.platform === 'win32')('ensureSpawnHelperExecutable', () => {

    let root: string;
    let helper: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'oct-node-pty-'));
        const dir = path.join(root, 'prebuilds', 'darwin-arm64');
        fs.mkdirSync(dir, { recursive: true });
        helper = path.join(dir, 'spawn-helper');
        fs.writeFileSync(helper, '');
        fs.chmodSync(helper, 0o644);
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('makes a non-executable helper executable on darwin', () => {
        expect(ensureSpawnHelperExecutable(root, 'darwin', 'arm64')).toEqual([helper]);
        expect(modeOf(helper)).toBe('755');
    });

    test('leaves an already executable helper alone', () => {
        fs.chmodSync(helper, 0o755);
        expect(ensureSpawnHelperExecutable(root, 'darwin', 'arm64')).toEqual([]);
    });

    test('does nothing on other platforms', () => {
        expect(ensureSpawnHelperExecutable(root, 'linux', 'arm64')).toEqual([]);
        expect(modeOf(helper)).toBe('644');
    });

    test('ignores a missing helper for the current architecture', () => {
        expect(ensureSpawnHelperExecutable(root, 'darwin', 'x64')).toEqual([]);
    });
});
