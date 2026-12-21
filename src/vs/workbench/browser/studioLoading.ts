/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioLoading.css';
import { element, icon } from './studioUiElements.js';

/** Keep the progress track and decoded image when a loading target gets a more precise label. */
export class StudioLoading {
	readonly element = element('div', 'studio-loading');
	private readonly mark = element('div', 'lp-transition-mark');
	private readonly name = element('strong', 'lp-transition-name');
	private readonly status = element('span', 'lp-transition-status');
	private markKey?: string;

	constructor() {
		const track = element('div', 'lp-transition-track');
		track.ariaHidden = 'true';
		this.element.setAttribute('role', 'status');
		this.element.setAttribute('aria-live', 'polite');
		this.element.setAttribute('aria-atomic', 'true');
		this.element.append(this.mark, this.name, this.status, track);
	}

	update(title: string, message: string, glyph: string, renderMark?: () => HTMLElement): HTMLElement {
		if (this.markKey !== glyph) {
			this.markKey = glyph;
			this.mark.replaceChildren(renderMark ? renderMark() : icon(glyph));
		}
		if (this.name.textContent !== title) { this.name.textContent = this.name.title = title; }
		if (this.status.textContent !== message) { this.status.textContent = message; }
		return this.element;
	}
}

/** For a subsection that can load independently of the rest of the page. */
export function loadingStatus(message: string): HTMLElement {
	const status = element('span', 'studio-loading-inline');
	status.append(icon('loading codicon-modifier-spin'), message);
	return status;
}

/** Preserve the button's accessible name and layout while the action is in flight. */
export function setActionLoading(button: HTMLButtonElement, busy: boolean): void {
	button.classList.toggle('studio-loading-action', busy);
	if (busy) { button.setAttribute('aria-busy', 'true'); }
	else { button.removeAttribute('aria-busy'); }
}

/** Prevent a blank overlay from covering its host's status before the first ready message. */
export function setOverlayLoading(container: HTMLElement, loading: boolean): void {
	container.style.opacity = loading ? '0' : '';
	container.inert = loading;
}
