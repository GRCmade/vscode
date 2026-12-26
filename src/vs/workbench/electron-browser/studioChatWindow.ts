/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { toAction } from '../../base/common/actions.js';
import { DisposableStore } from '../../base/common/lifecycle.js';
import { URI } from '../../base/common/uri.js';
import { isIMenuItem, MenuId, MenuRegistry } from '../../platform/actions/common/actions.js';
import { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { INativeHostService } from '../../platform/native/common/native.js';
import { IOpenerService } from '../../platform/opener/common/opener.js';
import { LaunchpadAppView } from '../browser/studioLaunchpadChat.js';
import { IWebviewElement, IWebviewService } from '../contrib/webview/browser/webview.js';

export interface LaunchpadApp { port: number; accountUrl?: string }

/** Hosts both inline conversations and modal contact actions in the launchpad. */
export class StudioChatWebviews {
	private prepared?: { key: string; app: LaunchpadApp };

	constructor(private readonly webviews: IWebviewService, private readonly opener: IOpenerService,
		private readonly native: INativeHostService, private readonly contextMenu: IContextMenuService,
		private readonly openProjectLink: (key: string, link: string, isCurrent: () => boolean) => Promise<boolean>) { }

	isPrepared(key: string): boolean { return this.prepared?.key === key; }

	prepare(key: string, app: LaunchpadApp): boolean {
		this.prepared = { key, app };
		return true;
	}

	clear(key: string): void {
		if (this.prepared?.key === key) { this.prepared = undefined; }
	}

	createWebview(key: string, view: LaunchpadAppView, host: HTMLElement, life: DisposableStore, isCurrent: () => boolean): IWebviewElement {
		const prepared = this.prepared;
		if (!prepared || prepared.key !== key) { throw new Error('IM preview revoked'); }
		const { app } = prepared;
		const webview = life.add(this.webviews.createWebviewElement({ title: view.title, options: { preserveNativeMenuShortcuts: true, nativeClipboard: true }, extension: undefined,
			contentOptions: { allowScripts: true, localResourceRoots: [], portMapping: [{ webviewPort: app.port, extensionHostPort: app.port }] } }));
		life.add(webview.onMessage(({ message }) => {
			if (!isCurrent()) { return; }
			if (message?.type === 'studio-sidebar-account' && app.accountUrl) {
				const uri = URI.parse(app.accountUrl); if (uri.scheme === 'https' || uri.scheme === 'http') { void this.opener.open(uri, { openExternal: true }); }
			} else if (message?.type === 'studio-web-app-project-link') {
				const { requestId, link } = message;
				if (validRequestId(requestId) && typeof link === 'string' && link.length <= 256 && host.ownerDocument.hasFocus()) {
					void this.openProjectLink(prepared.key, link, isCurrent).catch(() => false).then(ok => {
						if (isCurrent()) { void webview.postMessage({ type: 'studio-web-app-project-link-result', requestId, ok }); }
					});
				}
			} else if (message?.type === 'studio-web-app-clipboard') {
				const { requestId, text } = message;
				if (validRequestId(requestId) && typeof text === 'string' && text.length > 0 && text.length <= 1_000_000 && host.ownerDocument.hasFocus()) {
					void this.native.writeClipboardText(text).then(() => {
						if (isCurrent()) { void webview.postMessage({ type: 'studio-web-app-clipboard-result', requestId, ok: true }); }
					}, () => {
						if (isCurrent()) { void webview.postMessage({ type: 'studio-web-app-clipboard-result', requestId, ok: false }); }
					});
				}
			} else if (message?.type === 'studio-web-app-contextmenu' && host.ownerDocument.hasFocus()) {
				const { requestId, x, y, editable, selection } = message;
				if (validRequestId(requestId) && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= host.clientWidth && y <= host.clientHeight
					&& typeof editable === 'boolean' && typeof selection === 'boolean') {
					this.showClipboardMenu(host, x, y, editable, selection, command => {
						if (isCurrent() && host.ownerDocument.hasFocus()) {
							void webview.postMessage({ type: 'studio-web-app-contextmenu-action', requestId, command });
						}
					});
				}
			}
		}));
		return webview;
	}

	private showClipboardMenu(host: HTMLElement, x: number, y: number, editable: boolean, selection: boolean, run: (command: 'copy' | 'paste') => void): void {
		const actions = MenuRegistry.getMenuItems(MenuId.WebviewContext).filter(isIMenuItem).flatMap(({ command }) => {
			const edit = command.id === 'editor.action.clipboardCopyAction' && (editable || selection) ? 'copy'
				: command.id === 'editor.action.clipboardPasteAction' && editable ? 'paste' : undefined;
			if (!edit) {
				return [];
			}
			// Use the existing localized labels, but bind the actions to the chat that opened the menu.
			return [toAction({ id: command.id, label: typeof command.title === 'string' ? command.title : command.title.value, enabled: edit === 'paste' || selection, run: () => run(edit) })];
		});
		if (actions.length) {
			const rect = host.getBoundingClientRect();
			this.contextMenu.showContextMenu({ getActions: () => actions, getAnchor: () => ({ x: rect.left + x, y: rect.top + y }) });
		}
	}
}

function validRequestId(id: unknown): id is string {
	return typeof id === 'string' && id.length > 0 && id.length <= 128;
}
