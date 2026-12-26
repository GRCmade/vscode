/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { LaunchpadSearch } from './studioLaunchpadSearch.js';
import type { InboxAction, LaunchpadChatTarget, StudioLaunchpadChat } from './studioLaunchpadChat.js';
import { loadingStatus, setActionLoading, StudioLoading } from './studioLoading.js';
import { addDisposableListener, EventType } from '../../base/browser/dom.js';
import { Orientation, Sash } from '../../base/browser/ui/sash/sash.js';
import { DomScrollableElement } from '../../base/browser/ui/scrollbar/scrollableElement.js';
import { mainWindow } from '../../base/browser/window.js';
import { IAction, Separator, toAction } from '../../base/common/actions.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import { ScrollbarVisibility } from '../../base/common/scrollable.js';
import { hasKey } from '../../base/common/types.js';
import { IContextMenuService } from '../../platform/contextview/browser/contextView.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { studioProjectGlyphMask } from '../common/studioProjectIcons.js';
import { picture } from './studioLaunchpadCards.js';
import { button, element, icon, LaunchpadLabel, LaunchpadOption, LaunchpadPicker } from './studioLaunchpadPicker.js';

const botBadgeMask = studioProjectGlyphMask('bot');
const groupGlyph = 'comment-discussion';

export interface LaunchpadMenuAccount {
	billingScope?: string;
	name: string; email?: string | null; avatarUrl?: string; scopeKey?: string; workspaceOwner?: string; storeScopeKey?: string;
	status: 'signed-out' | 'checking' | 'authenticated' | 'expired' | 'error'; statusLabel?: string; hasAccount: boolean;
}
export interface LaunchpadAccount extends LaunchpadMenuAccount { signedIn: boolean }

export function launchpadAccount(state: LaunchpadMenuAccount | undefined): LaunchpadAccount | undefined {
	if (!state) { return; }
	const { workspaceOwner, storeScopeKey, status, statusLabel } = state;
	const hasAccount = state.hasAccount && status !== 'signed-out' && status !== 'expired';
	return {
		billingScope: hasAccount && status === 'authenticated' ? state.billingScope : undefined,
		name: hasAccount ? state.name : '', email: hasAccount ? state.email : undefined, avatarUrl: hasAccount ? state.avatarUrl : undefined,
		scopeKey: hasAccount ? state.scopeKey : undefined, workspaceOwner, storeScopeKey, status, statusLabel, hasAccount, signedIn: status === 'authenticated' && hasAccount,
	};
}
interface NamedIdentity { name: string; avatarUrl?: string; badge?: string }
interface ConversationState { id: string; peerId?: string; unread: number; time?: number; pinned?: boolean; starred?: boolean; muted?: boolean }
interface RecentChat extends NamedIdentity, ConversationState { preview: string; group?: boolean }
export interface LaunchpadInbox { connection?: 'connected' | 'offline' | 'connecting' | 'guest'; cached?: boolean; message?: string; items: RecentChat[]; latestNotice?: StudioNotice }
export interface StudioPerson extends NamedIdentity { id: string; relation?: 'friend' | 'incoming' | 'outgoing' }
interface StudioGroup extends NamedIdentity { id: string; conversation: string; members?: number }
export interface LaunchpadDirectory { groups: StudioGroup[]; conversations: ConversationState[] }
export interface StudioFavorite { id: string; title: string; detail?: string; conversation?: string; time?: number }
export interface StudioNotice { id: string; title: string; source: 'studio' | 'im'; read: boolean; conversation?: string; inviteId?: string; legacyInvite?: boolean; avatarUrl?: string; time?: number; detail?: string }
export interface SocialSnapshot { people: StudioPerson[]; favorites: StudioFavorite[]; notices: StudioNotice[]; directory?: LaunchpadDirectory; directoryUnavailable?: boolean }
export type SocialResult = SocialSnapshot | { unavailable: 'unsupported' };

export function studioNoticeTitle(notice: StudioNotice, t: LaunchpadLabel): string {
	const { id, title } = notice;
	return id.startsWith('im-unread:') ? t(`${title} unread IM messages`, `${title} 条未读 IM 消息`)
		: id.startsWith('request:') ? t(`${title} sent you a friend request`, `${title} 请求添加你为好友`)
			: id.startsWith('friend:') ? t(`${title} accepted your request`, `${title} 已接受好友申请`) : title;
}

export interface SocialAction { action: 'accept-invite' | 'decline-invite' | 'remove' | 'unfavorite' | 'read'; id: string }
export interface ConversationAction { setting: 'pin' | 'star' | 'mute' | 'read' | 'hide'; id: string; value: boolean }
export interface ProfileActions {
	signIn(): void; retryConnection(): void;
	openImWindow(): void;
	chat: StudioLaunchpadChat;
	contextMenu: IContextMenuService;
	confirmRemoveFriend(name: string): Promise<boolean>;
	social(query: string, directory: boolean): Promise<SocialResult>; change(action: SocialAction): Promise<void>;
	changeConversation(action: ConversationAction): Promise<void>;
	readAllNotices(): Promise<void>;
}
export function avatar(name: string, src?: string, glyph = 'account'): HTMLElement {
	const mark = element('span', 'lp-avatar');
	const fallback = glyph !== 'account' || !name ? icon(glyph) : element('span', '', Array.from(name)[0]);
	mark.append(fallback);
	if (src && /^(?:https?:\/\/|data:image\/)/i.test(src)) {
		const img = picture(src);
		img.addEventListener('load', () => { fallback.hidden = true; }, { once: true });
		img.addEventListener('error', () => { img.remove(); }, { once: true });
		fallback.hidden = img.complete && img.naturalWidth > 0;
		mark.append(img);
	}
	return mark;
}

type Section = 'activity' | 'people' | 'favorites' | 'notifications';
type Failure = 'unsupported' | 'unavailable' | 'change';
interface ProfileDetail { key: string; label: string; kind: 'contact' | 'favorite' | 'chat'; action?: HTMLButtonElement }

function socialText(name: string, detail: string): HTMLElement {
	const text = element('span', 'lp-social-text');
	text.append(element('strong', '', name));
	if (detail) { text.append(element('small', '', detail)); }
	return text;
}

function localNoticeTime(id: string): number | undefined {
	// Local inbox records have always used a timestamp followed by a UUID.
	const timestamp = /^(\d{13})-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.exec(id)?.[1];
	return timestamp === undefined ? undefined : Number(timestamp);
}

export class LaunchpadProfile extends Disposable {
	readonly element = element('div', 'lp-profile');
	private readonly loading = new StudioLoading();
	private readonly rail = element('aside', 'lp-profile-rail lp-scroll');
	private startupPending = true;
	private readonly nav = element('div', 'lp-profile-nav');
	private readonly openIm: HTMLButtonElement;
	private readonly tabs = new Map<Section, HTMLButtonElement>();
	private readonly content = element('section', 'lp-profile-content');
	private readonly list = element('div', 'lp-profile-list');
	private readonly detail = element('section', 'lp-profile-detail');
	private readonly placeholder = element('div', 'lp-profile-placeholder');
	private readonly info = element('article', 'lp-profile-info lp-scroll');
	private selected?: ProfileDetail;
	private previousContact?: ProfileDetail;
	private readonly heading = element('h1');
	private readonly count = element('span', 'lp-profile-count');
	private readonly rows = element('ul', 'lp-profile-rows');
	private readonly rowByKey = new Map<string, HTMLButtonElement>();
	private readonly empty = element('div', 'lp-profile-empty');
	private readonly recentTools = element('div', 'lp-recent-tools');
	private readonly inboxSearch: LaunchpadSearch;
	private readonly addMenu = element('div', 'lp-inbox-menu');
	private readonly search = element('label', 'lp-search-field');
	private readonly filter = element('input', 'lp-query');
	private readonly peopleTools = element('div', 'lp-social-actions');
	private readonly readAll: HTMLButtonElement;
	private readonly status = element('div', 'lp-message lp-profile-status');
	private readonly debounce = this._register(new RunOnceScheduler(() => void this.load(), 220));
	private restorePending = false;
	private readonly restoreChat = this._register(new RunOnceScheduler(() => this.restoreLastChat(), 0));
	// The default snapshot serves all sections. Keep at most one additional friend search, in memory only.
	private readonly cache = new Map<string, { snapshot: SocialSnapshot; generation: number; directory: boolean }>();
	private generation = 0;
	private pending?: { query: string; generation: number; directory: boolean };
	private failure?: { query: string; reason: Failure };
	private changing = new Set<string>();
	private markingAll = false;
	private markAllFailed = false;
	private scope?: string;
	private active = false;
	private section: Section = 'activity';
	private inbox?: LaunchpadInbox;
	private nativeNotices: StudioNotice[] = [];
	private dismissedSocialNoticeIds?: ReadonlySet<string>;
	private notificationUnread = false;
	private platform = false;
	private account?: LaunchpadAccount;

	constructor(private readonly t: LaunchpadLabel, private readonly actions: ProfileActions, private readonly readNative: (id: string) => void, private readonly picker: LaunchpadPicker, private readonly navigate: () => void, private readonly storage?: IStorageService) {
		super();
		this.status.setAttribute('role', 'status'); this.filter.type = 'search'; this.filter.maxLength = 100;
		this.filter.placeholder = t('Search friends and groups', '搜索好友和群聊'); this.filter.setAttribute('aria-label', this.filter.placeholder);
		this.search.append(icon('search'), this.filter);
		this.inboxSearch = this._register(new LaunchpadSearch(t, actions.chat, {
			avatar: (hit, kind) => {
				if (kind === 'favorites') { return avatar('', undefined, 'star-full'); }
				const recent = this.inbox?.items.find(row => row.id === hit.id || row.id === 'group_' + hit.id || row.peerId === hit.id);
				return avatar(hit.name, hit.avatarUrl ?? recent?.avatarUrl, hit.group ? groupGlyph : undefined);
			},
			time: time => this.entryTime(time),
			choose: (kind, keyword, hit, info) => {
				if (kind === 'history') {
					this.openAction('search-history', t('Search chat history', '搜索聊天记录'), this.inboxSearch.input,
						{ conversation: hit?.id, history: { keyword } });
					return;
				}
				if (!hit) { return; }
				if (kind === 'favorites') {
					this.previewFavorite({ ...hit, title: hit.name }, 'search:favorite:' + hit.id);
					return;
				}
				const conversation = kind === 'groups' ? 'group_' + hit.id : this.inbox?.items.find(row => row.peerId === hit.id)?.id;
				const open = () => void this.openChat(conversation ? { conversation, title: hit.name } : { user: hit.id, title: hit.name });
				if (!info) { open(); return; }
				this.showContact('search:' + kind + ':' + hit.id, kind === 'groups'
					? { ...hit, conversation: 'group_' + hit.id, members: hit.count } : hit, open);
			},
		}));
		this.recentTools.hidden = true;
		this.recentTools.append(this.inboxSearch.field, this.addButton());
		this._register(actions.chat.onDidSearchHistory(conversation => {
			if (this.selected?.kind !== 'chat') { return; }
			this.openAction('search-history', t('Search chat history', '搜索聊天记录'), this.detail, { conversation, history: { scoped: true } });
		}));
		this.readAll = button(t('Mark all as read', '全部已读'), 'check-all', () => void this.markAllRead(), 'lp-outline');
		this.readAll.hidden = true;
		this.peopleTools.hidden = true;
		this.peopleTools.append(this.search, this.addButton());
		this.filter.addEventListener('input', () => { if (this.pending?.query !== this.query) { this.pending = undefined; } this.failure = undefined; this.renderRows(); this.debounce.schedule(); });
		this.content.id = 'lp-profile-section'; this.content.setAttribute('role', 'tabpanel'); this.content.tabIndex = 0;
		this.nav.setAttribute('role', 'tablist'); this.nav.setAttribute('aria-label', t('Collaboration sections', '协作分区'));
		for (const [id, title, short, glyph] of [
			['activity', t('Recent chats', '最近会话'), t('Chats', '会话'), 'comment-discussion'],
			['people', t('Contacts & friends', '通讯录与好友'), t('Friends', '好友'), 'organization'],
			['favorites', t('Favorites', '收藏'), t('Favorites', '收藏'), 'star-empty'],
			['notifications', t('Notifications', '通知'), t('Notices', '通知'), 'bell'],
		] as const) {
			const b = button('', glyph, () => this.select(id)); b.append(element('span', 'lp-profile-label', title), element('span', 'lp-profile-short', short));
			b.id = `lp-profile-tab-${id}`; b.title = title; b.setAttribute('aria-label', title); b.setAttribute('role', 'tab'); b.setAttribute('aria-controls', this.content.id);
			this.tabs.set(id, b); this.nav.append(b);
		}
		this.nav.setAttribute('aria-orientation', 'horizontal');
		this.nav.addEventListener('keydown', e => {
			if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) { return; }
			const ids = [...this.tabs.keys()].filter(id => !this.tabs.get(id)!.hidden), i = ids.indexOf(this.section);
			const prev = 'ArrowLeft', next = 'ArrowRight';
			if (i < 0 || ![prev, next, 'Home', 'End'].includes(e.key)) { return; }
			e.preventDefault(); const id = ids[e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : (i + (e.key === prev ? -1 : 1) + ids.length) % ids.length];
			this.select(id); this.tabs.get(id)!.focus();
		});
		const body = element('div', 'lp-profile-body'), toolbar = element('header', 'lp-profile-toolbar');
		const title = element('div', 'lp-profile-title'); title.append(this.heading, this.count); toolbar.append(title, this.recentTools, this.peopleTools, this.readAll);
		this.openIm = button('', 'open-in-window', () => actions.openImWindow(), 'lp-tool lp-profile-popout');
		this.openIm.ariaLabel = this.openIm.title = t('Open IM in a new window', '在新窗口中打开 IM');
		this.rail.append(this.nav, this.openIm);
		body.append(toolbar, this.status, this.rows, this.empty);
		this.placeholder.setAttribute('aria-hidden', 'true');
		this.placeholder.append(icon(groupGlyph));
		this.info.hidden = true;
		this.info.tabIndex = -1;
		this.detail.append(this.placeholder, this.info, actions.chat.element);
		this.setupList(body);
		this.element.append(this.rail, this.content, this.loading.element, this.addMenu, this.inboxSearch.popup);
		this.setupAddMenu();
		this._register(actions.chat.onDidOpen(target => {
			const key = this.lastChatKey;
			if (key && this.selected?.kind === 'chat') {
				this.storage?.store(key, target, StorageScope.PROFILE, StorageTarget.MACHINE);
			}
		}));
		this._register(actions.chat.onDidNavigate(target => {
			if (this.selected?.kind !== 'chat') { return; }
			if (target) { void this.openChat(target); }
			else { this.back(); }
		}));
		this.content.addEventListener('keydown', event => {
			if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && this.selected) {
				event.preventDefault(); event.stopPropagation(); this.back();
			}
		});
	}

	private setupList(body: HTMLElement): void {
		this.list.append(body);
		const scroll = this._register(new DomScrollableElement(this.list, {
			className: 'lp-profile-scroll', horizontal: ScrollbarVisibility.Hidden,
			verticalScrollbarSize: 10, verticalSliderSize: 6, useShadows: false, handleMouseWheel: false,
		}));
		scroll.setRevealOnScroll(false);
		// Keep native wheel, touch and keyboard scrolling. Only the thumb is drawn by the workbench.
		this.list.style.overflowY = 'auto';
		this._register(addDisposableListener(this.list, EventType.SCROLL, () => scroll.setScrollPosition({ scrollTop: this.list.scrollTop })));
		this.content.append(scroll.getDomNode(), this.detail);

		const storage = this.storage;
		const key = 'studio.launchpad.collaborationListWidth';
		const handle = element('div', 'lp-profile-resize');
		handle.tabIndex = 0;
		handle.setAttribute('role', 'separator');
		handle.setAttribute('aria-orientation', 'vertical');
		handle.ariaLabel = this.t('Resize list', '调整列表宽度');
		handle.setAttribute('aria-valuemin', '240');
		this.detail.append(handle);
		const setWidth = (width: number) => this.content.style.setProperty('--lp-list-width', Math.round(width) + 'px');
		const save = () => {
			// Persist the width after the grid has applied both panes' minimum sizes.
			const width = this.list.offsetWidth;
			if (!width) { return; }
			setWidth(width);
			storage?.store(key, width, StorageScope.PROFILE, StorageTarget.MACHINE);
		};
		const saved = storage?.getNumber(key, StorageScope.PROFILE);
		if (saved !== undefined) { setWidth(saved); }
		const sash = this._register(new Sash(handle, { getVerticalSashLeft: () => 3 }, { orientation: Orientation.VERTICAL, size: 6 }));
		let startWidth = 0;
		this._register(sash.onDidStart(() => startWidth = this.list.offsetWidth));
		this._register(sash.onDidChange(({ startX, currentX }) => setWidth(startWidth + currentX - startX)));
		this._register(sash.onDidEnd(save));
		this._register(sash.onDidReset(() => {
			this.content.style.removeProperty('--lp-list-width');
			storage?.remove(key, StorageScope.PROFILE);
		}));
		handle.onkeydown = event => {
			if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) { return; }
			if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') { return; }
			event.preventDefault();
			setWidth(this.list.offsetWidth + (event.key === 'ArrowRight' ? 12 : -12));
			save();
		};
		const observer = new mainWindow.ResizeObserver(() => {
			scroll.scanDomNode();
			if (!handle.offsetWidth) { return; }
			handle.setAttribute('aria-valuemax', String(Math.min(520, this.content.clientWidth - 340)));
			handle.setAttribute('aria-valuenow', String(this.list.offsetWidth));
		});
		observer.observe(this.content);
		observer.observe(this.list);
		observer.observe(body);
		this._register(toDisposable(() => observer.disconnect()));
	}

	private addButton(): HTMLButtonElement {
		const add = element('button', 'lp-inbox-add');
		add.type = 'button';
		add.title = add.ariaLabel = this.t('Add', '添加');
		add.setAttribute('aria-haspopup', 'menu');
		add.popoverTargetElement = this.addMenu;
		add.append(icon('add'));
		add.onkeydown = e => {
			if (e.key === 'ArrowDown') { e.preventDefault(); add.click(); }
		};
		return add;
	}

	private setupAddMenu(): void {
		const menu = this.addMenu;
		menu.popover = 'auto';
		menu.setAttribute('role', 'menu');
		menu.ariaLabel = this.t('Add', '添加');
		const trigger = () => (this.section === 'people' ? this.peopleTools : this.recentTools).lastElementChild as HTMLButtonElement;
		const item = (action: InboxAction, label: string, glyph: string) => {
			const choice = button(label, glyph, () => {
				menu.hidePopover();
				this.openAction(action, label, trigger());
			});
			choice.setAttribute('role', 'menuitem');
			return choice;
		};
		const choices = [
			item('create-group', this.t('Start a group chat', '发起群聊'), 'comment'),
			item('add-contact', this.t('Add friend', '添加朋友'), 'person-add'),
		];
		menu.append(...choices);
		menu.addEventListener('toggle', () => {
			if (!menu.matches(':popover-open')) { return; }
			const rect = trigger().getBoundingClientRect();
			menu.style.left = Math.max(6, Math.min(rect.left + (rect.width - menu.offsetWidth) / 2, mainWindow.innerWidth - menu.offsetWidth - 6)) + 'px';
			menu.style.top = Math.max(6, Math.min(rect.bottom + 4, mainWindow.innerHeight - menu.offsetHeight - 6)) + 'px';
			choices[0].focus({ preventScroll: true });
		});
		menu.onkeydown = e => {
			if (e.key === 'Escape' || e.key === 'Tab') {
				menu.hidePopover(); trigger().focus({ preventScroll: true });
			} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				choices[mainWindow.document.activeElement === choices[0] ? 1 : 0].focus();
			} else { return; }
			e.preventDefault(); e.stopPropagation();
		};
	}

	private openAction(action: InboxAction, title: string, origin: HTMLElement, target?: LaunchpadChatTarget): void {
		if (!this.active || !this.account?.signedIn) { return; }
		const panel = this.actions.chat.createDialog(action);
		const body = element('div', 'lp-inbox-panel ' + action);
		const error = element('div', 'lp-inbox-error');
		error.setAttribute('role', 'alert');
		body.append(panel.element, error);
		this.picker.hosted(title, origin, body, () => panel.dispose());
		panel.onDidNavigate(async target => {
			if (!target) { this.picker.close(); return; }
			if (body.inert) { return; }
			body.inert = true;
			error.textContent = '';
			const opened = await this.openChat(target);
			if (!body.isConnected) { return; }
			if (opened) { this.picker.close(); }
			else {
				body.inert = false;
				error.textContent = this.t('Could not open the chat. Try again.', '会话打开失败，请重试。');
			}
		});
		void panel.open({ ...target, title });
	}

	get detailLabel(): string | undefined { return this.selected?.label; }
	get parentLabel(): string | undefined { return this.previousContact?.label ?? this.tabs.get(this.section)?.title; }

	private get lastChatKey(): string | undefined {
		return this.account?.scopeKey ? 'studio.launchpad.lastChat.' + this.account.scopeKey : undefined;
	}

	private restoreLastChat(): void {
		if (!this.restorePending || !this.active || this.section !== 'activity' || this.selected ||
			!this.account?.signedIn || this.inbox?.connection !== 'connected') { return; }
		this.restorePending = false;
		const key = this.lastChatKey;
		const saved = key && this.storage?.getObject<{ conversation: string; user?: string }>(key, StorageScope.PROFILE);
		if (!saved || typeof saved.conversation !== 'string' || !saved.conversation) { return; }
		const row = this.inbox.items.find(item => item.id === saved.conversation);
		// The recent page is bounded. Revalidate an older chat with the signed-in service.
		const target = !row && typeof saved.user === 'string' ? { user: saved.user } : { conversation: saved.conversation, title: row?.name };
		void this.openChat(target, 'chat:' + saved.conversation, !row);
		this.rowByKey.get('chat:' + saved.conversation)?.scrollIntoView({ block: 'nearest' });
	}

	private showDetail(detail?: ProfileDetail): void {
		this.restorePending = false;
		if (this.selected) { this.rowByKey.get(this.selected.key)?.removeAttribute('aria-current'); }
		this.selected = detail;
		this.updateTransition();
		if (detail) { this.rowByKey.get(detail.key)?.setAttribute('aria-current', 'true'); }
		this.placeholder.hidden = !!detail;
		this.content.classList.toggle('has-detail', !!detail);
		this.detail.ariaLabel = detail?.label ?? null;
		this.info.hidden = !detail || detail.kind === 'chat';
		if (detail?.kind !== 'chat') { this.actions.chat.hide(); }
		if (!detail || (this.info.hidden && !this.previousContact)) { this.info.replaceChildren(); }
		this.filter.placeholder = detail ? this.t('Search', '搜索') : this.t('Search friends and groups', '搜索好友和群聊');
		this.navigate();
	}

	async openChat(target: LaunchpadChatTarget, key?: string, verifyTarget = false): Promise<boolean> {
		if (!this.active || !this.account?.signedIn || !(target.conversation || target.user)) { return false; }
		if (!key) {
			const id = target.conversation ?? this.inbox?.items.find(chat => chat.peerId === target.user)?.id;
			key = id ? 'chat:' + id : 'person:' + target.user;
		}
		this.previousContact = this.selected?.kind === 'contact' && this.selected.key === key ? this.selected : undefined;
		const detail: ProfileDetail = { key, kind: 'chat', label: this.t('Chat', '聊天') };
		this.showDetail(detail);
		const opened = await this.actions.chat.open(target, verifyTarget || !!this.inbox?.cached);
		if (!opened && verifyTarget && this.selected === detail) { this.closeDetail(); }
		return opened;
	}

	back(restoreFocus = true): void {
		if (!this.selected) { return; }
		const { key } = this.selected;
		const parent = this.previousContact;
		this.previousContact = undefined;
		this.showDetail(parent);
		if (restoreFocus) {
			const target = parent?.action ?? this.rowByKey.get(key);
			(target ?? this.tabs.get(this.section))?.focus({ preventScroll: true });
		}
	}

	closeDetail(): void {
		this.previousContact = undefined;
		this.back(false);
	}

	select(section: Section): void {
		this.addMenu.hidePopover?.();
		this.closeDetail();
		this.restorePending = section === 'activity' && this.platform;
		if (this.restorePending) { this.restoreChat.schedule(); }
		if (this.section === section || (!this.platform && section !== 'notifications')) { return; }
		if (this.section === 'activity') { this.inboxSearch.clear(); }
		this.debounce.cancel(); this.section = section; this.failure = undefined;
		if (section === 'activity' || this.pending?.query !== this.query || this.pending.directory !== (section === 'people')) { this.pending = undefined; }
		this.updateTransition();
		this.renderSection(); this.list.scrollTop = 0;
		void this.load();
	}
	update(active: boolean, platform: boolean, account: LaunchpadAccount | undefined, inbox: LaunchpadInbox | undefined, notices: StudioNotice[], notificationUnread: boolean, dismissedSocialNoticeIds?: ReadonlySet<string>, pending = false): void {
		// Opening an IM preview can reverify the same account before returning the hosted document.
		const verifying = platform === this.platform && account?.status === 'checking' && !!account.scopeKey && account.scopeKey === this.account?.scopeKey;
		const scope = verifying ? this.scope : JSON.stringify([platform, account?.signedIn, account?.scopeKey ?? account?.email ?? account?.name]);
		const changed = this.scope !== scope, enter = active && !this.active;
		// A session check can clear the host snapshot briefly. Keep only this account's rows.
		if (!changed && !inbox && this.inbox?.items.length && (verifying || account?.signedIn)) { inbox = this.inbox; }
		const accountChanged = this.account?.status !== account?.status || this.account?.statusLabel !== account?.statusLabel || this.account?.hasAccount !== account?.hasAccount;
		const repaint = changed || enter || accountChanged || (this.section === 'activity' && inbox !== this.inbox) || (this.section === 'notifications' &&
			(notificationUnread !== this.notificationUnread || dismissedSocialNoticeIds !== this.dismissedSocialNoticeIds || JSON.stringify(notices) !== JSON.stringify(this.nativeNotices)));
		if (!platform) { this.section = 'notifications'; } else if (!this.platform) { this.section = 'activity'; }
		this.active = active; this.platform = platform; this.account = account; this.inbox = inbox; this.nativeNotices = notices; this.notificationUnread = notificationUnread;
		this.startupPending = pending;
		this.dismissedSocialNoticeIds = dismissedSocialNoticeIds;
		if (changed || !active) { this.addMenu.hidePopover?.(); this.closeDetail(); this.inboxSearch.clear(); }
		if (changed || enter || !active) { this.restorePending = active && this.section === 'activity'; }
		if (changed) {
			this.actions.chat.reset();
			this.pending = undefined;
			this.cache.clear();
			this.changing = new Set();
			this.markingAll = this.markAllFailed = false;
			this.debounce.cancel();
			this.failure = undefined;
			this.scope = scope;
			this.filter.value = '';
		}
		if (changed || (active && repaint)) { this.renderSection(); }
		this.updateTransition();
		// A specific chat or the notification bell can supersede the default during navigation.
		if (this.restorePending && active && account?.signedIn && inbox?.connection === 'connected') { this.restoreChat.schedule(); }
		if (active && (enter || changed)) { this.refresh(); }
	}

	private updateTransition(): void {
		// Before the first extension snapshot a missing platform is not a local-only profile.
		const checking = this.platform && (!this.account || this.account.status === 'checking');
		const connecting = this.platform && this.account?.signedIn && this.section === 'activity' && (!this.inbox || this.inbox.connection === 'connecting');
		const waiting = !this.selected && !this.inbox?.items.length && (this.startupPending || checking || !!connecting);
		this.rail.hidden = this.content.hidden = waiting;
		this.loading.element.hidden = !waiting;
		if (waiting) {
			this.loading.update(this.t('Collaboration', '协作'), checking ? this.t('Checking account…', '正在检查账号…') : this.t('Connecting to IM…', '正在连接 IM…'), 'comment-discussion');
		}
	}

	private get query(): string { return this.section === 'people' ? this.filter.value.trim() : ''; }
	refresh(): void { ++this.generation; this.pending = undefined; this.debounce.schedule(); }

	private async load(): Promise<void> {
		if (!this.active || !this.platform || !this.account?.signedIn || this.section === 'activity') { return; }
		const query = this.query, generation = this.generation, directory = this.section === 'people';
		const cached = this.cache.get(query);
		if ((cached?.generation === generation && (!directory || cached.directory)) ||
			(this.pending?.query === query && this.pending.generation === generation && (!directory || this.pending.directory))) { return; }
		const request = this.pending = { query, generation, directory };
		try {
			const result = await this.actions.social(query, directory);
			if (this.pending !== request) { return; }
			if (hasKey(result, { unavailable: true })) { this.failure = { query, reason: result.unavailable }; }
			else {
				if (query) { for (const key of this.cache.keys()) { if (key && key !== query) { this.cache.delete(key); } } }
				this.cache.set(query, { snapshot: { ...result, directory: result.directory ?? cached?.snapshot.directory, people: result.people.filter(p => p.relation === 'friend') }, generation, directory }); this.failure = undefined;
			}
		} catch {
			if (this.pending !== request) { return; }
			this.failure = { query, reason: 'unavailable' };
		}
		this.pending = undefined;
		if (this.active && this.query === query) { this.renderRows(); }
	}

	refreshDirectory(): void { if (this.active && this.section === 'people') { this.refresh(); } }

	private entry(key: string, mark: HTMLElement, name: string, detail: string, open: (origin: HTMLButtonElement) => void, actions: (origin: HTMLButtonElement) => IAction[], meta?: HTMLElement): HTMLLIElement {
		const item = element('li', 'lp-profile-row');
		const activate = button('', '', () => {
			const selection = mainWindow.getSelection();
			if (!selection?.isCollapsed && selection?.anchorNode && activate.contains(selection.anchorNode)) { return; }
			open(activate);
		}, 'lp-profile-entry');
		this.rowByKey.set(key, activate);
		if (this.selected?.key === key) { activate.setAttribute('aria-current', 'true'); }
		activate.dataset.key = key;
		activate.setAttribute('aria-haspopup', 'menu');
		activate.append(mark, socialText(name, detail));
		if (meta?.childElementCount) { activate.append(meta); }
		item.append(activate);
		const menu = (point?: { x: number; y: number }) => this.actions.contextMenu.showContextMenu({
			getMenuClassName: () => 'studio-workbench-menu',
			getAnchor: () => point ?? activate, getActions: () => actions(activate), autoSelectItem: !point,
		});
		activate.addEventListener('contextmenu', e => {
			e.preventDefault(); e.stopPropagation(); activate.focus({ preventScroll: true });
			menu(e.button === 2 ? { x: e.clientX, y: e.clientY } : undefined);
		});
		activate.addEventListener('keydown', e => {
			if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ContextMenu' && !e.shiftKey || e.shiftKey && e.key === 'F10')) { e.preventDefault(); e.stopPropagation(); menu(); }
		});
		return item;
	}

	private entryTime(value: number | undefined): HTMLTimeElement | undefined {
		if (typeof value !== 'number' || value <= 0) { return; }
		const date = new Date(value), now = new Date(), language = this.t('en', 'zh-CN');
		if (!Number.isFinite(date.getTime())) { return; }
		const today = date.toDateString() === now.toDateString();
		const options: Intl.DateTimeFormatOptions = today ? { hour: 'numeric', minute: '2-digit' }
			: { month: 'short', day: 'numeric', ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) };
		const time = element('time', '', date.toLocaleString(language, options));
		time.dateTime = date.toISOString(); time.title = date.toLocaleString(language);
		return time;
	}

	private menuAction(id: string, label: string, run: () => void | Promise<void>, enabled = true): IAction {
		const scope = this.changing;
		const icons: Record<string, string> = { open: 'comment-discussion', details: 'info', pin: 'pin', unpin: 'pinned', favorite: 'star-empty', unfavorite: 'star-full', read: 'mail-read', remove: 'close', 'accept-invite': 'check', 'decline-invite': 'close' };
		return toAction({ id: `studio.social.${id}`, label, class: 'codicon codicon-' + (icons[id] ?? 'chevron-right'), enabled, run: () => { if (scope === this.changing) { return run(); } } });
	}

	private entries(identity: NamedIdentity, preview: string, key: string, open: () => void, state?: ConversationState, contact?: StudioPerson | StudioGroup, group = false): HTMLLIElement {
		const t = this.t;
		const meta = element('span', 'lp-conversation-meta');
		const badges = element('span', 'lp-conversation-badges');
		const statusIcon = (glyph: string, label: string) => {
			const mark = icon(glyph); mark.title = label; mark.setAttribute('aria-label', label); mark.setAttribute('aria-hidden', 'false'); badges.append(mark);
		};
		if (identity.badge) {
			const badge = element('span', 'lp-social-badge');
			if (identity.badge === 'Bot' && botBadgeMask) {
				const mark = element('span', 'lp-social-badge-icon');
				mark.setAttribute('aria-hidden', 'true');
				mark.style.maskImage = `url("${botBadgeMask}")`;
				badge.append(mark);
			}
			badge.append(identity.badge); badges.append(badge);
		}
		if (group) { statusIcon(groupGlyph, t('Group chat', '群聊')); }
		if (state?.pinned) { statusIcon('pinned', t('Pinned', '已置顶')); }
		if (state?.starred) { statusIcon('star-full', t('Starred', '已加星标')); }
		if (state?.muted) { statusIcon('bell-slash', t('Muted', '免打扰')); }
		if (state?.unread) {
			const unread = element('span', 'lp-unread-count', state.unread > 99 ? '99+' : String(state.unread));
			unread.title = t(`${state.unread} unread`, `${state.unread} 条未读`); badges.append(unread);
		}
		const time = this.entryTime(state?.time);
		if (time) { meta.append(time); }
		if (badges.childElementCount) { meta.append(badges); }
		const mark = group && !identity.avatarUrl ? avatar('', undefined, groupGlyph) : avatar(identity.name, identity.avatarUrl);
		const show = contact ? () => this.showContact(key, contact, open) : open;
		return this.entry(key, mark, identity.name, preview, show, () => this.conversationActions(open, show, state, contact), meta);
	}

	private showContact(key: string, contact: StudioPerson | StudioGroup, open: () => void): void {
		const t = this.t, group = hasKey(contact, { conversation: true });
		const label = group ? t('Group info', '群聊信息') : t('Friend info', '好友资料');
		const description = group ? contact.members === undefined ? t('Group chat', '群聊') : t(`${contact.members} members`, `${contact.members} 位成员`)
			: contact.badge || t('Friend', '好友');
		const identity = element('div', 'lp-contact-detail');
		const name = element('h2', '', contact.name);
		const id = element('small', 'lp-contact-id', group ? t(`Group ID: ${contact.id}`, `群 ID：${contact.id}`) : t(`User ID: ${contact.id}`, `用户 ID：${contact.id}`));
		const action = button(group ? t('Open group chat', '进入群聊') : t('Send message', '发消息'), 'comment-discussion', open, 'lp-primary');
		identity.append(avatar(contact.name, contact.avatarUrl, group ? groupGlyph : undefined), name, element('span', '', description), id, action);
		this.showInfo({ key, label, kind: 'contact', action }, identity);
	}

	private showInfo(detail: ProfileDetail, content: HTMLElement): void {
		this.previousContact = undefined;
		this.info.replaceChildren(content);
		this.showDetail(detail);
		this.info.scrollTop = 0;
		(detail.action ?? this.info).focus({ preventScroll: true });
	}

	private conversationActions(open: () => void, show: () => void, state?: ConversationState, contact?: StudioPerson | StudioGroup): IAction[] {
		const t = this.t, action = this.menuAction.bind(this);
		const items: IAction[] = [action('open', t('Open conversation', '打开会话'), open)];
		if (state) {
			const toggle = (setting: ConversationAction['setting'], label: string, value: boolean) => action(setting, label, () => this.changeConversation({ id: state.id, setting, value }));
			items.push(new Separator(), toggle('pin', state.pinned ? t('Unpin', '取消置顶') : t('Pin', '置顶'), !state.pinned),
				toggle('star', state.starred ? t('Remove star', '取消星标') : t('Star', '加星标'), !state.starred),
				toggle('read', state.unread ? t('Mark as read', '标为已读') : t('Mark as unread', '标为未读'), !!state.unread),
				toggle('mute', state.muted ? t('Unmute', '取消免打扰') : t('Mute', '消息免打扰'), !state.muted));
			if (!contact) { items.push(toggle('hide', t('Hide conversation', '从最近会话中移除'), true)); }
		}
		if (contact) {
			const group = hasKey(contact, { conversation: true });
			items.push(new Separator(), action('info', group ? t('View group info', '查看群聊信息') : t('View friend info', '查看好友资料'), show));
			if (!group) { items.push(action('remove', t('Remove friend…', '删除好友…'), () => this.removeFriend(contact))); }
		}
		return items;
	}

	private previewFavorite({ title, detail, conversation, time }: StudioFavorite, key: string): void {
		const t = this.t;
		const content = element('div', 'lp-favorite-preview');
		const source = this.inbox?.items.find(chat => chat.id === conversation)?.name;
		const heading = element('header');
		heading.append(icon('star-full'), element('h2', '', t('Favorite preview', '收藏预览')));
		content.append(heading);
		const saved = this.entryTime(time);
		if (saved) { saved.textContent = saved.title; }
		const byline = element('div', 'lp-favorite-meta');
		if (source) { byline.append(element('span', '', source)); }
		if (saved) { byline.append(saved); }
		if (byline.childElementCount) { content.append(byline); }
		if (detail && detail !== title) { content.append(element('strong', '', title)); }
		content.append(element('p', '', detail || title));
		this.showInfo({ key, kind: 'favorite', label: t('Favorite preview', '收藏预览') }, content);
	}

	private favoriteEntry(favorite: StudioFavorite): HTMLLIElement {
		const { id, title, detail, time } = favorite, t = this.t;
		const meta = element('span', 'lp-profile-time'), date = this.entryTime(time);
		if (date) { meta.append(date); }
		const key = 'favorite:' + id;
		const preview = () => this.previewFavorite(favorite, key);
		return this.entry(key, avatar('', undefined, 'star-full'), title, detail && detail !== title ? detail : '', preview, () => [
			this.menuAction('details', t('Preview', '预览'), preview),
			new Separator(), this.menuAction('unfavorite', t('Remove from favorites', '取消收藏'), () => this.mutate({ action: 'unfavorite', id }), !this.changing.has(id)),
		], meta);
	}

	private noticeEntry(notice: StudioNotice, local: boolean, time: number | undefined): HTMLLIElement {
		const { id, read, conversation } = notice, t = this.t;
		const request = id.startsWith('request:'), recent = !conversation && !request && notice.source === 'im';
		const source = notice.source === 'im' ? 'IM' : 'Studio';
		const detail = notice.legacyInvite ? t('Update the Studio server to respond to this request.', '更新 Studio 服务器后可处理此申请。') : notice.detail;
		const title = studioNoticeTitle(notice, t);
		const markRead = () => {
			if (!read) { return local ? this.readNative(id) : this.mutate({ action: 'read', id }); }
			return undefined;
		};
		const inviteId = id === 'request:' + notice.inviteId ? notice.inviteId : undefined;
		const scope = this.changing;
		const respond = (action: 'accept-invite' | 'decline-invite') => () => {
			if (inviteId && scope === this.changing) { return this.mutate({ action, id: inviteId }); }
			return undefined;
		};
		const responses = inviteId ? [
			{ id: 'accept-invite', label: t('Accept', '接受'), glyph: 'check', run: respond('accept-invite') },
			{ id: 'decline-invite', label: t('Decline', '拒绝'), glyph: 'close', run: respond('decline-invite') },
		] : [];
		const details = (origin: HTMLElement) => {
			this.showEntryDetails(t('Notification details', '通知详情'), title, detail ?? source, time, origin, responses);
			void markRead();
		};
		const open = (origin: HTMLElement) => {
			if (conversation) { void this.openChat({ conversation, title }, `${local ? 'local' : 'social'}-notice:${id}`); }
			else if (recent) { this.select('activity'); this.tabs.get('activity')?.focus({ preventScroll: true }); }
			else { details(origin); return; }
			void markRead();
		};
		const meta = element('span', 'lp-profile-time lp-notice-meta'), date = this.entryTime(time);
		if (date) { meta.append(date); }
		if (!read) {
			const dot = element('span', 'lp-notice-dot');
			dot.setAttribute('role', 'img'); dot.setAttribute('aria-label', t('Unread', '未读')); dot.title = t('Unread', '未读');
			meta.append(dot);
		}
		const mark = request ? avatar(notice.title, notice.avatarUrl) : avatar('', undefined, read ? 'mail-read' : 'mail');
		const viewDetails = t('View details', '查看详情');
		return this.entry(`${local ? 'local' : 'social'}-notice:${id}`, mark, title, detail ?? source, open, origin => {
			const items = [this.menuAction('open', conversation ? t('Open conversation', '打开会话') : recent ? t('View recent chats', '查看最近会话') : viewDetails, () => open(origin))];
			if (conversation || recent) { items.push(this.menuAction('details', viewDetails, () => details(origin))); }
			if (!read || responses.length) { items.push(new Separator()); }
			if (!read) { items.push(this.menuAction('read', t('Mark as read', '标为已读'), markRead, !this.changing.has(id))); }
			if (inviteId) {
				for (const choice of responses) { items.push(this.menuAction(choice.id, choice.label, choice.run, !this.changing.has(inviteId))); }
			}
			return items;
		}, meta);
	}

	private showEntryDetails(heading: string, title: string, detail: string | undefined, timestamp: number | undefined, origin: HTMLElement, options: LaunchpadOption[] = []): void {
		const content = element('div', 'lp-entry-detail');
		content.append(element('strong', '', title));
		if (detail && detail !== title) { content.append(element('p', '', detail)); }
		const time = this.entryTime(timestamp);
		if (time) { time.textContent = time.title; content.append(time); }
		this.picker.choices(heading, options, origin, content);
	}

	private async changeConversation(action: ConversationAction): Promise<void> {
		const changing = this.changing;
		if (changing.has(action.id)) { return; }
		changing.add(action.id);
		try {
			await this.actions.changeConversation(action);
			if (changing === this.changing) {
				this.failure = undefined;
				const key = this.lastChatKey;
				if (action.setting === 'hide' && action.value && key &&
					this.storage?.getObject<{ conversation: string }>(key, StorageScope.PROFILE)?.conversation === action.id) {
					this.storage.remove(key, StorageScope.PROFILE);
				}
			}
		} catch {
			if (changing === this.changing) {
				this.failure = { query: this.query, reason: 'change' }; this.renderRows();
			}
		} finally { changing.delete(action.id); }
	}

	private async mutate(action: SocialAction): Promise<void> {
		const changing = this.changing, section = this.section;
		if (changing.has(action.id)) { return; }
		changing.add(action.id); this.renderRows();
		try {
			await this.actions.change(action);
			if (changing !== this.changing) { return; }
			for (const { snapshot } of this.cache.values()) {
				if (action.action === 'remove') { snapshot.people = snapshot.people.filter(p => p.id !== action.id); }
				if (action.action === 'unfavorite') { snapshot.favorites = snapshot.favorites.filter(f => f.id !== action.id); }
				if (action.action === 'read' || action.action.endsWith('-invite')) {
					snapshot.notices = snapshot.notices.map(n => n.id === action.id || n.inviteId === action.id ? { ...n, read: true, inviteId: action.action === 'read' ? n.inviteId : undefined } : n);
				}
			}
			this.failure = undefined; this.refresh();
		} catch { if (changing === this.changing && section === this.section) { this.failure = { query: this.query, reason: 'change' }; } }
		finally { changing.delete(action.id); if (changing === this.changing && this.active) { this.renderRows(); } }
	}

	private async markAllRead(): Promise<void> {
		if (this.markingAll) { return; }
		const owner = this.changing;
		const existing = new Set([...this.cache.values()].flatMap(({ snapshot }) => snapshot.notices.map(notice => notice.id)));
		this.markingAll = true; this.markAllFailed = false; this.renderRows();
		try {
			await this.actions.readAllNotices();
			if (owner !== this.changing) { return; }
			for (const { snapshot } of this.cache.values()) {
				snapshot.notices = snapshot.notices.map(notice => existing.has(notice.id) ? { ...notice, read: true } : notice);
			}
			this.failure = undefined;
		} catch {
			if (owner === this.changing) { this.markAllFailed = true; }
		} finally {
			if (owner === this.changing) {
				this.markingAll = false;
				this.refresh();
				if (this.active) { this.renderRows(); }
			}
		}
	}

	private renderSection(): void {
		this.openIm.hidden = !this.platform || !this.account?.signedIn;
		for (const [id, b] of this.tabs) {
			const selected = this.section === id; b.hidden = !this.platform && id !== 'notifications'; b.setAttribute('aria-selected', String(selected)); b.tabIndex = selected ? 0 : -1;
			if (selected) { this.heading.textContent = b.title; this.content.setAttribute('aria-labelledby', b.id); }
		}
		this.peopleTools.hidden = this.section !== 'people' || !this.platform || !this.account?.signedIn;
		this.recentTools.hidden = this.section !== 'activity' || !this.platform || !this.account?.signedIn;
		this.renderRows();
	}

	private renderRows(): void {
		const t = this.t, needsSocial = this.section !== 'activity' && this.platform && !!this.account?.signedIn;
		const query = this.query, snapshot = this.cache.get(query)?.snapshot, dismissed = this.dismissedSocialNoticeIds;
		const data = this.section === 'notifications' && snapshot && dismissed?.size
			? { ...snapshot, notices: snapshot.notices.filter(n => n.read !== true || n.inviteId || n.legacyInvite || !dismissed.has(n.id)) }
			: snapshot;
		const directory = data?.directory ?? this.cache.get('')?.snapshot.directory;
		const directoryUnavailable = this.section === 'people' && data?.directoryUnavailable;
		this.readAll.hidden = this.section !== 'notifications';
		setActionLoading(this.readAll, this.markingAll);
		this.readAll.disabled = this.markingAll || !(this.markAllFailed || this.notificationUnread || data?.notices.some(notice => !notice.read));
		const failure = this.failure?.query === query ? this.failure.reason : undefined;
		const friends = data?.people ?? (query ? this.cache.get('')?.snapshot.people.filter(p => p.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())) : undefined);
		this.status.replaceChildren();
		const connecting = this.section === 'activity' && this.platform && !!this.account?.signedIn && this.inbox?.connection === 'connecting';
		const account = this.account;
		if (this.platform && (!account || account.status === 'checking')) {
			this.status.append(loadingStatus(t('Checking account…', '正在检查账号…')));
		} else if (this.platform && account && !account.signedIn) {
			if (account.status === 'expired' || account.status === 'error') {
				this.status.append(account.statusLabel || (account.status === 'expired' ? t('Server Sign-in Expired', '服务器登录已过期') : t('Server Connection Error', '服务器连接异常')));
			}
			this.status.append(account.status === 'error' && account.hasAccount
				? button(t('Retry connection', '重试连接'), 'refresh', this.actions.retryConnection, 'lp-primary')
				: button(t('Sign in', '登录'), 'sign-in', this.actions.signIn, 'lp-primary'));
		} else if (this.section === 'activity' && this.inbox?.connection === 'offline') {
			this.status.append(this.inbox.message || t('Could not connect to IM.', '无法连接 IM。'), button(t('Retry', '重试'), 'refresh', this.actions.retryConnection));
		} else if (this.section === 'notifications' && this.markAllFailed) {
			this.status.textContent = t('Could not mark all notifications as read. Try again.', '未能将所有通知标为已读，请重试。');
		} else if (failure === 'change') {
			this.status.textContent = t('Change could not be saved.', '更改未能保存。');
		} else if (needsSocial) {
			if (failure) {
				const message = failure === 'unsupported'
					? t('This server does not provide Studio social data. Check the server version and retry.', '当前服务器未提供 Studio 社交接口，请确认服务器版本后重试。')
					: t('Studio social data is unavailable.', '暂时无法读取 Studio 社交数据。');
				this.status.append(icon('warning'), message, button(t('Retry', '重试'), 'refresh', () => this.refresh()));
			} else if (directoryUnavailable) {
				this.status.append(icon('warning'), t('Could not refresh groups.', '暂时无法刷新群聊。'), button(t('Retry', '重试'), 'refresh', () => this.refresh()));
			} else if (!data || this.section === 'people' && !directory && this.pending?.directory) {
				this.status.append(loadingStatus(t('Loading…', '正在加载…')));
			}
		}
		const items: HTMLLIElement[] = [];
		this.rowByKey.clear();
		if (this.section === 'activity') {
			for (const c of this.inbox?.items ?? []) {
				items.push(this.entries(c, c.preview, 'chat:' + c.id, () => void this.openChat({ conversation: c.id, title: c.name }), c, undefined, c.group));
			}
		} else if (this.section === 'people') {
			const byPeer = new Map(directory?.conversations.flatMap(c => c.peerId ? [[c.peerId, c] as const] : []));
			const byId = new Map(directory?.conversations.map(c => [c.id, c] as const));
			for (const p of friends ?? []) {
				const chat = byPeer.get(p.id);
				const key = 'person:' + p.id;
				const target = chat ? { conversation: chat.id, title: p.name } : { user: p.id, title: p.name };
				items.push(this.entries(p, '', key, () => void this.openChat(target, key), chat, p));
			}
			for (const g of directory?.groups ?? []) {
				if (query && !g.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) && !g.id.includes(query)) { continue; }
				const detail = g.members !== undefined ? t(`${g.members} members`, `${g.members} 位成员`) : '';
				const key = 'group:' + g.id;
				const target = { conversation: g.conversation, title: g.name };
				items.push(this.entries(g, detail, key, () => void this.openChat(target, key), byId.get(g.conversation), g, true));
			}
		} else if (this.section === 'favorites') {
			for (const f of data?.favorites ?? []) {
				items.push(this.favoriteEntry(f));
			}
		} else {
			const notices = [
				...this.nativeNotices.map(notice => ({ notice, local: true, time: notice.time ?? localNoticeTime(notice.id) })),
				...(data?.notices ?? []).map(notice => ({ notice, local: false, time: notice.time })),
			];
			for (const { notice, local, time } of notices.sort((a, b) => (b.time ?? 0) - (a.time ?? 0))) {
				items.push(this.noticeEntry(notice, local, time));
			}
		}
		const active = mainWindow.document.activeElement;
		const focused = this.rows.contains(active) ? active as HTMLButtonElement : undefined;
		const findEntry = (key?: string) => key ? this.rowByKey.get(key) : undefined;
		this.picker.moveOrigin(origin => this.rows.contains(origin) ? findEntry(origin.dataset.key) : undefined);
		this.rows.replaceChildren(...items);
		if (this.previousContact && !findEntry(this.previousContact.key)) { this.previousContact = undefined; this.navigate(); }
		if (this.selected && this.selected.kind !== 'chat' && !this.selected.key.startsWith('search:') && !findEntry(this.selected.key)) { this.closeDetail(); }
		if (focused) { (findEntry(focused.dataset.key) ?? this.tabs.get(this.section))?.focus({ preventScroll: true }); }
		this.count.textContent = String(items.length); this.count.hidden = !items.length;
		const accountUnavailable = this.platform && this.section !== 'notifications' &&
			(!this.account || this.account.status === 'checking' || (this.account.status === 'error' && this.account.hasAccount));
		this.empty.hidden = items.length > 0 || connecting || (this.section === 'activity' && this.inbox?.connection === 'offline') || accountUnavailable || (needsSocial && (!data || !!failure || !!directoryUnavailable));
		if (!this.empty.hidden) {
			const guest = this.platform && !this.account?.signedIn;
			const label = this.section === 'people' ? guest ? t('Sign in to see your friends and groups.', '登录后可查看好友和群聊。') : query ? t('No matching friends or groups.', '没有匹配的好友或群聊。') : t('No friends or groups yet.', '暂无好友或群聊。')
				: this.section === 'favorites' ? guest ? t('Sign in to see your favorites.', '登录后可查看收藏。') : t('No favorites yet.', '暂无收藏。')
					: this.section === 'activity' ? guest ? t('Sign in to see your recent chats.', '登录后可查看最近会话。') : this.inbox?.message || t('No recent chats.', '暂无最近会话。') : t('No notifications.', '暂无通知。');
			this.empty.replaceChildren(icon(this.section === 'people' ? query ? 'search' : 'organization' : this.section === 'favorites' ? 'star-empty' : this.section === 'activity' ? 'comment-discussion' : 'bell'), element('p', '', label));
		}
	}

	private async removeFriend(person: StudioPerson): Promise<void> {
		const owner = this.changing;
		if (await this.actions.confirmRemoveFriend(person.name) && owner === this.changing) { await this.mutate({ action: 'remove', id: person.id }); }
	}
	override dispose(): void { this.active = false; this.pending = undefined; this.changing = new Set(); super.dispose(); }
}
