/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import type { State } from '../../platform/update/common/update.js';
import { runStudioUpdateAction, studioUpdateView, type StudioUpdateAction, type StudioUpdateService } from './studioUpdateActions.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

export interface LaunchpadVersion {
	version?: string;
	openAbout(): void;
	updater?: StudioUpdateService;
	updateSimulation?: boolean;
}

export class StudioLaunchpadUpdate extends Disposable {
	readonly element = element('div', 'lp-release');
	private readonly status = element('span', 'lp-update-status');
	private readonly progress = element('progress', 'lp-update-progress');
	private readonly action: HTMLButtonElement;
	private actionId?: StudioUpdateAction;
	private running = false;
	private failed = false;
	private readonly updateSimulation: boolean;

	constructor(private readonly t: StudioLabel, { version, openAbout, updater, updateSimulation = false }: LaunchpadVersion) {
		super();
		this.updateSimulation = updateSimulation;
		const about = t('About SteamHarness Studio', '关于 SteamHarness Studio');
		const label = button(version ? `v${version}` : t('About', '关于'), '', openAbout, 'lp-release-version');
		label.title = version ? `${about} (v${version})` : about;
		label.setAttribute('aria-label', label.title);
		this.status.setAttribute('role', 'status');
		this.progress.max = 100;
		this.progress.setAttribute('aria-label', t('Update download progress', '更新下载进度'));
		this.action = button('', '', () => { if (updater) { void this.run(updater); } }, 'lp-update-action');
		this.element.append(label, this.action, this.status, this.progress);
		this.render(updater?.state);
		if (updater) {
			this._register(updater.onStateChange(state => { this.failed = false; this.render(state); }));
		}
	}

	private async run(updater: StudioUpdateService): Promise<void> {
		const action = this.actionId;
		if (!action || this.running) { return; }
		const state = updater.state;
		this.running = true;
		this.failed = false;
		this.render(state);
		try {
			await runStudioUpdateAction(updater, action);
		} catch {
			this.failed = updater.state === state;
		} finally {
			this.running = false;
			this.render(updater.state);
		}
	}

	private render(state?: State): void {
		const { action, status, progress } = state ? studioUpdateView(state, this.t, this.updateSimulation) : {};
		const actionLabel = action?.label ?? '';
		const message = this.failed ? this.t('Update failed. Try again.', '更新失败，请重试。') : status ?? '';
		this.actionId = action?.id;
		this.action.hidden = !action;
		this.action.disabled = this.running;
		if (this.action.title !== actionLabel) {
			this.action.title = actionLabel;
			this.action.replaceChildren(...(action ? [icon(action.icon), element('span', '', actionLabel)] : []));
		}
		if (this.status.textContent !== message) {
			this.status.textContent = message;
			this.status.title = message;
		}
		this.status.hidden = !message;
		this.progress.hidden = progress === undefined;
		if (typeof progress === 'number') {
			this.progress.value = progress;
		} else {
			this.progress.removeAttribute('value');
		}
	}
}
