/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $ } from '../../../../../base/browser/dom.js';
import { timeout } from '../../../../../base/common/async.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { trackAuxiliaryWindowClasses } from '../../browser/auxiliaryWindowService.js';

suite('Auxiliary window workbench classes', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('theme changes preserve the editor when the main window is the Studio Launchpad', async () => {
		const main = $('div.monaco-workbench.studio-launchpad-window.vs');
		const auxiliary = $('div');
		trackAuxiliaryWindowClasses(main, auxiliary, disposables.add(new DisposableStore()));
		const initialClasses = auxiliary.className;

		main.classList.replace('vs', 'vs-dark');
		await timeout(0);

		assert.deepStrictEqual([initialClasses, auxiliary.className], ['monaco-workbench vs', 'monaco-workbench vs-dark']);
	});
});
