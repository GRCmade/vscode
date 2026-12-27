/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Menu, type NativeImage, nativeImage, Tray } from 'electron';
import { isLinux, isMacintosh } from '../../../base/common/platform.js';
import { IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { getNLSLanguage } from '../../../nls.js';
import { emptyStudioTrayNotifications, IStudioTrayNotifications } from '../common/studioTrayNotifications.js';
import { StudioTrayPreview } from './studioTrayPreview.js';

// 2x SteamHarness Studio brand assets embedded for packaged builds.
// The macOS template uses the standalone Vortex Core mark as a solid silhouette.
const templatePng = 'iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAACiElEQVR42u3XW4iNURQH8J+7cWfw4FZCQowk1+SSFImSe3JNPJBJeBlyK+VBUR4kD0JEypuSKOFdIfIgJhkGT+TO8bKmvk7fd+acY8yDzqrd115r7bX+39p7rb02FarQf0Zt/nL9UPRDD7zFM3xr7Z8YgX14hVze+IkbWNSagNrGtwq7IiK5lHEqdqAavf4FkC5Ygc0YmOCvyACUw+rQOYjRLQlmLT4kHH3C4oT8boEowXTUY3BLgKnLcPYVY0Nnf4bOoZAPifndv02kJfhdYEsuht6ODPnEkM9K8DaWC6Y7GguAyUWqw8kU2ZmErXMJ/pNyo7S/GTBNowpvUsB0CDtbUtZMLadgvohacwRrUJtyeD9hOB7gJa5gNvpgDq5m/MT2UgFNwE30TJFtwJcwfCt442PAiSKierRUQAvjL0Xop2B+opZsxS/Mw4WEo/Oh1xyg2lIB9Y3vqpSD/TiuhjERlXxnNVEIs8B8x8hyDvUY/Chg+EABQGMD9MOUrFwW9vuVCmhXEaGfH9vUND+HBVG7toSdUbG1k9A+eNVxLEqiY0UAOh66NTHgTsi+RALkU2/cTiRB0VSbAeIyZsYNPhfXojw8itbkc57+fezEusiu13hezhmalmf4NzaFrGNe9c2hAd2KLKZ15XaTTxNGziZkZ1OcnAjZ+2bANKBruffZpoShGcGbnOFoW8gvFQDzq5zDnB+le2FsUPAOZzjbG/Jx0ZrkUrZ8T0v0Q4OjuZoW89MZgO4k1iyOe65J1oiVLdkxjo7qKy7arC1ZnlgzAOuxFJ3/RU/dKwpam2hN0wB9w+7ov6Fda74+FuJ6PH3ygdXHU2lEaz8UoROGoT8+4l0AqlCFKgR/AAflTxdC/ID4AAAAAElFTkSuQmCC';
const colorPng = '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';

// Windows and Linux trays do not support a separate title. Render the count at
// the icon's native 2x resolution without depending on installed font metrics.
const badgeGlyphs = ['111101101101111', '010110010010111', '111001111100111', '111001111001111', '101101111001001', '111100111001111', '111100111101111', '111001010010010', '111101111101111', '111101111001111', '000010111010000'];

function withBadge(image: NativeImage, label: string): NativeImage {
	const scaleFactor = 2;
	const size = image.getSize(scaleFactor); // Logical size; the bitmap is in physical pixels.
	const width = size.width * scaleFactor;
	const height = size.height * scaleFactor;
	const pixels = image.toBitmap({ scaleFactor });
	const left = width - label.length * 8 - 2;
	const top = height - 14;
	if (left < 0 || top < 0 || pixels.length !== width * height * 4) { return image; }
	const put = (x: number, y: number, rgb: number) => pixels.writeUInt32LE(0xff000000 + rgb, (y * width + x) * 4);
	for (let y = top; y < height; y++) {
		for (let x = left; x < width; x++) {
			// Bitmap bytes are BGRA; paint fully opaque pixels over the original icon.
			const dx = Math.max(left + 3 - x, x - (width - 4), 0);
			const dy = Math.max(top + 3 - y, y - (height - 4), 0);
			if (dx * dx + dy * dy <= 9) { put(x, y, 0xb42332); }
		}
	}
	for (let i = 0; i < label.length; i++) {
		const glyph = badgeGlyphs[label[i] === '+' ? 10 : Number(label[i])];
		for (let cell = 0; cell < glyph.length; cell++) {
			if (glyph[cell] === '0') { continue; }
			const x = left + 2 + i * 8 + (cell % 3) * 2;
			const y = top + 2 + Math.floor(cell / 3) * 2;
			put(x, y, 0xffffff); put(x + 1, y, 0xffffff);
			put(x, y + 1, 0xffffff); put(x + 1, y + 1, 0xffffff);
		}
	}
	return nativeImage.createFromBitmap(pixels, { width, height, scaleFactor });
}

export interface IStudioTray extends IDisposable {
	setNotifications(notices: IStudioTrayNotifications, reset?: boolean): void;
}

export function createStudioTray(show: () => void, quit: () => void, markAll: () => Promise<boolean>, open: (id: string) => Promise<boolean>, clearRead: () => void, onError: (error: unknown) => void): IStudioTray {
	const zh = getNLSLanguage()?.toLowerCase().startsWith('zh');
	const image = nativeImage.createFromBuffer(Buffer.from(isMacintosh ? templatePng : colorPng, 'base64'), { scaleFactor: 2 });
	if (isMacintosh) { image.setTemplateImage(true); }
	const tray = new Tray(image);
	const menu = Menu.buildFromTemplate([
		{ label: zh ? '显示启动台' : 'Show Launchpad', click: show },
		{ label: zh ? '清空已读消息' : 'Clear Read Notifications', click: clearRead },
		{ type: 'separator' },
		{ label: zh ? '退出 SteamHarness Studio' : 'Quit SteamHarness Studio', click: quit },
	]);
	tray.setToolTip('SteamHarness Studio');
	let notices = emptyStudioTrayNotifications;
	let preview: StudioTrayPreview | undefined;
	const openLaunchpadInstead = (error: unknown) => { onError(error); show(); };
	tray.on('click', (_event, bounds) => {
		if (preview) { preview.close(); return; }
		if (!notices.count) { show(); return; }
		try {
			preview = new StudioTrayPreview(bounds, notices, markAll, open, () => { preview = undefined; }, openLaunchpadInstead);
		} catch (error) { openLaunchpadInstead(error); }
	});
	if (isLinux) {
		tray.setContextMenu(menu);
	} else {
		tray.on('right-click', () => { preview?.close(); tray.popUpContextMenu(menu); });
	}
	const lifetime = toDisposable(() => { preview?.close(); tray.destroy(); });
	return {
		dispose: () => lifetime.dispose(),
		setNotifications(next, reset) {
			if (tray.isDestroyed()) { return; }
			const previousCount = notices.count;
			notices = next;
			if (reset) { preview?.close(); }
			else { preview?.update(next); }
			const count = next.count;
			if (previousCount === count) { return; }
			const label = count > 99 ? '99+' : count ? String(count) : '';
			const previous = previousCount > 99 ? '99+' : previousCount ? String(previousCount) : '';
			if (label !== previous) {
				if (isMacintosh) { tray.setTitle(label ? ` ${label}` : ''); }
				else { tray.setImage(label ? withBadge(image, label) : image); }
			}
			tray.setToolTip(count ? zh ? `SteamHarness Studio · ${count} 条未读消息` : `SteamHarness Studio · ${count} unread` : 'SteamHarness Studio');
		},
	};
}
