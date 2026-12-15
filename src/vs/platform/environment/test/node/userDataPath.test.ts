/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { OPTIONS, parseArgs } from '../../node/argv.js';
import { getUserDataPath } from '../../node/userDataPath.js';
import product from '../../../product/common/product.js';

suite('User data path', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('getUserDataPath - default', () => {
		const path = getUserDataPath(parseArgs(process.argv, OPTIONS), product.nameShort);
		assert.ok(path.length > 0);
	});

	test('SteamHarness resolves the host profile by installation, not channel label', () => {
		const args = parseArgs([], OPTIONS);
		const path = getUserDataPath(args, 'SteamHarness');
		assert.match(path, /[\\/]\.steamharness[\\/]hosts[\\/]desktop-[a-f0-9]{16}$/);
		assert.strictEqual(getUserDataPath(args, 'SteamHarness Dev'), path);
		assert.throws(() => getUserDataPath({ ...args, 'user-data-dir': '/other/profile' }, 'SteamHarness'), /stores desktop data/);
	});

	test('getUserDataPath - portable mode', () => {
		const origPortable = process.env['VSCODE_PORTABLE'];
		store.add(toDisposable(() => {
			if (typeof origPortable === 'string') {
				process.env['VSCODE_PORTABLE'] = origPortable;
			} else {
				delete process.env['VSCODE_PORTABLE'];
			}
		}));
		const portableDir = 'portable-dir';
		process.env['VSCODE_PORTABLE'] = portableDir;

		const path = getUserDataPath(parseArgs(process.argv, OPTIONS), 'code-oss');
		assert.ok(path.includes(portableDir));
	});

	test('getUserDataPath - --user-data-dir', () => {
		const cliUserDataDir = 'cli-data-dir';
		const args = parseArgs(process.argv, OPTIONS);
		args['user-data-dir'] = cliUserDataDir;

		const path = getUserDataPath(args, 'code-oss');
		assert.ok(path.includes(cliUserDataDir));
	});

	test('getUserDataPath - VSCODE_APPDATA', () => {
		const origAppData = process.env['VSCODE_APPDATA'];
		store.add(toDisposable(() => {
			if (typeof origAppData === 'string') {
				process.env['VSCODE_APPDATA'] = origAppData;
			} else {
				delete process.env['VSCODE_APPDATA'];
			}
		}));
		const appDataDir = 'appdata-dir';
		process.env['VSCODE_APPDATA'] = appDataDir;

		const path = getUserDataPath(parseArgs(process.argv, OPTIONS), 'code-oss');
		assert.ok(path.includes(appDataDir));
	});
});
