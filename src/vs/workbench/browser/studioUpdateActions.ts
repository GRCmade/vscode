/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IProductConfiguration } from '../../base/common/product.js';
import { DisablementReason, StateType, type IUpdateService, type State } from '../../platform/update/common/update.js';
import type { StudioLabel } from './studioUiElements.js';

export type StudioUpdateService = Pick<IUpdateService, 'state' | 'onStateChange' | 'checkForUpdates' | 'downloadUpdate' | 'applyUpdate' | 'quitAndInstall'>;
export type StudioUpdateAction = 'check' | 'download' | 'apply' | 'restart';

interface StudioUpdateView {
	status?: string;
	action?: { id: StudioUpdateAction; label: string; icon: string };
	/** Null while downloading without a known size. Omitted outside the download state. */
	progress?: number | null;
}

const actionStates: Record<StudioUpdateAction, StateType> = {
	check: StateType.Idle,
	download: StateType.AvailableForDownload,
	apply: StateType.Downloaded,
	restart: StateType.Ready,
};

export function studioDisplayVersion(product: Pick<IProductConfiguration, 'studioVersion' | 'studioUpdateSimulation'>): string | undefined {
	return product.studioUpdateSimulation?.installed ? product.studioUpdateSimulation.targetVersion : product.studioVersion;
}

export function studioUpdateView(state: State, t: StudioLabel, simulation = false): StudioUpdateView {
	const view = updateView(state, t);
	if (!simulation) {
		return view;
	}
	const label = t('Update simulation', '模拟更新');
	return { ...view, status: view.status ? `${label} · ${view.status}` : label };
}

function updateView(state: State, t: StudioLabel): StudioUpdateView {
	const version = 'update' in state ? state.update?.productVersion : undefined;
	const withVersion = (label: string) => version ? `${label} (v${version})` : label;
	switch (state.type) {
		case StateType.Idle:
			return {
				action: { id: 'check', label: t('Check for updates', '检查更新'), icon: 'refresh' },
				status: state.error ? t('Update failed. Try again.', '更新失败，请重试。') : state.notAvailable ? t('You’re up to date.', '已是最新版本。') : undefined,
			};
		case StateType.AvailableForDownload:
			return {
				action: { id: 'download', label: withVersion(state.canInstall === false ? t('Download installer', '下载安装包') : t('Download update', '下载更新')), icon: 'cloud-download' },
				status: state.canInstall === false ? t('Run the installer after downloading.', '下载后运行安装包。') : undefined,
			};
		case StateType.Downloaded:
			return { action: { id: 'apply', label: withVersion(t('Install update', '安装更新')), icon: 'cloud-download' } };
		case StateType.Ready:
			return { action: { id: 'restart', label: withVersion(t('Restart to install', '重启并安装')), icon: 'debug-restart' } };
		case StateType.Uninitialized:
			return { status: t('Starting updater…', '正在初始化更新服务…') };
		case StateType.CheckingForUpdates:
			return { status: t('Checking for updates…', '正在检查更新…') };
		case StateType.Downloading:
			return {
				status: t('Downloading update…', '正在下载更新…'),
				progress: state.totalBytes && state.downloadedBytes !== undefined ? Math.min(100, Math.round(state.downloadedBytes / state.totalBytes * 100)) : null,
			};
		case StateType.Updating:
			return { status: t('Preparing installation…', '正在准备安装…') };
		case StateType.Overwriting:
			return { status: t('Downloading a newer update…', '正在下载较新的更新…') };
		case StateType.Cancelling:
			return { status: t('Cancelling update…', '正在取消更新…') };
		case StateType.Restarting:
			return { status: t('Restarting…', '正在重启…') };
		case StateType.Disabled:
			switch (state.reason) {
				case DisablementReason.RunningAsAdmin:
					return { status: t('Reopen Studio without administrator permissions to check for updates.', '请以普通用户权限重新打开 Studio，再检查更新。') };
				case DisablementReason.ManuallyDisabled:
					return { status: t('Updates are turned off in Settings.', '设置中已关闭更新。') };
				case DisablementReason.Policy:
					return { status: t('Updates are disabled by organization policy.', '组织策略已停用更新。') };
				case DisablementReason.NotBuilt:
					return { status: t('Native updates are disabled in source builds.', '源码开发模式未启用原生更新。') };
				case DisablementReason.MissingConfiguration:
					return { status: t('No update feed is configured for this installation.', '此安装未配置更新源。') };
				default:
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
