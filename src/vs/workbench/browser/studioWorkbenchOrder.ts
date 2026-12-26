/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { status } from '../../base/browser/ui/aria/aria.js';
import { mainWindow } from '../../base/browser/window.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import type { StudioLabel } from './studioUiElements.js';

type Section = 'projects' | 'pinned' | 'pinned-chats';
interface Item { section: Section; key: string }
interface Target { line: HTMLElement; index: number }

/** Presentation order only. No membership, history or pin timestamps are mutated. */
export class WorkbenchOrder extends Disposable {
	private storageKey = '';
	private readonly ranks = new Map<Section, Map<string, number>>();
	private readonly items = new WeakMap<HTMLElement, Item>();
	private readonly gesture = this._register(new MutableDisposable<DisposableStore>());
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
			if (!event.isPrimary || event.button !== 0) { return; }
			this.suppressClick = false;
			const row = event.target instanceof Element && event.target.closest<HTMLElement>('[data-order-section]');
			const item = row && this.items.get(row);
			if (!item || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) { return; }
			if (event.pointerType === 'touch' && !(event.target instanceof Element && event.target.matches('img,.codicon'))) { return; }
			this.start(root, scroll, item, event);
		}, true));
		this._register(addDisposableListener(root, 'click', event => {
			if (this.suppressClick && event.detail) {
				this.suppressClick = false; event.stopImmediatePropagation(); event.preventDefault();
			}
		}, true));
		this._register(addDisposableListener(root, 'keydown', event => {
			if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLElement)) { return; }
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

	cancel(): void { this.gesture.clear(); }

	private rows(root: HTMLElement, section: Section): HTMLElement[] {
		return Array.from(root.querySelectorAll<HTMLElement>('[data-order-section="' + section + '"]'));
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

	private start(root: HTMLElement, scroll: HTMLElement, item: Item, down: PointerEvent): void {
		const session = new DisposableStore();
		this.gesture.value = session;
		const pointer = down.pointerId;
		let frame: number | undefined;
		let source: HTMLElement | undefined;
		let target: Target | undefined;
		let x = down.clientX, y = down.clientY;
		const clear = () => { target?.line.removeAttribute('data-order-drop'); target = undefined; };
		session.add(toDisposable(() => {
			if (frame !== undefined) { mainWindow.cancelAnimationFrame(frame); }
			clear();
			source?.classList.remove('lp-order-source');
			if (this.dragging) {
				this.dragging = false; root.classList.remove('lp-order-dragging'); this.drag(false);
				if (root.hasPointerCapture(pointer)) { root.releasePointerCapture(pointer); }
			}
		}));

		const locate = () => {
			clear();
			const rows = this.rows(root, item.section);
			const from = rows.findIndex(row => this.items.get(row)?.key === item.key);
			if (from < 0 || !rows[from].getClientRects().length) { this.cancel(); return; }
			source = rows[from];
			source.classList.add('lp-order-source');
			const bounds = scroll.getBoundingClientRect();
			if (y < bounds.top || y > bounds.bottom || x < bounds.left || x > bounds.right) { return; }
			for (const [i, row] of rows.entries()) {
				const line = row.closest<HTMLElement>('.lp-index-line,.lp-chat-row,.lp-workbench-project-row') ?? row;
				const box = line.getBoundingClientRect();
				if (y < box.top - 2 || y > box.bottom + 2 || x < box.left || x > box.right) { continue; }
				// A drop at the centre swaps adjacent rows in either direction. Expanded history moves with its parent.
				const after = y > box.top + row.offsetHeight / 2 + (i < from ? 1 : -1);
				const index = i + (after ? 1 : 0) - (i > from ? 1 : 0);
				if (from === i || from === index) { return; }
				target = { line, index };
				line.dataset.orderDrop = after ? 'after' : 'before';
				return;
			}
		};
		const update = () => {
			frame = undefined;
			locate();
			if (session.isDisposed) { return; }
			const bounds = scroll.getBoundingClientRect();
			if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) { return; }
			const dy = Math.min(0, y - bounds.top - 32) + Math.max(0, y - bounds.bottom + 32);
			if (!dy) { return; }
			const before = scroll.scrollTop;
			scroll.scrollTop += Math.sign(dy) * Math.ceil(Math.abs(dy) / 3);
			if (before !== scroll.scrollTop) { frame = mainWindow.requestAnimationFrame(update); }
		};
		session.add(addDisposableListener(mainWindow, 'pointermove', event => {
			if (event.pointerId !== pointer) { return; }
			x = event.clientX; y = event.clientY;
			if (!this.dragging) {
				const dx = Math.abs(x - down.clientX), dy = Math.abs(y - down.clientY);
				if (Math.max(dx, dy) < 5) { return; }
				// Horizontal drags on a name are text selections, never moves.
				if (dx > dy || this.rows(root, item.section).length < 2) { this.cancel(); return; }
				root.setPointerCapture(pointer);
				this.dragging = true; this.suppressClick = true;
				this.drag(true);
				root.classList.add('lp-order-dragging');
				const selection = root.ownerDocument.getSelection();
				if (selection?.anchorNode && root.contains(selection.anchorNode)) { selection.removeAllRanges(); }
			}
			event.preventDefault();
			if (frame === undefined) { frame = mainWindow.requestAnimationFrame(update); }
		}, true));
		session.add(addDisposableListener(mainWindow, 'pointerup', event => {
			if (event.pointerId !== pointer) { return; }
			if (this.dragging) { x = event.clientX; y = event.clientY; locate(); }
			const index = target?.index;
			this.cancel();
			if (index !== undefined) { this.move(this.rows(root, item.section), item, index); }
		}, true));
		session.add(addDisposableListener(mainWindow, 'pointercancel', event => { if (event.pointerId === pointer) { this.cancel(); } }));
		session.add(addDisposableListener(root, 'lostpointercapture', event => { if (event.target === root) { this.cancel(); } }));
		session.add(addDisposableListener(mainWindow, 'blur', () => this.cancel()));
		session.add(addDisposableListener(mainWindow, 'keydown', event => {
			if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.cancel(); }
		}, true));
	}
}
