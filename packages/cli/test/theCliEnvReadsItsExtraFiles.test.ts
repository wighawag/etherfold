import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {loadCliEnv} from '../src/env.js';

// THE CLI'S ENVIRONMENT IS LOADED THE WAY A DEV STACK LAYS IT OUT: a `.env` that names its ports
// file in `LDENV_EXTRA_FILES` and builds a URL from a port there (the template tree's indexer pane,
// `RPC_URL=http://127.0.0.1:${PORT_RPC}`). No port is opened: only the loading is exercised, in a
// scratch folder made the current directory.

const KEYS = ['ETHERFOLD_TEST_URL', 'PORT_ETHERFOLD_TEST', 'LDENV_EXTRA_FILES', 'MODE'];

let folder: string;
let cwd: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
	saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
	for (const key of KEYS) delete process.env[key];
	folder = fs.mkdtempSync(path.join(os.tmpdir(), 'etherfold-env-'));
	fs.writeFileSync(path.join(folder, 'ports.env'), 'PORT_ETHERFOLD_TEST=8557\n');
	fs.writeFileSync(
		path.join(folder, '.env'),
		'LDENV_EXTRA_FILES=ports.env\nETHERFOLD_TEST_URL=http://127.0.0.1:${PORT_ETHERFOLD_TEST}\n',
	);
	cwd = process.cwd();
	process.chdir(folder);
});

afterEach(() => {
	process.chdir(cwd);
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
	fs.rmSync(folder, {recursive: true, force: true});
});

describe('the CLI environment', () => {
	it('expands a port from a file LDENV_EXTRA_FILES names', () => {
		loadCliEnv();
		expect(process.env.ETHERFOLD_TEST_URL).toBe('http://127.0.0.1:8557');
	});

	it('leaves a value the environment already has', () => {
		process.env.ETHERFOLD_TEST_URL = 'http://127.0.0.1:9999';
		loadCliEnv();
		expect(process.env.ETHERFOLD_TEST_URL).toBe('http://127.0.0.1:9999');
	});
});
