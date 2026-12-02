/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import { extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import type { URI } from '../../../base/common/uri.js';
import { projectWindowLabels, shouldChooseProjectWindow } from '../../window/common/studioProjectWindow.js';
import type { ICodeWindow } from '../../window/electron-main/window.js';
import { isSingleFolderWorkspaceIdentifier, isWorkspaceIdentifier } from '../../workspace/common/workspace.js';
import type { IOpenConfiguration, IWindowsMainService } from './windows.js';

export function findStudioProjectWindow(windows: readonly ICodeWindow[], owners: WeakMap<ICodeWindow, string | null>, uri: URI, owner: string | undefined, preferredWindowId?: number): ICodeWindow | undefined {
	const matches = windows.filter(window => {
		if (!window.isReady || window.isStudioLaunchpad || owners.get(window) !== owner) { return false; }
		const workspace = window.openedWorkspace;
		const workspaceUri = isSingleFolderWorkspaceIdentifier(workspace) ? workspace.uri : isWorkspaceIdentifier(workspace) ? workspace.configPath : undefined;
		return extUriBiasedIgnorePathCase.isEqual(workspaceUri, uri);
	});
	return matches.find(window => window.id === preferredWindowId) ?? matches[0];
}

export async function openWithProjectWindowChoice(openConfig: IOpenConfiguration, windows: IWindowsMainService,
	showMessageBox: (windowId: number | undefined, options: MessageBoxOptions) => Promise<MessageBoxReturnValue>): Promise<ICodeWindow[] | undefined> {
	if (shouldChooseProjectWindow(openConfig.urisToOpen ?? [], openConfig)) {
		const window = (typeof openConfig.contextWindowId === 'number' ? windows.getWindowById(openConfig.contextWindowId) : undefined)
			?? windows.getFocusedWindow() ?? windows.getLastActiveWindow();
		const labels = projectWindowLabels();
		const { response } = await showMessageBox(window?.id, {
			type: 'question', message: labels.message,
			buttons: [labels.newWindow, labels.currentWindow, labels.cancel], defaultId: 0, cancelId: 2, noLink: true
		});
		if ((response !== 0 && response !== 1) || window?.win?.isDestroyed()) {
			return;
		}
		openConfig = { ...openConfig, contextWindowId: window?.id, forceNewWindow: response === 0, forceReuseWindow: response === 1 };
	}
	return windows.open(openConfig);
}
