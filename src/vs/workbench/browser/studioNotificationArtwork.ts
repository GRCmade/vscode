/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { StudioTrayIcon } from '../../platform/windows/common/studioTrayNotifications.js';
import type { StudioNotice } from './studioNotificationInbox.js';
import { element, icon, picture } from './studioUiElements.js';

const symbols: Record<StudioTrayIcon, string> = {
	library: 'package', store: 'extensions', collaboration: 'organization', system: 'bell', security: 'shield',
	billing: 'credit-card', models: 'sparkle', chat: 'comment-discussion', download: 'cloud-download', update: 'sync',
	success: 'pass', failure: 'error', attention: 'warning', stopped: 'stop-circle',
};

export function noticeIcon({ category, origin, level, kind, task }: StudioNotice): StudioTrayIcon {
	if (origin === 'chat') { return 'chat'; }
	if (level === 'urgent') { return 'attention'; }
	if (origin !== 'local') { return category; }
	if (task === 'open') { return 'attention'; }
	switch (kind) {
		case 'failed': case 'transferFailed': case 'interrupted': case 'timed_out': case 'missed': return 'failure';
		case 'aborted': case 'cancelled': return 'stopped';
		case 'download': case 'install': return 'download';
		case 'update': return 'update';
		case 'success': case 'schedule': case 'installed': return 'success';
		default: return category;
	}
}

/** Only host-rendered project cards and already resolved IM images. No network or file loads. */
export function noticeAvatar(item: StudioNotice): string | undefined {
	const src = item.avatarUrl;
	return (item.origin === 'chat' || item.origin === 'local') && typeof src === 'string' && src.length <= 512 * 1024
		&& /^data:image\/(?:svg\+xml(?:;base64)?|(?:png|jpeg|webp|gif|avif);base64),/.test(src) ? src : undefined;
}

export function noticeMark(item: StudioNotice): HTMLElement {
	const mark = element('span', 'lp-notice-mark');
	const type = noticeIcon(item);
	mark.dataset.icon = type;
	mark.setAttribute('aria-hidden', 'true');
	const src = noticeAvatar(item);
	if (src) {
		const img = picture(src);
		img.onerror = () => img.remove();
		mark.append(img);
	}
	mark.append(icon(symbols[type] ?? 'bell'));
	return mark;
}
