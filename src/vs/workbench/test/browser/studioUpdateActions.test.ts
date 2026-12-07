/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { DisablementReason, State, UpdateType } from '../../../platform/update/common/update.js';
import { studioDisplayVersion, studioUpdateView } from '../../browser/studioUpdateActions.js';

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

	test('labels the simulation and shows the candidate version only after relaunch', () => {
		const idle = State.Idle(UpdateType.Archive);
		const product = { studioVersion: '0.1.4' };
		const simulation = { targetVersion: '0.1.5', installed: false };
		assert.deepStrictEqual([
			studioUpdateView(idle, en => en, true).status,
			studioUpdateView(idle, (_en, zh) => zh, true).status,
			studioDisplayVersion(product),
			studioDisplayVersion({ ...product, studioUpdateSimulation: simulation }),
			studioDisplayVersion({ ...product, studioUpdateSimulation: { ...simulation, installed: true } }),
		], ['Update simulation', '模拟更新', '0.1.4', '0.1.4', '0.1.5']);
	});
});
