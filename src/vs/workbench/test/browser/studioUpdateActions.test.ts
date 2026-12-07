/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { DisablementReason, State, UpdateType } from '../../../platform/update/common/update.js';
import { studioUpdateView } from '../../browser/studioUpdateActions.js';

suite('Studio update presentation', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('explains disabled source and installed builds without showing a check action', () => {
		assert.deepStrictEqual([
			studioUpdateView(State.Disabled(DisablementReason.NotBuilt), en => en),
			studioUpdateView(State.Disabled(DisablementReason.MissingConfiguration), (_en, zh) => zh),
		], [
			{ status: 'Native updates are disabled in source builds.' },
			{ status: '此安装未配置更新源。' },
		]);
	});

	test('About offers manual checks and reports their result', () => {
		const english = (en: string) => en;
		const chinese = (_en: string, zh: string) => zh;
		assert.deepStrictEqual([
			studioUpdateView(State.Idle(UpdateType.Archive), english).action?.label,
			studioUpdateView(State.Idle(UpdateType.Archive, undefined, true), chinese).status,
			studioUpdateView(State.Idle(UpdateType.Archive, 'network error'), chinese).status,
		], ['Check for updates', '已是最新版本。', '更新失败，请重试。']);
	});
});
