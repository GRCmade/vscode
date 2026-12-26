/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { button, element, icon } from './studioUiElements.js';

interface HoverTarget {
	origin: HTMLElement;
	focus: HTMLElement;
	render(card: HTMLElement): void;
}

/** One top-layer card per sidebar, including over embedded project surfaces. */
export class WorkbenchHover extends Disposable {
	private readonly card = element('div', 'lp-workbench-tip');
	private readonly targets = new WeakMap<HTMLElement, HoverTarget>();
	private current?: HoverTarget;
	private pending?: HoverTarget;
	private dragging = false;
	private distance?: number;
	private readonly show = this._register(new RunOnceScheduler(() => this.present(), 520));
	private readonly dismiss = this._register(new RunOnceScheduler(() => this.hide(), 480));

	constructor(rail: HTMLElement) {
		super();
		this.card.popover = 'manual';
		rail.append(this.card);
		this.card.onpointerenter = () => this.keep();
		this.card.onpointerleave = () => {
			if (!this.card.contains(rail.ownerDocument.activeElement)) { this.dismiss.schedule(); }
		};
		this._register(addDisposableListener(this.card, 'focusin', () => this.keep()));
		this._register(addDisposableListener(this.card, 'focusout', event => {
			if (!(event.relatedTarget instanceof Node && this.card.contains(event.relatedTarget)) && !this.card.matches(':hover')) { this.dismiss.schedule(); }
		}));
		this._register(addDisposableListener(this.card, 'click', event => {
			const selection = this.card.ownerDocument.getSelection();
			if (event.detail && selection && !selection.isCollapsed && this.card.contains(selection.anchorNode)) {
				event.preventDefault(); event.stopPropagation();
			}
		}, true));
		this._register(addDisposableListener(rail, 'scroll', event => {
			if (event.target !== this.card) { this.hide(); }
		}, true));
		this._register(addDisposableListener(rail.ownerDocument, 'keydown', event => {
			if (event.key !== 'Escape') { return; }
			const origin = this.card.contains(rail.ownerDocument.activeElement) ? this.current?.focus : undefined;
			this.hide();
			if (origin) { event.preventDefault(); event.stopPropagation(); origin.focus({ preventScroll: true }); }
		}, true));
		this._register(addDisposableListener(rail.ownerDocument, 'pointerdown', event => {
			if (!this.card.contains(event.target as Node)) { this.hide(); }
		}, true));
		this._register(addDisposableListener(rail.ownerDocument, 'pointermove', event => {
			if (this.distance === undefined || !this.current) { return; }
			const next = this.distanceToCard(event);
			// Crossing neighbouring rows diagonally is not an intent to switch to them.
			if (next < this.distance) {
				if (this.pending) { this.show.schedule(420); }
				else { this.dismiss.schedule(); }
			}
			this.distance = next;
		}, true));
	}

	private distanceToCard(event: PointerEvent): number {
		const bounds = this.card.getBoundingClientRect();
		return Math.hypot(Math.max(0, bounds.left - event.clientX, event.clientX - bounds.right),
			Math.max(0, bounds.top - event.clientY, event.clientY - bounds.bottom));
	}

	private keep(): void {
		this.dismiss.cancel(); this.show.cancel();
		this.pending = undefined; this.distance = undefined;
	}

	setDragging(active: boolean): void {
		this.dragging = active;
		if (active) { this.hide(); }
	}

	bind(origin: HTMLElement, render: (card: HTMLElement) => void): void {
		const focus = origin instanceof HTMLButtonElement ? origin : origin.querySelector('button') ?? origin;
		const target = { origin, focus, render };
		this.targets.set(focus, target);
		focus.setAttribute('aria-keyshortcuts', [focus.getAttribute('aria-keyshortcuts'), 'Alt+Enter'].filter(Boolean).join(' '));
		origin.removeAttribute('title');
		origin.addEventListener('pointerenter', event => {
			if (this.dragging || event.buttons || event.pointerType === 'touch') { return; }
			if (this.current === target) { this.keep(); return; }
			this.dismiss.cancel();
			this.pending = target;
			this.show.schedule(this.current ? 420 : 520);
		});
		origin.addEventListener('pointerleave', event => {
			if (this.pending === target) { this.show.cancel(); this.pending = undefined; }
			if (this.current && !this.card.contains(origin.ownerDocument.activeElement)) {
				this.distance = this.distanceToCard(event);
				this.dismiss.schedule();
			}
		});
		focus.addEventListener('keydown', event => {
			if (event.key !== 'Enter' || !event.altKey || event.shiftKey || event.metaKey || event.ctrlKey || this.dragging) { return; }
			event.preventDefault(); event.stopPropagation();
			this.keep(); this.pending = target; this.present();
			this.card.querySelector('button')?.focus({ preventScroll: true });
		});
	}

	/** A live history refresh replaces row elements. Rebind the same card rather than closing it mid-flight. */
	refresh(tree: HTMLElement): void {
		const find = (target: HoverTarget) => {
			const key = target.focus.dataset.chatFocus;
			const focus = key && tree.querySelector<HTMLElement>(`[data-chat-focus="${CSS.escape(key)}"]`);
			return focus && focus.getClientRects().length ? this.targets.get(focus) : undefined;
		};
		if (this.pending) { this.pending = find(this.pending); }
		if (!this.current) { return; }
		const next = find(this.current);
		if (!next) { this.hide(); return; }
		const focused = Array.from(this.card.querySelectorAll('button')).findIndex(b => b === this.card.ownerDocument.activeElement);
		const scroll = this.card.scrollTop;
		this.current = next;
		this.card.replaceChildren();
		next.render(this.card);
		this.card.scrollTop = scroll;
		if (focused >= 0) { this.card.querySelectorAll('button')[focused]?.focus({ preventScroll: true }); }
	}

	private present(): void {
		const target = this.pending;
		this.keep();
		if (!target?.origin.isConnected || !target.origin.getClientRects().length) { this.hide(); return; }
		this.current = target;
		this.card.replaceChildren();
		target.render(this.card);
		const bounds = target.origin.getBoundingClientRect();
		const view = target.origin.ownerDocument.documentElement;
		if (!this.card.matches(':popover-open')) { this.card.showPopover(); }
		this.card.scrollTop = 0;
		const width = this.card.offsetWidth, height = this.card.offsetHeight;
		const x = bounds.right + 6, y = x + width <= view.clientWidth ? bounds.top : bounds.bottom + 6;
		this.card.style.left = Math.max(6, Math.min(x, view.clientWidth - width - 8)) + 'px';
		this.card.style.top = Math.max(6, Math.min(y, view.clientHeight - height - 8)) + 'px';
	}

	hide(): void {
		this.keep();
		if (this.card.matches(':popover-open')) { this.card.hidePopover(); }
		this.card.replaceChildren();
		this.current = undefined;
	}

	override dispose(): void { this.hide(); this.card.remove(); super.dispose(); }
}

export function tipLine(glyph: string, text: string, action?: () => void): HTMLElement {
	const row = action ? button('', '', action, 'lp-tip-line lp-tip-action') : element('div', 'lp-tip-line');
	row.append(icon(glyph), element('span', '', text));
	return row;
}
