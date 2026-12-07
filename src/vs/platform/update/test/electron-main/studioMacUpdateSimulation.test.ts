/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import type { IRelaunchOptions } from '../../../lifecycle/electron-main/lifecycleMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import { StateType, type State } from '../../common/update.js';
import { resolveStudioMacUpdateSimulation, StudioMacUpdateSimulationService } from '../../electron-main/studioMacUpdateSimulation.js';

suite('Studio macOS update simulation', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let clock: sinon.SinonFakeTimers;
	setup(() => { clock = sinon.useFakeTimers(); });
	teardown(() => clock.restore());

	test('is opt-in on macOS source builds and respects the disable-updates flag', () => {
		const optIn = { 'studio-update-demo': true };
		assert.deepStrictEqual([
			resolveStudioMacUpdateSimulation('0.1.4', optIn, false),
			resolveStudioMacUpdateSimulation('0.1.4', {}, true),
			resolveStudioMacUpdateSimulation('0.1.4', { ...optIn, 'disable-updates': true }, true),
			resolveStudioMacUpdateSimulation('not-a-version', optIn, true),
			resolveStudioMacUpdateSimulation('0.1.4', optIn, true),
			resolveStudioMacUpdateSimulation('0.1.4', { ...optIn, 'studio-update-demo-installed': true }, true),
		], [undefined, undefined, undefined, undefined, { targetVersion: '0.1.5', installed: false }, { targetVersion: '0.1.5', installed: true }]);
	});

	function setupSimulation(installed = false, veto = false) {
		const relaunch: (IRelaunchOptions | undefined)[] = [];
		let quitRequested = false;
		const lifecycle = {
			get quitRequested() { return quitRequested; },
			async relaunch(options?: IRelaunchOptions) {
				relaunch.push(options);
				quitRequested = !veto;
			},
		};
		const service = store.add(new StudioMacUpdateSimulationService({ targetVersion: '0.1.5', installed }, lifecycle, new NullLogService()));
		const states: State[] = [];
		store.add(service.onStateChange(state => states.push(state)));
		return { service, states, relaunch };
	}

	test('checks on request, reports the native download and hands off to normal relaunch exactly once', async () => {
		const { service, states, relaunch } = setupSimulation();
		await service.checkForUpdates(false);
		const check = service.checkForUpdates(true);
		await service.checkForUpdates(true);
		await clock.runAllAsync();
		await check;
		await service.quitAndInstall();
		await service.quitAndInstall();
		assert.deepStrictEqual(states.map(state => state.type), [StateType.CheckingForUpdates, StateType.Downloading, StateType.Ready, StateType.Restarting]);
		assert.deepStrictEqual(relaunch, [{ addArgs: ['--studio-update-demo-installed'] }]);
		assert.strictEqual(states[3].type === StateType.Restarting && states[3].update.productVersion, '0.1.5');
	});

	test('restores the install action if a window vetoes the relaunch', async () => {
		const { service } = setupSimulation(false, true);
		const check = service.checkForUpdates(true);
		await clock.runAllAsync();
		await check;
		await service.quitAndInstall();
		assert.strictEqual(service.state.type, StateType.Ready);
	});

	test('a relaunched simulation reports that the installed version is current', async () => {
		const { service, states } = setupSimulation(true);
		const check = service.checkForUpdates(true);
		await clock.runAllAsync();
		await check;
		assert.deepStrictEqual(states.map(state => state.type), [StateType.CheckingForUpdates, StateType.Idle]);
		assert.strictEqual(service.state.type === StateType.Idle && service.state.notAvailable, true);
	});
});
