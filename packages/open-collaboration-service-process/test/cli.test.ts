// ******************************************************************************
// Copyright 2026 TypeFox GmbH
// This program and the accompanying materials are made available under the
// terms of the MIT License, which is available in the project root.
// ******************************************************************************

import { execFileSync } from 'child_process';
import { realpathSync } from 'fs';
import { describe, expect, test } from 'vitest';

describe('Service process command line', () => {
    // Native clients look for this marker to decide between the environment and --auth-token
    test('--help advertises OCT_AUTH_TOKEN', () => {
        const help = execFileSync('node', [realpathSync.native(`${__dirname}/../lib/process.js`), '--help'], { encoding: 'utf8' });
        // commander wraps the help at word boundaries, which may split the marker after "env:"
        expect(help.replace(/\s+/g, ' ')).toContain('(env: OCT_AUTH_TOKEN)');
    });
});
