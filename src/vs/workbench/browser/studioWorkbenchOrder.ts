/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, isHTMLElement, sharedMutationObserver } from '../../base/browser/dom.js';
import { status } from '../../base/browser/ui/aria/aria.js';
import { mainWindow } from '../../base/browser/window.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { element, type StudioLabel } from './studioUiElements.js';

type Section = 'projects' | 'pinned' | 'pinned-chats';
interface Item { section: Section; key: string }

/** A project travels with its tools and any expanded history. */
function orderLine(row: HTMLElement): HTMLElement {
	return row.closest<HTMLElement>('.lp-index-line,.lp-chat-row,.lp-workbench-project-row') ?? row;
}

/** Keep hit testing in the original layout, independent of the animated positions. */
class OrderPreview {
	private readonly slot = element('div', 'lp-order-slot');
	private readonly lines;
	private readonly source;
	private readonly stride: number;
	private readonly scrollTop: number;
	index: number;

	constructor(rows: HTMLElement[], private readonly from: number, private readonly scroll: HTMLElement) {
		this.index = from;
		this.scrollTop = scroll.scrollTop;
		this.lines = rows.map(row => {
			const line = orderLine(row);
			return { row, line, box: line.getBoundingClientRect() };
		});
		this.source = this.lines[from];
		const { line, box } = this.source;
		this.stride = box.height + (this.lines[1].box.top - this.lines[0].box.bottom);
		// The spacer keeps the scroll range stable even when dragging past the viewport.
		this.slot.ariaHidden = 'true';
		this.slot.style.height = `${box.height}px`;
		line.before(this.slot);
		line.style.width = `${box.width}px`;
		line.classList.add('lp-order-source');
	}

	get connected(): boolean { return this.source.line.isConnected; }

	/** Inserting above a neighbour aligns the top edges, inserting below aligns the bottoms. */
	private slotTop(index: number): number {
		const target = this.lines[index].box;
		return index < this.from ? target.top : target.bottom - this.source.box.height;
	}

	private locate(x: number, y: number, top: number): number {
		const first = this.lines[0].box;
		const last = this.lines.length - 1;
		if (x < first.left || x > first.right || y < first.top - 2 || y > this.lines[last].box.bottom + 2) { return this.from; }
		// Use the grabbed row's position, not where on it the pointer landed. Leave a small
		// dead band around each midpoint so a resting pointer can't keep swapping two rows.
		let index = this.index;
		while (index > 0 && top < (this.slotTop(index) + this.slotTop(index - 1)) / 2 - 2) { index--; }
		while (index < last && top > (this.slotTop(index) + this.slotTop(index + 1)) / 2 + 2) { index++; }
		return index;
	}

	update(x: number, y: number, left: number, top: number, inside: boolean): void {
		const scrolled = this.scroll.scrollTop - this.scrollTop;
		const index = inside ? this.locate(x, y + scrolled, top + scrolled) : this.from;
		this.source.line.style.translate = `${left}px ${top}px`;
		if (index === this.index) { return; }
		const previous = this.index;
		this.index = index;
		this.slot.style.translate = `0 ${this.slotTop(index) - this.source.box.top}px`;
		if (index === this.from) { delete this.slot.dataset.orderDrop; }
		else { this.slot.dataset.orderDrop = index < this.from ? 'before' : 'after'; }
		for (let i = Math.min(previous, index); i <= Math.max(previous, index); i++) {
			if (i === this.from) { continue; }
			const { line } = this.lines[i];
			const shift = i >= index && i < this.from ? this.stride : i <= index && i > this.from ? -this.stride : 0;
			if (shift) { line.classList.add('lp-order-slide'); }
			line.style.translate = shift ? `0 ${shift}px` : '';
		}
	}

	positions(): Map<HTMLElement, DOMRect> {
		const positions = new Map<HTMLElement, DOMRect>();
		for (const { row, line } of this.lines) {
			if (line === this.source.line || line.classList.contains('lp-order-slide')) {
				positions.set(row, line.getBoundingClientRect());
			}
		}
		return positions;
	}

	dispose(): void {
		this.slot.remove();
		this.source.line.style.width = '';
		for (const { line } of this.lines) {
			line.classList.remove('lp-order-source', 'lp-order-slide');
			line.style.translate = '';
		}
	}
}

/** Presentation order only. No membership, history or pin timestamps are mutated. */
export class WorkbenchOrder extends Disposable {
	private storageKey = '';
	private readonly ranks = new Map<Section, Map<string, number>>();
	private readonly items = new WeakMap<Node, Item>();
	private readonly gesture = this._register(new MutableDisposable<DisposableStore>());
	private readonly landing = this._register(new MutableDisposable());
	private suppressClick = false;
	private dragging = false;

	constructor(private readonly storage: IStorageService, private readonly t: StudioLabel,
		private readonly change: () => void, private readonly drag: (active: boolean) => void) {
		super();
	}

	setScope(owner: string | null, scope?: string): void {
		const key = 'studio.launchpad.workbench.order:' + JSON.stringify([owner, scope]);
		if (key === this.storageKey) { return; }
		this.cancel();
		this.storageKey = key;
		this.ranks.clear();
		try {
			const saved = this.storage.getObject<Partial<Record<Section, string[]>>>(key, StorageScope.PROFILE, {});
			for (const section of ['projects', 'pinned', 'pinned-chats'] as const) {
				const ids = saved[section];
				if (Array.isArray(ids)) { this.ranks.set(section, new Map(ids.filter(id => typeof id === 'string').map((id, i) => [id, i]))); }
			}
		} catch { /* An unreadable preference must not affect the catalogue. */ }
	}

	position(section: Section, key: string): number | undefined {
		return this.ranks.get(section)?.get(key);
	}

	/** Preserve catalogue order until the first move. Newly pinned items still start at the top. */
	rank(section: Section, key: string): number {
		return this.position(section, key) ?? (section === 'projects' ? Number.MAX_SAFE_INTEGER : -1);
	}

	bind(row: HTMLButtonElement, section: Section, key: string): void {
		this.items.set(row, { section, key });
		row.dataset.orderSection = section;
		const shortcuts = [row.getAttribute('aria-keyshortcuts'), 'Alt+ArrowUp Alt+ArrowDown'];
		row.setAttribute('aria-keyshortcuts', shortcuts.filter(Boolean).join(' '));
		row.ariaDescription = [row.ariaDescription, this.t('Drag to reorder or press Alt+Up/Down.', '拖动排序，或按 Alt + 上下方向键。')].filter(Boolean).join(' ');
	}

	listen(root: HTMLElement, scroll: HTMLElement): void {
		this._register(addDisposableListener(root, 'pointerdown', event => {
			if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) { return; }
			this.suppressClick = false;
			const row = event.target.closest<HTMLElement>('[data-order-section]');
			const item = row && this.items.get(row);
			if (!item || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) { return; }
			const handle = event.target.matches('img,.codicon');
			if (event.pointerType === 'touch' && !handle) { return; }
			this.start(root, scroll, orderLine(row).getBoundingClientRect(), item, event, handle);
		}, true));
		this._register(addDisposableListener(root, 'click', event => {
			if (this.suppressClick && event.detail) {
				this.suppressClick = false; event.stopImmediatePropagation(); event.preventDefault();
			}
		}, true));
		this._register(addDisposableListener(root, 'keydown', event => {
			if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !isHTMLElement(event.target)) { return; }
			const item = this.items.get(event.target);
			if (!item || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) { return; }
			event.preventDefault(); event.stopPropagation();
			const rows = this.rows(root, item.section);
			const index = rows.indexOf(event.target) + (event.key === 'ArrowUp' ? -1 : 1);
			if (this.move(rows, item, index)) {
				const row = this.rows(root, item.section)[index];
				row?.focus({ preventScroll: true });
				row?.scrollIntoView({ block: 'nearest' });
			}
		}, true));
	}

	cancel(): void { this.gesture.clear(); this.landing.clear(); }

	private rows(root: HTMLElement, section: Section): HTMLElement[] {
		const rows: HTMLElement[] = [];
		const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
		for (let row = walker.nextNode(); row; row = walker.nextNode()) {
			if (this.items.get(row)?.section === section && isHTMLElement(row)) { rows.push(row); }
		}
		return rows;
	}

	private move(rows: HTMLElement[], item: Item, index: number): boolean {
		const ids = rows.map(row => this.items.get(row)!.key);
		const from = ids.indexOf(item.key);
		if (from < 0 || index < 0 || index >= ids.length || index === from) { return false; }
		ids.splice(from, 1);
		ids.splice(index, 0, item.key);
		this.ranks.set(item.section, new Map(ids.map((id, i) => [id, i])));
		const value = Object.fromEntries(Array.from(this.ranks, ([section, ranks]) => [section, [...ranks.keys()]]));
		this.storage.store(this.storageKey, value, StorageScope.PROFILE, StorageTarget.MACHINE);
		this.change();
		status(this.t(`Moved to position ${index + 1} of ${ids.length}.`, `已移至第 ${index + 1} 项，共 ${ids.length} 项。`));
		return true;
	}

	/** Rendering a committed move replaces the rows. Continue from their last visible positions. */
	private settle(root: HTMLElement, item: Item, positions: Map<HTMLElement, DOMRect>): void {
		const before = new Map(Array.from(positions, ([row, box]) => [this.items.get(row)!.key, box]));
		const slides: { line: HTMLElement; dx: number; dy: number; lifted: boolean }[] = [];
		for (const row of this.rows(root, item.section)) {
			const key = this.items.get(row)!.key;
			const start = before.get(key);
			if (!start) { continue; }
			const line = orderLine(row);
			const end = line.getBoundingClientRect();
			const dx = start.left - end.left, dy = start.top - end.top;
			if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) { slides.push({ line, dx, dy, lifted: key === item.key }); }
		}
		if (!slides.length) { return; }
		for (const { line, dx, dy } of slides) { line.style.translate = `${dx}px ${dy}px`; }
		void root.offsetWidth; // Flush all starting transforms together.
		for (const { line, lifted } of slides) {
			line.classList.add('lp-order-slide');
			if (lifted) { line.classList.add('lp-order-landing'); }
			line.style.translate = '';
		}
		const landing = this.landing.value = toDisposable(() => {
			for (const { line } of slides) { line.classList.remove('lp-order-slide', 'lp-order-landing'); }
		});
		const transitions = slides.flatMap(({ line }) => line.getAnimations()
			.filter(animation => animation instanceof CSSTransition && animation.transitionProperty === 'translate')
			.map(animation => animation.finished));
		void Promise.allSettled(transitions).then(() => {
			if (this.landing.value === landing) { this.landing.clear(); }
		});
	}

	private start(root: HTMLElement, scroll: HTMLElement, origin: DOMRect, item: Item, down: PointerEvent, handle: boolean): void {
		this.landing.clear();
		const session = new DisposableStore();
		this.gesture.value = session;
		const pointer = down.pointerId;
		const grabX = down.clientX - origin.left, grabY = down.clientY - origin.top;
		const preview = session.add(new MutableDisposable<OrderPreview>());
		let frame: number | undefined;
		let x = down.clientX, y = down.clientY;
		session.add(toDisposable(() => {
			if (frame !== undefined) { mainWindow.cancelAnimationFrame(frame); }
			if (this.dragging) {
				this.dragging = false; root.classList.remove('lp-order-dragging'); this.drag(false);
				if (root.hasPointerCapture(pointer)) { root.releasePointerCapture(pointer); }
			}
		}));

		const update = (autoScroll: boolean) => {
			if (!preview.value?.connected) {
				const rows = this.rows(root, item.section);
				const from = rows.findIndex(row => this.items.get(row)?.key === item.key);
				if (rows.length < 2 || from < 0 || !rows[from].getClientRects().length) { this.cancel(); return; }
				preview.value = new OrderPreview(rows, from, scroll);
			}
			const bounds = scroll.getBoundingClientRect();
			const inside = x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
			if (autoScroll && inside) {
				const dy = Math.min(0, y - bounds.top - 32) + Math.max(0, y - bounds.bottom + 32);
				if (dy) {
					const before = scroll.scrollTop;
					scroll.scrollTop += Math.sign(dy) * Math.ceil(Math.abs(dy) / 3);
					if (before !== scroll.scrollTop) { schedule(); }
				}
			}
			preview.value.update(x, y, x - grabX, y - grabY, inside);
		};
		const schedule = () => {
			if (frame === undefined) {
				frame = mainWindow.requestAnimationFrame(() => { frame = undefined; update(true); });
			}
		};
		const finish = (commit: boolean) => {
			if (commit && this.dragging) { update(false); }
			const positions = preview.value?.positions();
			const index = preview.value?.index;
			this.cancel();
			if (commit && index !== undefined) { this.move(this.rows(root, item.section), item, index); }
			if (positions) { this.settle(root, item, positions); }
		};
		session.add(addDisposableListener(mainWindow, 'pointermove', event => {
			if (event.pointerId !== pointer) { return; }
			x = event.clientX; y = event.clientY;
			if (!this.dragging) {
				const dx = Math.abs(x - down.clientX), dy = Math.abs(y - down.clientY);
				if (Math.max(dx, dy) < 5) { return; }
				// Horizontal drags on a name are text selections, never moves.
				if ((!handle && dx > dy) || this.rows(root, item.section).length < 2) { this.cancel(); return; }
				root.setPointerCapture(pointer);
				this.dragging = true; this.suppressClick = true;
				this.drag(true);
				root.classList.add('lp-order-dragging');
				session.add(addDisposableListener(scroll, 'scroll', schedule));
				session.add(addDisposableListener(mainWindow, 'resize', () => this.cancel()));
				session.add(sharedMutationObserver.observe(root, session, { childList: true, subtree: true })(() => {
					if (preview.value && !preview.value.connected) { schedule(); }
				}));
				const selection = root.ownerDocument.getSelection();
				if (selection?.anchorNode && root.contains(selection.anchorNode)) { selection.removeAllRanges(); }
			}
			event.preventDefault();
			schedule();
		}, true));
		session.add(addDisposableListener(mainWindow, 'pointerup', event => {
			if (event.pointerId !== pointer) { return; }
			x = event.clientX; y = event.clientY;
			finish(true);
		}, true));
		session.add(addDisposableListener(mainWindow, 'pointercancel', event => { if (event.pointerId === pointer) { this.cancel(); } }));
		session.add(addDisposableListener(root, 'lostpointercapture', event => { if (event.target === root && event.pointerId === pointer) { this.cancel(); } }));
		session.add(addDisposableListener(mainWindow, 'blur', () => this.cancel()));
		session.add(addDisposableListener(mainWindow, 'keydown', event => {
			if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
		}, true));
	}
}
