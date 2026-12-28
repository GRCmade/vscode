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

// Stroke centre lines on an 8 × 12 physical pixel grid. The tray image is drawn in
// the main process, without loading fonts or starting a renderer just for a count.
const badgeGlyphs = [
	[4, 1, 2.3, 1.6, 1.3, 3.4, 1, 6, 1.3, 8.6, 2.3, 10.4, 4, 11, 5.7, 10.4, 6.7, 8.6, 7, 6, 6.7, 3.4, 5.7, 1.6, 4, 1],
	[1.8, 3.2, 4.6, 1.2, 4.6, 10.8],
	[1.2, 3.5, 2, 1.9, 3.5, 1.1, 5.1, 1.2, 6.4, 2.1, 6.9, 3.6, 6.3, 5.4, 1.1, 10.8, 7, 10.8],
	[1.3, 2.7, 2.4, 1.5, 4.1, 1.1, 5.8, 1.5, 6.7, 2.7, 6.6, 4.2, 5.4, 5.5, 3.5, 5.8, 5.6, 6.1, 6.9, 7.4, 6.9, 9, 5.8, 10.5, 4, 11, 2.2, 10.5, 1, 9.2],
	[5.7, 10.9, 5.7, 1.1, 5.1, 1.1, 1, 7.5, 1, 8, 7.1, 8],
	[6.5, 1.2, 1.8, 1.2, 1.4, 5.9, 3, 5.1, 4.8, 5, 6.3, 5.9, 7, 7.6, 6.6, 9.5, 5.5, 10.5, 3.9, 11, 2.2, 10.6, 1.1, 9.3],
	[6.4, 2.3, 5.2, 1.3, 3.5, 1.2, 2, 2.3, 1.2, 4.4, 1, 7.5, 1.8, 9.8, 3.3, 10.9, 5.2, 10.8, 6.7, 9.4, 7, 7.4, 6.1, 5.8, 4.5, 5, 2.5, 5.4, 1.1, 7],
	[1, 1.3, 7, 1.3, 3, 10.8],
	[4, 5.7, 2.2, 5.1, 1.4, 3.5, 2, 1.9, 4, 1, 6, 1.9, 6.6, 3.5, 5.8, 5.1, 4, 5.7, 2, 6.4, 1, 8.4, 1.9, 10.2, 4, 11, 6.1, 10.2, 7, 8.4, 6, 6.4, 4, 5.7],
	[1.6, 9.7, 2.8, 10.7, 4.5, 10.8, 6, 9.7, 6.8, 7.6, 7, 4.5, 6.2, 2.2, 4.7, 1.1, 2.8, 1.2, 1.3, 2.6, 1, 4.6, 1.9, 6.2, 3.5, 7, 5.5, 6.6, 6.9, 5],
	[1, 6, 7, 6, 4, 6, 4, 3, 4, 9],
];

function strokeCoverage(points: number[], x: number, y: number, scale: number): number {
	let distance = Infinity;
	for (let i = 2; i < points.length; i += 2) {
		const dx = points[i] - points[i - 2], dy = points[i + 1] - points[i - 1];
		const px = x - points[i - 2], py = y - points[i - 1];
		const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
		distance = Math.min(distance, (px - dx * t) ** 2 + (py - dy * t) ** 2);
	}
	return Math.max(0, Math.min(1, 0.5 + (1.05 - Math.sqrt(distance)) * scale));
}

function withBadge(image: NativeImage, label: string): NativeImage {
	const scaleFactor = 2;
	const height = isMacintosh ? 36 : 32;
	const original = image.toBitmap({ scaleFactor });
	if (original.length !== height * height * 4) { return image; }

	// macOS tints a single template, including the negative space inside the count.
	// Extend its canvas, leaving the entire brand mark intact. A taskbar icon has a
	// fixed canvas, so the colored badge sits in its bottom-right corner instead.
	const diameter = isMacintosh ? 28 : 18;
	const badgeWidth = (isMacintosh ? [0, 28, 36, 48] : [0, 18, 24, 32])[label.length];
	const start = isMacintosh ? height + 2 : height - badgeWidth;
	const top = isMacintosh ? (height - diameter) / 2 : height - diameter;
	const width = isMacintosh ? start + badgeWidth + 2 : height;
	const pixels = isMacintosh ? Buffer.alloc(width * height * 4) : original;
	if (isMacintosh) {
		for (let y = 0; y < height; y++) {
			original.copy(pixels, y * width * 4, y * height * 4, (y + 1) * height * 4);
		}
	}

	const scale = isMacintosh ? 1.45 : 1;
	const radius = diameter / 2;
	const ink = [0x3b, 0x29, 0xe0, 0xff]; // premultiplied BGRA
	const digits = [...label].map(char => badgeGlyphs[char === '+' ? 10 : Number(char)]);
	const textLeft = start + (badgeWidth - (digits.length * 9 - 1) * scale) / 2;
	for (let y = top; y < top + diameter; y++) {
		for (let x = start; x < start + badgeWidth; x++) {
			const dx = Math.max(start + radius - x - 0.5, x + 0.5 - (start + badgeWidth - radius), 0);
			const dy = y + 0.5 - (top + radius);
			const alpha = Math.max(0, Math.min(1, radius + 0.5 - Math.sqrt(dx * dx + dy * dy)));
			if (!alpha) { continue; }
			const offset = (y * width + x) * 4;
			const u = (x + 0.5 - textLeft) / scale;
			const index = Math.floor(u / 9);
			const coverage = digits[index] ? strokeCoverage(digits[index], u - index * 9, dy / scale + 6, scale) : 0;
			if (isMacintosh) {
				pixels[offset + 3] = Math.round(255 * alpha * (1 - coverage));
			} else {
				for (let c = 0; c < 4; c++) {
					const color = ink[c] + (255 - ink[c]) * coverage;
					pixels[offset + c] = Math.round(pixels[offset + c] * (1 - alpha) + color * alpha);
				}
			}
		}
	}
	const result = nativeImage.createFromBitmap(pixels, { width, height, scaleFactor });
	if (isMacintosh) { result.setTemplateImage(true); }
	return result;
}

export interface IStudioTray extends IDisposable {
	setNotifications(notices: IStudioTrayNotifications, reset?: boolean): void;
}

export function createStudioTray(show: () => void, quit: () => void, markAll: () => Promise<boolean>, open: (id?: string, details?: boolean) => Promise<boolean>, clearRead: () => void, onError: (error: unknown) => void): IStudioTray {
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
	let nativeLabel = '';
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
				const nextImage = label ? withBadge(image, label) : image;
				tray.setImage(nextImage);
				// If the platform returned a different bitmap representation, retain a native count.
				const fallback = isMacintosh && nextImage === image ? label : '';
				if (nativeLabel !== fallback) {
					tray.setTitle(fallback, { fontType: 'monospacedDigit' });
					nativeLabel = fallback;
				}
			}
			tray.setToolTip(count ? zh ? `SteamHarness Studio · ${count} 条未读消息` : `SteamHarness Studio · ${count} unread` : 'SteamHarness Studio');
		},
	};
}
