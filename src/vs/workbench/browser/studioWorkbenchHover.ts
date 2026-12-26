/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { element, icon } from './studioUiElements.js';

/** One top-layer card per sidebar, including over embedded project surfaces. */
export class WorkbenchHover extends Disposable {
	private readonly card = element('div', 'lp-workbench-tip');
	private origin?: HTMLElement;
	private build?: () => void;
	private readonly show = this._register(new RunOnceScheduler(() => this.present(), 320));
	private readonly dismiss = this._register(new RunOnceScheduler(() => this.hide(), 170));

	constructor(rail: HTMLElement) {
		super();
		this.card.popover = 'manual';
		rail.append(this.card);
		this.card.onpointerenter = () => this.dismiss.cancel();
		this.card.onpointerleave = () => this.dismiss.schedule();
		this._register(addDisposableListener(rail, 'scroll', event => {
			if (event.target !== this.card) { this.hide(); }
		}, true));
		this._register(addDisposableListener(rail.ownerDocument, 'keydown', event => { if (event.key === 'Escape') { this.hide(); } }));
		this._register(addDisposableListener(rail.ownerDocument, 'pointerdown', event => {
			if (!this.card.contains(event.target as Node)) { this.hide(); }
		}, true));
	}

	bind(origin: HTMLElement, render: (card: HTMLElement) => void): void {
		origin.removeAttribute('title');
		origin.addEventListener('pointerenter', event => {
			if (event.pointerType === 'touch') { return; }
			this.hide();
			this.origin = origin;
			this.build = () => render(this.card);
			this.show.schedule();
		});
		origin.addEventListener('pointerleave', () => {
			if (this.origin === origin) { this.show.cancel(); this.dismiss.schedule(); }
		});
	}

	private present(): void {
		const node = this.origin;
		if (!node?.isConnected || !node.getClientRects().length || !this.build) { return; }
		this.build();
		const bounds = node.getBoundingClientRect();
		const view = node.ownerDocument.documentElement;
		this.card.showPopover();
		const width = this.card.offsetWidth, height = this.card.offsetHeight;
		const x = bounds.right + 8, y = x + width <= view.clientWidth ? bounds.top : bounds.bottom + 6;
		this.card.style.left = Math.max(6, Math.min(x, view.clientWidth - width - 8)) + 'px';
		this.card.style.top = Math.max(6, Math.min(y, view.clientHeight - height - 8)) + 'px';
	}

	hide(): void {
		this.show.cancel(); this.dismiss.cancel();
		if (this.card.matches(':popover-open')) { this.card.hidePopover(); }
		this.card.replaceChildren();
		this.origin = this.build = undefined;
	}

	override dispose(): void { this.hide(); this.card.remove(); super.dispose(); }
}

export function tipLine(glyph: string, text: string): HTMLElement {
	const row = element('div', 'lp-tip-line');
	row.append(icon(glyph), element('span', '', text));
	return row;
}
