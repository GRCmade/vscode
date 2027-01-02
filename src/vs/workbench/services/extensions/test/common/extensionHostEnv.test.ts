/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { IProcessEnvironment } from '../../../../../base/common/platform.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { MessagePortExtHostConnection, readExtHostConnection, SocketExtHostConnection, writeExtHostConnection } from '../../common/extensionHostEnv.js';

suite('Extension host environment', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('restores only explicitly empty Git config values after the utility process drops empty strings', () => {
		const config = {
			GIT_CONFIG_COUNT: '4',
			GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
			GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: 'example',
			GIT_CONFIG_KEY_2: 'http.extraHeader', GIT_CONFIG_VALUE_2: '',
			GIT_CONFIG_KEY_3: 'core.editor'
		};
		const env: IProcessEnvironment = { ...config, OTHER: '' };
		writeExtHostConnection(new MessagePortExtHostConnection(), env);
		const child = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
		readExtHostConnection(child);
		assert.deepStrictEqual(child, config);
	});

	test('ignores stale metadata, unrelated names and values supplied by the child', () => {
		const env: IProcessEnvironment = { STEAMHARNESS_EMPTY_GIT_CONFIG_VALUES: 'GIT_CONFIG_VALUE_4', GIT_CONFIG_VALUE_0: '' };
		writeExtHostConnection(new MessagePortExtHostConnection(), env);
		env.GIT_CONFIG_VALUE_0 = 'new value';
		env.STEAMHARNESS_EMPTY_GIT_CONFIG_VALUES += ',PATH,GIT_CONFIG_COUNT,GIT_CONFIG_VALUE_invalid';
		readExtHostConnection(env);
		assert.deepStrictEqual(env, { GIT_CONFIG_VALUE_0: 'new value' });
	});

	test('does not forward desktop metadata to a socket extension host', () => {
		const env: IProcessEnvironment = { GIT_CONFIG_VALUE_0: '' };
		writeExtHostConnection(new MessagePortExtHostConnection(), env);
		writeExtHostConnection(new SocketExtHostConnection(), env);
		assert.deepStrictEqual(env, { GIT_CONFIG_VALUE_0: '', [SocketExtHostConnection.ENV_KEY]: '1' });
	});
});
