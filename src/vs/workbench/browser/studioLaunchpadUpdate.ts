/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import { hasPendingUpdate, StateType, type State } from '../../platform/update/common/update.js';
import { runStudioUpdateAction, studioUpdateView, type StudioUpdateAction, type StudioUpdateService } from './studioUpdateActions.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

export interface LaunchpadVersion {
	version?: string;
	openAbout(): void;
	updater?: StudioUpdateService;
}

export class StudioLaunchpadUpdate extends Disposable {
	readonly element = element('div', 'lp-release');
	private readonly status = element('span', 'lp-update-status');
	private readonly progress = element('progress', 'lp-update-progress');
	private readonly action: HTMLButtonElement;
	private actionId?: StudioUpdateAction;
	private running?: StudioUpdateAction;
	private failed = false;
	private updateVisible = false;

	constructor(private readonly t: StudioLabel, { version, openAbout, updater }: LaunchpadVersion) {
		super();
		// allow-any-unicode-next-line
		const about = t('About SteamHarness Studio', '关于 SteamHarness Studio');
		// allow-any-unicode-next-line
		const label = button(version ? `v${version}` : t('About', '关于'), '', openAbout, 'lp-release-version');
		label.title = version ? `${about} (v${version})` : about;
		label.setAttribute('aria-label', label.title);
		this.status.setAttribute('role', 'status');
		this.progress.max = 100;
		// allow-any-unicode-next-line
		this.progress.setAttribute('aria-label', t('Update progress', '更新进度'));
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
		this.running = action;
		this.failed = false;
		this.render(state);
		try {
			await runStudioUpdateAction(updater, action);
		} catch {
			this.failed = updater.state === state;
		} finally {
			this.running = undefined;
			this.render(updater.state);
		}
	}

	private render(state?: State): void {
		// Show retry after a pending installation fails, but keep routine background check failures quiet.
		this.updateVisible = !!state && (hasPendingUpdate(state) || (this.updateVisible && state.type === StateType.Idle && !!state.error));
		const view = state && this.updateVisible ? studioUpdateView(state, this.t) : undefined;
		const checkingRestart = this.running === 'restart' && state?.type === StateType.Ready;
		const action = view?.action;
		// allow-any-unicode-next-line
		const status = checkingRestart ? this.t('Preparing to restart…', '正在准备重启…') : view?.status;
		const progress = checkingRestart ? null : view?.progress;
		const actionLabel = action?.label ?? '';
		// allow-any-unicode-next-line
		const message = view && this.failed ? this.t('Update failed. Try again.', '更新失败，请重试。') : status ?? '';
		this.actionId = action?.id;
		this.action.hidden = !action;
		this.action.disabled = !!this.running;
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
