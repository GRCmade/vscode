/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DisablementReason, StateType, type IUpdateService, type State } from '../../platform/update/common/update.js';
import type { StudioLabel } from './studioUiElements.js';

export type StudioUpdateService = Pick<IUpdateService, 'state' | 'onStateChange' | 'checkForUpdates' | 'downloadUpdate' | 'applyUpdate' | 'quitAndInstall'>;
export type StudioUpdateAction = 'check' | 'download' | 'apply' | 'restart';

interface StudioUpdateView {
	status?: string;
	action?: { id: StudioUpdateAction; label: string; icon: string };
	/** Null when the active update stage has an unknown total. Omitted when there is no progress to show. */
	progress?: number | null;
}

const actionStates: Record<StudioUpdateAction, StateType> = {
	check: StateType.Idle,
	download: StateType.AvailableForDownload,
	apply: StateType.Downloaded,
	restart: StateType.Ready,
};

function progressPercent(current: number | undefined, total: number | undefined): number | null {
	if (current === undefined || total === undefined || total <= 0 || !Number.isFinite(current) || !Number.isFinite(total)) {
		return null;
	}
	return Math.max(0, Math.min(100, Math.round(current / total * 100)));
}

export function studioUpdateView(state: State, t: StudioLabel): StudioUpdateView {
	const withVersion = (label: string, version: string | undefined) => version ? `${label} (v${version})` : label;
	switch (state.type) {
		case StateType.Idle:
			return {
				// allow-any-unicode-next-line
				action: { id: 'check', label: t('Check for updates', '检查更新'), icon: 'refresh' },
				// allow-any-unicode-next-line
				status: state.error ? t('Update failed. Try again.', '更新失败，请重试。') : state.notAvailable ? t('You’re up to date.', '已是最新版本。') : undefined,
			};
		case StateType.AvailableForDownload:
			return {
				// allow-any-unicode-next-line
				action: { id: 'download', label: withVersion(state.canInstall === false ? t('Download installer', '下载安装包') : t('Download update', '下载更新'), state.update.productVersion), icon: 'cloud-download' },
				// allow-any-unicode-next-line
				status: state.canInstall === false ? t('Run the installer after downloading.', '下载后运行安装包。') : undefined,
			};
		case StateType.Downloaded:
			// allow-any-unicode-next-line
			return { action: { id: 'apply', label: withVersion(t('Install update', '安装更新'), state.update.productVersion), icon: 'cloud-download' } };
		case StateType.Ready:
			return {
				// allow-any-unicode-next-line
				action: { id: 'restart', label: withVersion(t('Restart to install', '重启并安装'), state.update.productVersion), icon: 'debug-restart' },
				// allow-any-unicode-next-line
				status: t('Studio will close and reopen automatically after installation.', 'Studio 将关闭，安装完成后自动重新打开。'),
			};
		case StateType.Uninitialized:
			// allow-any-unicode-next-line
			return { status: t('Starting updater…', '正在初始化更新服务…') };
		case StateType.CheckingForUpdates:
			// allow-any-unicode-next-line
			return { status: t('Checking for updates…', '正在检查更新…') };
		case StateType.Downloading:
			return {
				// allow-any-unicode-next-line
				status: t('Downloading update…', '正在下载更新…'),
				progress: progressPercent(state.downloadedBytes, state.totalBytes),
			};
		case StateType.Updating:
			// allow-any-unicode-next-line
			return { status: t('Preparing installation…', '正在准备安装…'), progress: progressPercent(state.currentProgress, state.maxProgress) };
		case StateType.Overwriting:
			// allow-any-unicode-next-line
			return { status: t('Downloading a newer update…', '正在下载较新的更新…'), progress: null };
		case StateType.Cancelling:
			// allow-any-unicode-next-line
			return { status: t('Cancelling update…', '正在取消更新…') };
		case StateType.Restarting:
			// allow-any-unicode-next-line
			return { status: t('Closing Studio to install the update…', '正在关闭 Studio 以安装更新…'), progress: null };
		case StateType.Disabled:
			switch (state.reason) {
				case DisablementReason.RunningAsAdmin:
					// allow-any-unicode-next-line
					return { status: t('Reopen Studio without administrator permissions to check for updates.', '请以普通用户权限重新打开 Studio，再检查更新。') };
				case DisablementReason.ManuallyDisabled:
					// allow-any-unicode-next-line
					return { status: t('Updates are turned off in Settings.', '设置中已关闭更新。') };
				case DisablementReason.Policy:
					// allow-any-unicode-next-line
					return { status: t('Updates are disabled by organization policy.', '组织策略已停用更新。') };
				case DisablementReason.NotBuilt:
					// allow-any-unicode-next-line
					return { status: t('Native updates are disabled in source builds.', '源码开发模式未启用原生更新。') };
				case DisablementReason.MissingConfiguration:
					// allow-any-unicode-next-line
					return { status: t('No update feed is configured for this installation.', '此安装未配置更新源。') };
				default:
					// allow-any-unicode-next-line
					return { status: t('Updates are unavailable for this installation.', '此安装无法使用更新服务。') };
			}
	}
}

const busy = new WeakSet<StudioUpdateService>();

export async function runStudioUpdateAction(updates: StudioUpdateService, action: StudioUpdateAction): Promise<void> {
	if (updates.state.type !== actionStates[action] || busy.has(updates)) {
		return;
	}
	busy.add(updates);
	try {
		switch (action) {
			case 'check': await updates.checkForUpdates(true); break;
			case 'download': await updates.downloadUpdate(true); break;
			case 'apply': await updates.applyUpdate(); break;
			case 'restart': await updates.quitAndInstall(); break;
		}
	} finally {
		busy.delete(updates);
	}
}
