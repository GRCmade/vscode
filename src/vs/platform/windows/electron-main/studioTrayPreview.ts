/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { BrowserWindow, Rectangle, screen } from 'electron';
import { FileAccess } from '../../../base/common/network.js';
import { isLinux, isMacintosh } from '../../../base/common/platform.js';
import { getNLSLanguage } from '../../../nls.js';
import type { IStudioTrayNotifications, IStudioTrayPreview } from '../common/studioTrayNotifications.js';

// Keep the native frame and its sandboxed document on the same pixel grid. Windows
// needs a transparent gutter for the shadow, macOS draws its own outside the panel.
const platform = isMacintosh ? 'mac' : isLinux ? 'linux' : 'win';
const layout = { header: 52, footer: 44, row: isMacintosh ? 64 : 66, padding: 4, inset: platform === 'win' ? 10 : 0 };

function previewBounds(anchor: Rectangle, workArea: Rectangle, rows: number): Rectangle {
	const gap = layout.inset ? 2 : 6;
	const width = Math.min((isMacintosh ? 368 : 380) + 2 * layout.inset, workArea.width - gap * 2);
	const chrome = layout.header + layout.footer + 2 * (layout.padding + layout.inset + 1);
	const height = Math.min(chrome + Math.min(5, Math.max(rows, 1)) * layout.row, workArea.height - gap * 2);
	const bottom = workArea.y + workArea.height;
	const below = anchor.y + anchor.height + gap;
	const above = anchor.y - height - gap;
	const preferBelow = below + height <= bottom || bottom - below > anchor.y - workArea.y;
	const left = isMacintosh ? anchor.x + Math.round((anchor.width - width) / 2) : anchor.x + anchor.width - width + layout.inset;
	return {
		x: Math.max(workArea.x + gap, Math.min(left, workArea.x + workArea.width - width - gap)),
		y: Math.max(workArea.y + gap, Math.min(preferBelow ? below : above, bottom - height - gap)),
		width,
		height,
	};
}

export class StudioTrayPreview {
	private readonly window: BrowserWindow;
	private readonly anchor: Rectangle;
	private readonly labels: IStudioTrayPreview['labels'];
	private readonly language = getNLSLanguage()?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
	private ready = false;
	private busy = false;

	constructor(anchor: Rectangle | undefined, private notices: IStudioTrayNotifications, markAll: () => Promise<boolean>, open: (id?: string, details?: boolean) => Promise<boolean>, onClose: () => void, onError: (error: unknown) => void) {
		// The default session only serves trusted app resources over the workbench protocol.
		// Keep the escaped URL for the exact main-frame sender check below.
		const url = FileAccess.asBrowserUri('vs/platform/windows/electron-browser/studioTrayPreview.html').toString();
		this.anchor = anchor && anchor.width > 0 && anchor.height > 0 ? anchor : { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
		this.labels = this.language === 'zh-CN' ? {
			title: '未读通知', readAll: '全部已读', reading: '正在标记…', center: '打开通知中心',
			now: '刚刚', yesterday: '昨天', chatOnly: '请打开会话阅读聊天消息',
			noPreview: '请在通知中心查看未读消息。', failed: '未能将全部通知标为已读，请重试。', openFailed: '无法打开，请重试。',
		} : {
			title: 'Unread notifications', readAll: 'Mark all as read', reading: 'Marking…', center: 'Open notification center',
			now: 'Just now', yesterday: 'Yesterday', chatOnly: 'Open conversations to read chat messages',
			noPreview: 'View unread items in the notification center.', failed: 'Could not mark all notifications as read. Try again.', openFailed: 'Could not open. Try again.',
		};
		const win = this.window = new BrowserWindow({
			...this.bounds(),
			title: this.labels.title, show: false, frame: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
			skipTaskbar: true, alwaysOnTop: true, backgroundColor: '#00000000',
			...(isMacintosh ? { type: 'panel', vibrancy: 'popover', visualEffectState: 'active', roundedCorners: true, hasShadow: true }
				: { transparent: true, hasShadow: platform !== 'win' }),
			webPreferences: {
				preload: FileAccess.asFileUri('vs/platform/windows/electron-browser/preload-studioTrayPreview.js').fsPath,
				sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
			},
		});
		win.on('closed', onClose);
		win.on('blur', () => this.close());
		const fail = (error: unknown) => {
			if (!win.isDestroyed()) { this.close(); onError(error); }
		};
		win.webContents.on('preload-error', (_event, _path, error) => fail(error));
		win.webContents.on('render-process-gone', (_event, { reason }) => {
			if (this.ready) { this.close(); }
			else { fail(new Error(`Studio tray preview renderer exited: ${reason}`)); }
		});
		win.webContents.on('will-frame-navigate', event => event.preventDefault());
		win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
		win.webContents.on('before-input-event', (event, input) => {
			if (input.type === 'keyDown' && input.key === 'Escape' && !input.control && !input.meta && !input.alt && !input.shift) {
				event.preventDefault();
				this.close();
			} else if (input.type === 'keyDown' && input.key.toLowerCase() === 'c' && (isMacintosh ? input.meta && !input.control : input.control && !input.meta) && !input.alt && !input.shift) {
				event.preventDefault();
				win.webContents.copy();
			}
		});
		const allowed = (event: Electron.IpcMainInvokeEvent) => this.ready && !this.busy && !win.isDestroyed() && win.isVisible() &&
			!!event.senderFrame && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === url;
		const navigate = async (event: Electron.IpcMainInvokeEvent, id?: string, details?: boolean) => {
			if (!allowed(event)) { return false; }
			this.busy = true;
			try {
				const opened = await open(id, details);
				if (opened) { this.close(); }
				return opened;
			} finally {
				this.busy = false;
				if (!this.notices.count) { this.close(); }
			}
		};
		win.webContents.ipc.handle('vscode:studioTray:open', (event, id: unknown, details?: unknown) => {
			if (typeof id !== 'string' || !this.notices.items.some(item => item.id === id)) { return false; }
			return navigate(event, id, details === true);
		});
		win.webContents.ipc.handle('vscode:studioTray:center', event => navigate(event));
		win.webContents.ipc.handle('vscode:studioTray:readAll', async event => {
			if (!allowed(event) || !this.notices.count || !this.notices.canMarkRead) { return false; }
			this.busy = true;
			try {
				return await markAll();
			} finally {
				this.busy = false;
				if (!this.notices.count) { this.close(); }
			}
		});
		void win.loadURL(url).then(() => {
			if (!win.isDestroyed()) {
				this.render();
				win.show();
				this.ready = true;
			}
		}).catch(fail);
	}

	private bounds(): Rectangle {
		const { x, y, width, height } = this.anchor;
		const display = screen.getDisplayNearestPoint({ x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) });
		return previewBounds(this.anchor, display.workArea, this.notices.items.length);
	}

	private render(): void {
		const state: IStudioTrayPreview = { ...this.notices, platform, layout, language: this.language, labels: this.labels };
		this.window.setBounds(this.bounds());
		this.window.webContents.send('vscode:studioTray:preview', state);
	}

	update(notices: IStudioTrayNotifications): void {
		this.notices = notices;
		if (!notices.count && !this.busy) { this.close(); }
		else if (this.ready && !this.window.isDestroyed()) { this.render(); }
	}

	close(): void {
		if (!this.window.isDestroyed()) { this.window.destroy(); }
	}
}
