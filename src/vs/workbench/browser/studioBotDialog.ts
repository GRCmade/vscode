/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { generateUuid } from '../../base/common/uuid.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';
import './media/studioBotDialog.css';

export interface StudioBotDialogOutlet {
	readonly surface: HTMLElement;
	readonly lifetime: DisposableStore;
	setPage(title?: string, back?: () => void): void;
	ready(): void;
	fail(reason?: 'untrusted' | 'busy' | 'storage'): void;
	close(): void;
}
const credentialOutlets = new Map<string, StudioBotDialogOutlet>();

/** Pair an async credential request with its own native frame, never the currently selected project. */
export function mountStudioCredentials(outlet: StudioBotDialogOutlet, open: (key: string) => Promise<unknown>): void {
	const key = generateUuid(); credentialOutlets.set(key, outlet);
	outlet.lifetime.add(toDisposable(() => credentialOutlets.delete(key)));
	const deadline = outlet.lifetime.add(new RunOnceScheduler(() => { if (credentialOutlets.has(key)) { outlet.fail(); } }, 15_000));
	deadline.schedule();
	void open(key).then(result => {
		if (credentialOutlets.has(key)) { outlet.fail(result === 'untrusted' || result === 'busy' || result === 'storage' ? result : undefined); }
	}, () => { if (!outlet.lifetime.isDisposed) { outlet.fail(); } });
}

export function takeStudioCredentialOutlet(key: string): StudioBotDialogOutlet | undefined {
	const outlet = credentialOutlets.get(key); credentialOutlets.delete(key);
	return outlet?.lifetime.isDisposed ? undefined : outlet;
}

/** The frame, title and dismiss control stay in place while a management view changes state. */
export function createStudioBotDialog(title: string, subject: string, glyph: string, kind: string, close: () => void, t: StudioLabel) {
	const dialog = element('dialog', 'studio-bot-dialog');
	dialog.dataset.kind = kind;
	const header = element('header', 'studio-bot-dialog-head'), mark = element('span', 'studio-bot-dialog-mark');
	mark.append(icon(glyph));
	const identity = element('div', 'studio-bot-dialog-identity'), heading = element('h2', '', title);
	heading.id = `studio-bot-dialog-${generateUuid()}`;
	dialog.setAttribute('aria-labelledby', heading.id);
	identity.append(heading);
	if (subject) { const sub = element('p', '', subject); sub.title = subject; identity.append(sub); }
	const dismiss = button('', 'close', close, 'studio-bot-dialog-dismiss');
	dismiss.title = t('Close', '关闭'); dismiss.setAttribute('aria-label', dismiss.title);
	const back = element('button', 'studio-bot-dialog-back');
	back.type = 'button'; back.append(icon('arrow-left'), title);
	back.setAttribute('aria-label', t(`Back to ${title}`, `返回${title}`));
	header.append(mark, identity, dismiss);
	const body = element('div', 'studio-bot-dialog-body');
	dialog.append(header, body);
	const setPage = (pageTitle = title, onBack?: () => void) => {
		heading.textContent = pageTitle;
		if (onBack) { header.prepend(back); } else { back.remove(); }
		back.onclick = onBack ?? null;
	};
	return { dialog, body, dismiss, setPage };
}
