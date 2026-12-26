/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioAccountUsage.css';
import { addDisposableListener, getWindow, isHTMLElement } from '../../base/browser/dom.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, DisposableStore } from '../../base/common/lifecycle.js';
import { generateUuid } from '../../base/common/uuid.js';
import type { ICommandService } from '../../platform/commands/common/commands.js';
import { setActionLoading } from './studioLoading.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

interface BillingPreview {
	unavailable?: false;
	balance: string;
	conversion?: string;
	separateAccount?: boolean;
	empty?: string;
	plans: {
		name: string;
		kind: string;
		expiry: string;
		warning?: string;
		meters: { label: string; value: number; max: number | null; text: string; detail: string }[];
	}[];
}

function planRow(plan: BillingPreview['plans'][number]): HTMLElement {
	const section = element('section', 'studio-usage-plan');
	const title = element('div', 'studio-usage-title');
	title.append(element('strong', '', plan.name), element('span', 'studio-usage-kind', plan.kind));
	section.append(title, element('div', 'studio-usage-detail', plan.expiry));
	if (plan.warning) {
		section.append(element('div', 'studio-usage-warning', plan.warning));
	}
	for (const meter of plan.meters) {
		const item = element('div', 'studio-usage-meter');
		const row = element('div', 'studio-usage-row');
		item.classList.toggle('studio-usage-uncapped', meter.max === null);
		row.append(element('span', '', meter.label), element('span', 'studio-usage-amount', meter.text));
		item.append(row);
		if (meter.max !== null) {
			const progress = element('progress');
			progress.max = 100;
			progress.value = meter.max <= 0 ? 100 : Math.min(100, Math.max(0, meter.value / meter.max * 100));
			progress.setAttribute('aria-label', meter.label);
			progress.setAttribute('aria-valuetext', meter.text);
			if (progress.value >= 90) { progress.classList.add('studio-usage-warning'); }
			item.append(progress);
		}
		if (meter.detail) { item.append(element('div', 'studio-usage-detail', meter.detail)); }
		section.append(item);
	}
	return section;
}

/** Both the launchpad footer and the native project avatar stay outside the project frame. */
export class StudioAccountUsage extends Disposable {
	private readonly card = element('section', 'studio-account-usage');
	private readonly content = element('div', 'studio-usage-content');
	private readonly refresh: HTMLButtonElement;
	private readonly show = this._register(new RunOnceScheduler(() => void this.read(false), 320));
	private readonly dismiss = this._register(new RunOnceScheduler(() => this.hide(), 190));
	private readonly indicate = this._register(new RunOnceScheduler(() => this.anchor.classList.add('studio-usage-pending'), 150));
	private readonly visible = this._register(new DisposableStore());
	private scope?: string;
	private pointerHost?: Element;
	private generation = 0;
	private pending = false;
	private displayed?: string;
	private readonly t: StudioLabel;

	constructor(private readonly anchor: HTMLElement, private readonly commands: ICommandService, language: string) {
		super();
		const zh = language.toLowerCase().startsWith('zh');
		const t = this.t = (en, cn) => zh ? cn : en;
		const label = t('Balance and plans', '余额与套餐');
		this.card.id = 'studio-usage-' + generateUuid();
		this.card.popover = 'manual';
		this.card.ariaLabel = label;
		const header = element('header', 'studio-usage-header');
		this.refresh = button('', 'refresh', () => void this.read(true), 'studio-usage-refresh');
		this.refresh.ariaLabel = this.refresh.title = t('Refresh usage', '刷新用量');
		const account = button(t('Account details', '账户详情'), 'arrow-right', () => {
			this.hide();
			void this.commands.executeCommand('studio.openAccount');
		}, 'studio-usage-account');
		header.append(element('strong', '', label), this.refresh);
		this.content.setAttribute('role', 'status');
		this.card.append(header, this.content, account);
		for (const target of [anchor, this.card]) {
			this._register(addDisposableListener(target, 'pointerenter', event => {
				if (!this.enabled || event.pointerType === 'touch' || event.buttons || anchor.ariaExpanded === 'true') { return; }
				this.pointerHost = anchor.closest('.monaco-workbench') ?? undefined;
				this.pointerHost?.classList.add('studio-usage-hovered');
				this.schedule();
			}));
			this._register(addDisposableListener(target, 'pointerleave', () => {
				this.releasePointer();
				if (!this.card.isConnected) { this.hide(); }
				else if (!this.card.contains(anchor.ownerDocument.activeElement)) { this.dismiss.schedule(); }
			}));
			this._register(addDisposableListener(target, 'pointercancel', () => this.hide()));
		}
		this._register(addDisposableListener(anchor, 'focus', event => {
			// Only keyboard traversal should open the card. Restoring focus after
			// dismissing a menu or reactivating the window is not a new hover.
			if (anchor.matches(':focus-visible') && isHTMLElement(event.relatedTarget) && !event.relatedTarget.closest('[role="dialog"]')) {
				this.schedule();
			}
		}));
		// Clicking an action should not pull focus away from an editor or a chat draft.
		this._register(addDisposableListener(this.card, 'mousedown', event => {
			if ((event.target as Element).closest('button')) { event.preventDefault(); }
		}));
		this._register(addDisposableListener(anchor, 'blur', () => {
			if (!this.card.contains(anchor.ownerDocument.activeElement)) { this.show.cancel(); this.dismiss.schedule(); }
		}));
		this._register(addDisposableListener(anchor, 'click', () => this.hide(), true));
		this._register(addDisposableListener(anchor, 'pointerdown', () => this.hide(), true));
	}

	get enabled(): boolean { return !!this.scope; }

	update(scope: string | undefined): void {
		if (scope === this.scope) { return; }
		this.hide();
		this.scope = scope;
	}

	private schedule(): void {
		this.dismiss.cancel();
		if (this.enabled && !this.pending && !this.card.isConnected && this.anchor.ariaExpanded !== 'true') {
			this.visible.clear();
			this.watch();
			this.show.schedule();
		}
	}

	private async read(refresh: boolean): Promise<void> {
		const { scope, anchor } = this;
		if (this.pending) { return; }
		if (!scope || !anchor.isConnected || !anchor.getClientRects().length || anchor.ariaExpanded === 'true') { this.hide(); return; }
		const generation = ++this.generation;
		this.pending = true;
		if (refresh) {
			setActionLoading(this.refresh, true);
			this.refresh.ariaDisabled = 'true';
			this.content.ariaBusy = 'true';
		} else {
			anchor.ariaBusy = 'true';
			this.indicate.schedule();
		}
		const data = await this.commands.executeCommand<BillingPreview | { unavailable: true } | undefined>(
			'studio.internalGetAccountBilling', scope, refresh
		).catch(() => ({ unavailable: true } as const));
		if (this.generation !== generation) { return; }
		this.stopLoading();
		if (!data || !anchor.isConnected || !anchor.getClientRects().length) { this.hide(); return; }
		const signature = JSON.stringify(data);
		if (signature === this.displayed) { return; }
		this.displayed = signature;
		const scroll = refresh ? this.content.scrollTop : 0;
		if (data.unavailable) {
			this.content.replaceChildren(element('p', 'studio-usage-warning', this.t('Usage unavailable. Try refreshing.', '暂时无法读取用量，请刷新重试。')));
		} else {
			const balance = element('div', 'studio-usage-balance');
			const label = data.separateAccount ? this.t('Separate AI account balance', '独立 AI 账户余额') : this.t('Account balance', '账户余额');
			const amount = element('strong');
			const parts = /^(.+?\.\d{2})(\d+)$/.exec(data.balance);
			if (parts) {
				amount.append(parts[1], element('span', 'studio-usage-precision', parts[2]));
			} else {
				amount.textContent = data.balance;
			}
			balance.append(icon('credit-card'), element('span', 'studio-usage-balance-label', label), amount);
			if (data.conversion) { balance.append(element('span', 'studio-usage-detail', data.conversion)); }
			this.content.replaceChildren(balance, ...data.plans.map(planRow));
			if (data.empty) { this.content.append(element('p', 'studio-usage-detail', data.empty)); }
		}
		if (!this.card.isConnected) {
			(anchor.closest('.monaco-workbench') ?? anchor.ownerDocument.body).append(this.card);
			this.card.showPopover();
			anchor.setAttribute('aria-controls', this.card.id);
		}
		this.layout();
		this.content.scrollTop = scroll;
	}

	private stopLoading(): void {
		this.pending = false;
		this.indicate.cancel();
		this.anchor.classList.remove('studio-usage-pending');
		this.anchor.removeAttribute('aria-busy');
		setActionLoading(this.refresh, false);
		this.refresh.removeAttribute('aria-disabled');
		this.content.ariaBusy = 'false';
	}

	private watch(): void {
		const doc = this.anchor.ownerDocument;
		const win = getWindow(this.anchor);
		this.visible.add(addDisposableListener(win, 'blur', () => this.hide()));
		this.visible.add(addDisposableListener(win, 'resize', () => this.hide()));
		this.visible.add(addDisposableListener(doc, 'visibilitychange', () => this.hide()));
		this.visible.add(addDisposableListener(doc, 'pointerdown', event => {
			if (!this.card.contains(event.target as Node)) { this.hide(); }
		}, true));
		this.visible.add(addDisposableListener(doc, 'focusin', event => {
			if (this.card.contains(event.target as Node)) { this.dismiss.cancel(); }
			else if (event.target !== this.anchor) { this.hide(); }
		}));
		this.visible.add(addDisposableListener(doc, 'keydown', event => {
			if (event.key === 'Escape') {
				const open = this.card.isConnected;
				if (this.card.contains(doc.activeElement)) { this.anchor.focus({ preventScroll: true }); }
				this.hide();
				if (open) { event.preventDefault(); event.stopPropagation(); }
			} else if (event.key === 'Tab' && !event.shiftKey && doc.activeElement === this.anchor && this.card.isConnected) {
				event.preventDefault(); this.refresh.focus({ preventScroll: true });
			} else if (event.key === 'Tab' && event.shiftKey && doc.activeElement === this.refresh) {
				event.preventDefault(); this.anchor.focus({ preventScroll: true });
			} else if (event.target === this.anchor && (event.key === 'Enter' || event.key === ' ')) {
				this.hide();
			}
		}, true));
	}

	private layout(): void {
		const rect = this.anchor.getBoundingClientRect();
		const viewport = this.anchor.ownerDocument.documentElement;
		const above = rect.top > viewport.clientHeight - rect.bottom;
		const offset = above ? viewport.clientHeight - rect.top : rect.bottom;
		this.card.style.maxHeight = Math.max(0, viewport.clientHeight - offset - 14) + 'px';
		this.card.style.top = above ? 'auto' : offset + 6 + 'px';
		this.card.style.bottom = above ? offset + 6 + 'px' : 'auto';
		this.card.style.left = Math.max(8, Math.min(rect.left, viewport.clientWidth - this.card.offsetWidth - 8)) + 'px';
	}

	private releasePointer(): void {
		this.pointerHost?.classList.remove('studio-usage-hovered');
		this.pointerHost = undefined;
	}

	hide(): void {
		this.generation++;
		this.displayed = undefined;
		this.stopLoading();
		this.releasePointer();
		this.show.cancel();
		this.dismiss.cancel();
		this.visible.clear();
		if (this.anchor.getAttribute('aria-controls') === this.card.id) { this.anchor.removeAttribute('aria-controls'); }
		if (this.card.matches(':popover-open')) { this.card.hidePopover(); }
		this.card.remove();
		this.content.replaceChildren();
	}

	override dispose(): void {
		this.hide();
		super.dispose();
	}
}
