/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { timeout } from '../../../base/common/async.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import type { IProductConfiguration } from '../../../base/common/product.js';
import type { NativeParsedArgs } from '../../environment/common/argv.js';
import type { ILifecycleMainService } from '../../lifecycle/electron-main/lifecycleMainService.js';
import type { ILogService } from '../../log/common/log.js';
import { type IUpdateService, State, StateType, UpdateType } from '../common/update.js';

type SimulationArguments = Pick<NativeParsedArgs, 'studio-update-demo' | 'studio-update-demo-installed' | 'disable-updates'>;

export function resolveStudioMacUpdateSimulation(version: string | undefined, args: SimulationArguments, isMacSource: boolean): IProductConfiguration['studioUpdateSimulation'] {
	if (!isMacSource || !args['studio-update-demo'] || args['disable-updates']) {
		return undefined;
	}
	const match = version?.match(/^(\d+\.\d+)\.(\d+)$/);
	if (!match) {
		return undefined;
	}
	return { targetVersion: `${match[1]}.${Number(match[2]) + 1}`, installed: !!args['studio-update-demo-installed'] };
}

/** Drives the native Studio UI without contacting an update feed or replacing the application. */
export class StudioMacUpdateSimulationService extends Disposable implements IUpdateService {
	declare readonly _serviceBrand: undefined;

	private _state: State = State.Idle(UpdateType.Archive);
	get state(): State { return this._state; }

	private readonly change = this._register(new Emitter<State>());
	readonly onStateChange = this.change.event;

	constructor(
		private readonly simulation: NonNullable<IProductConfiguration['studioUpdateSimulation']>,
		private readonly lifecycleMainService: Pick<ILifecycleMainService, 'relaunch' | 'quitRequested'>,
		private readonly logService: ILogService,
	) {
		super();
		this.logService.info('Studio update simulation enabled', simulation);
	}

	async checkForUpdates(explicit: boolean): Promise<void> {
		if (!explicit || this.state.type !== StateType.Idle) {
			return;
		}

		this.setState(State.CheckingForUpdates(true));
		await timeout(850);
		if (this.simulation.installed) {
			this.setState(State.Idle(UpdateType.Archive, undefined, true));
			return;
		}

		const update = { version: 'studio-mac-update-simulation', productVersion: this.simulation.targetVersion };
		this.setState(State.Downloading(update, true, false));
		await timeout(2400);
		this.setState(State.Ready(update, true, false));
	}

	async quitAndInstall(): Promise<void> {
		if (this.state.type !== StateType.Ready) {
			return;
		}
		const ready = this.state;
		this.setState(State.Restarting(ready.update));
		try {
			await this.lifecycleMainService.relaunch({ addArgs: ['--studio-update-demo-installed'] });
		} finally {
			if (!this.lifecycleMainService.quitRequested) {
				this.setState(ready);
			}
		}
	}

	async downloadUpdate(): Promise<void> { }
	async applyUpdate(): Promise<void> { }
	async isLatestVersion(): Promise<boolean> { return this.simulation.installed; }
	async _applySpecificUpdate(): Promise<void> { }
	async setInternalOrg(): Promise<void> { }

	private setState(state: State): void {
		this.logService.info('Studio update simulation state', state.type);
		this._state = state;
		this.change.fire(state);
	}
}
