/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Emitter } from '../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import type { URI } from '../../base/common/uri.js';
import { generateUuid, isUUID } from '../../base/common/uuid.js';
import type { IContextKeyService } from '../../platform/contextkey/common/contextkey.js';
import type { IInstantiationService, ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import type { IStorageService } from '../../platform/storage/common/storage.js';
import type { IWebviewElement, IWebviewService } from '../contrib/webview/browser/webview.js';
import type { IWebviewViewService } from '../contrib/webviewView/browser/webviewViewService.js';
import { BotChatTools, type EntryNavigation, type BotChatPreview, type BotChatToolsContext, type BotChatToolsFolder, type LaunchpadToolId } from './studioLaunchpadBotChatTools.js';
import { createStudioFolderGit, type StudioFolderGit } from './studioSourceControl.js';
import type { GitStatus, GitToolRequest, GitTurn } from './studioLaunchpadGit.js';
import type { LaunchpadProject } from './studioLaunchpadCards.js';

export interface BotChatActions {
	storage: IStorageService;
	instantiation: IInstantiationService;
	webviews: IWebviewService;
	views: IWebviewViewService;
	keys: IContextKeyService;
	localUri(project: LaunchpadProject): string | undefined;
	workspace(project: LaunchpadProject, entryId?: string, conversationId?: string): void;
	openFolder(directory: string): void;
}

export const entryWorkbenches = {
	bot: { storage: 'botChats', name: 'Bot', glyph: 'comment-discussion', view: 'studio.launchpadBotChat', list: 'studio.internalListBotChats', failed: 'studio.internalBotChatFailed', preview: 'studio.internalBotChatPreview' },
	workflow: { storage: 'workflows', name: 'Workflow', glyph: 'type-hierarchy', view: 'studio.launchpadProjectRuns', list: 'studio.internalListProjectRuns', failed: 'studio.internalProjectRunFailed', preview: 'studio.internalProjectRunPreview' },
	kanban: { storage: 'kanban', name: 'Kanban', glyph: 'layout', view: 'studio.launchpadKanban', list: 'studio.internalListKanbanBoards', failed: 'studio.internalKanbanFailed', preview: 'studio.internalKanbanPreview' },
} as const;
export type WorkbenchKind = keyof typeof entryWorkbenches;
export interface BotChatTarget { owner: string | null; uri: string; projectId: string; entryId: string; conversationId?: string; explicitConversation?: boolean }
export interface BotChatRequest { action: string; id?: string; requestId?: string; pinned?: boolean; title?: string; avoidOccupied?: boolean }

/** Keep the webview in its original DOM parent: moving an iframe reloads its document. */
export class BotChatFrame extends Disposable {
	readonly request = generateUuid();
	private readonly visibility = this._register(new Emitter<boolean>());
	private readonly surface = document.createElement('div');
	private readonly deadline: RunOnceScheduler;
	private readonly selectionDeadline: RunOnceScheduler;
	private readonly webview: IWebviewElement;
	private flushRequest?: { id: string; done(value: boolean): void };
	private selectionRequest?: BotChatRequest;
	private lastSelectionRequest?: string;
	private taggedSelections = false;
	private renderedId?: string;
	private unsaved = false;
	private visible: boolean;
	private cancelNavigation?: () => void;
	private ready = false;
	private loaded = false;
	private busy = false;
	private boardPhase?: 'open' | 'starting' | 'running' | 'failed';
	git?: GitStatus;
	private gitReportId?: string;
	private readonly folderBinding = this._register(new DisposableStore());
	private folderSource?: { id: string; uri: string; git: StudioFolderGit };
	get folderGit() { return this.folderSource?.git; }
	private conversationId?: string;
	private latestGitTurn?: string;
	private tools?: BotChatTools;
	private toolsInset = 36;
	private lastToolsInset?: number;
	get connected(): boolean { return this.ready; }
	get running(): boolean { return this.busy; }
	get dirty(): boolean { return this.busy || this.boardPhase === 'starting' || this.unsaved || !!this.tools?.dirty; }
	get canStopBoard(): boolean { return this.boardPhase === 'starting' || this.boardPhase === 'running'; }
	get selecting(): boolean { return !!this.selectionRequest; }
	get toolsOpen(): boolean { return !!this.tools?.isOpen; }

	constructor(private readonly kind: WorkbenchKind, private readonly actions: BotChatActions, body: HTMLElement, title: string, target: BotChatTarget, selected: (id?: string) => void, error: (reason: string) => void, standby = false,
		private readonly createTools?: (accessor: ServicesAccessor) => BotChatToolsContext, private readonly gitChanged?: (turn?: GitTurn) => void) {
		super();
		const viewType = entryWorkbenches[kind].view;
		this.surface.className = 'lp-chat-surface';
		this.visible = !standby;
		this.surface.inert = standby;
		body.prepend(this.surface);
		const source = new CancellationTokenSource();
		this._register(toDisposable(() => source.dispose(true)));
		const webview = this.webview = this._register(actions.webviews.createWebviewElement({ providedViewType: viewType, title, options: {}, contentOptions: {}, extension: undefined }));
		webview.setContextKeyService(this._register(actions.keys.createScoped(this.surface)));
		webview.state = JSON.stringify({ ...target, request: this.request });
		const fail = (reason: string) => { if (!this._store.isDisposed) { error(reason); } };
		this.deadline = this._register(new RunOnceScheduler(() => fail('timeout'), 60000));
		this.selectionDeadline = this._register(new RunOnceScheduler(() => fail('selection'), 15000));
		this._register(webview.onFatalError(() => fail('failed')));
		this._register(webview.onMessage(({ message }) => {
			if (kind === 'bot' && this.createTools && message?.type === 'workflow-bot-git' && typeof message.id === 'string' && isUUID(message.id)) {
				// Even an empty report means the CLI owns detection for this chat.
				this.gitReportId = message.id;
				const git = message.git;
				const repository = typeof git?.repository === 'string' && /^[a-f0-9]{64}$/.test(git.repository) ? git.repository : undefined;
				const previous = this.git;
				this.git = git && typeof git.branch === 'string' && git.branch.length <= 256
					&& [git.changed, git.ahead, git.behind].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9)
					? { id: message.id, repository, branch: git.branch, changed: git.changed, ahead: git.ahead, behind: git.behind } : undefined;
				if (previous?.repository !== this.git?.repository || previous?.id !== this.git?.id) {
					if (this.git?.repository) { this.post({ action: 'git-tool-ready', id: this.git.id }); }
					this.tools?.refreshGit();
				}
				gitChanged?.();
				return;
			}
			if (kind === 'bot' && (message?.type === 'workflow-git-open' || message?.type === 'workflow-git-reply')) {
				if (!this.git?.repository || this.git.id !== message.id || message.id !== this.conversationId) { return; }
				if (message.type === 'workflow-git-open' && !this.surface.inert && this.ready && typeof message.messageId === 'string'
					&& message.messageId.length > 0 && message.messageId.length <= 512 && Number.isSafeInteger(message.index) && message.index >= 0 && message.index < 10000) {
					gitChanged?.({ messageId: message.messageId, index: message.index });
				} else if (message.type === 'workflow-git-reply' && typeof message.requestId === 'string' && isUUID(message.requestId)) {
					this.tools?.gitReply(message.requestId, message.result);
				}
				return;
			}
			if (message?.type === 'workflow-frame-ready') {
				this.loaded = true;
				this.taggedSelections = false;
				if (kind === 'bot' && this.createTools && this.surface.inert) { this.post({ action: 'git-hidden' }); }
				this.syncToolsInset(true);
			}
			if (kind === 'kanban') {
				// Older CLIs only acknowledge the outer frame. Only a board receipt can mark it running.
				if (message?.type === 'workflow-kanban') {
					if (!['open', 'starting', 'running', 'failed'].includes(message.phase) || message.phase === this.boardPhase) { return; }
					this.boardPhase = message.phase;
					this.busy = this.boardPhase === 'running';
					if (this.ready) { selected(); }
					return;
				}
				if (message?.type !== 'workflow-frame-ready' || this.ready) { return; }
			} else if (kind === 'workflow') {
				// A fresh Workflow opens its parameter form without creating a run.
				if (message?.type !== 'workflow-workbench' || message.id !== undefined && (typeof message.id !== 'string' || !isUUID(message.id))) { return; }
			} else {
				if (message?.type !== 'workflow-bot-chat' || typeof message.id !== 'string' || !isUUID(message.id)) { return; }
				if (!this.ready && target.conversationId && target.explicitConversation !== false && message.id !== target.conversationId) { return; }
				if (message.selectionRequestId) {
					if (message.selectionRequestId !== this.lastSelectionRequest) { return; }
					this.taggedSelections = true;
				} else if (this.taggedSelections) { return; }
				const request = this.selectionRequest;
				if (request) {
					// Older projects acknowledge by conversation ID. A background flush
					// is never evidence that the requested conversation was rendered.
					if (!message.selectionRequestId && message.flushed && message.flushed !== request.requestId) { return; }
					if (!request.avoidOccupied && (request.id ? message.id !== request.id : message.id === this.renderedId)) { return; }
					this.selectionDeadline.cancel();
					this.selectionRequest = undefined;
					this.surface.inert = !this.visible;
				} else if (message.flushed && this.renderedId && message.id !== this.renderedId) { return; }
				this.renderedId = message.id;
				this.unsaved = message.unsaved === true;
			}
			if (kind === 'bot') {
				const switched = this.conversationId !== message.id;
				const gitTurn = typeof message.gitTurn === 'string' && message.gitTurn.length <= 512 ? message.gitTurn : undefined;
				const completed = !switched && (this.busy && !message.busy || !!gitTurn && this.latestGitTurn !== gitTurn);
				this.conversationId = message.id;
				this.latestGitTurn = gitTurn;
				if (switched || completed) { this.tools?.refreshGit(completed); }
			}
			if (kind !== 'kanban') { this.busy = message.busy === true; }
			this.deadline.cancel();
			this.ready = true;
			if (this.flushRequest && this.flushRequest.id === message.flushed) { this.flushRequest.done(true); }
			selected(kind === 'kanban' ? undefined : message.id);
		}));
		webview.mountTo(this.surface, mainWindow);
		this.deadline.schedule(standby ? 20000 : 60000);
		void actions.views.resolve(viewType, { title, webview, onDidChangeVisibility: this.visibility.event, onDispose: webview.onDidDispose,
			dispose: () => fail('closed'), show: preserveFocus => { if (!preserveFocus && !this.surface.inert && !this._store.isDisposed) { webview.focus(); } },
		}, source.token).then(() => {
			if (!this._store.isDisposed && !this.visible) { this.visibility.fire(false); }
		}, () => fail('failed'));
	}

	// Older CLIs do not report Git status. Only bind to a folder resolved by
	// the workbench, and only after the frame confirms the selected conversation.
	syncFolderGit(id?: string, folder?: URI): void {
		const useFolder = this.createTools && id && folder && id === this.conversationId && !this.selecting && this.gitReportId !== id;
		if (useFolder && this.folderSource?.id === id && this.folderSource.uri === folder.toString()) { return; }
		if (this.folderSource) {
			this.folderSource = undefined;
			this.tools?.refreshGit();
			this.folderBinding.clear();
		}
		if (!useFolder || !createStudioFolderGit) { return; }
		const git = this.folderBinding.add(createStudioFolderGit(folder, this.actions.instantiation));
		this.folderSource = { id, uri: folder.toString(), git };
		this.folderBinding.add(git.onDidChange(() => {
			this.tools?.refreshGit();
			this.gitChanged?.();
		}));
		git.setVisible(this.visible);
	}

	private ensureTools(accessor: ServicesAccessor, area: HTMLElement): BotChatTools | undefined {
		if (!this.tools && this.createTools) {
			const currentFolderGit = () => this.folderGit;
			this.tools = this._register(new BotChatTools(area, {
				...this.createTools(accessor),
				get folderGit() { return currentFolderGit(); },
				git: this.kind === 'bot' ? {
					services: this.actions,
					current: () => this.git?.id === this.conversationId ? this.git : undefined,
					latestTurn: () => this.latestGitTurn,
					send: request => {
						if (!this.surface.inert && this.ready && this.conversationId === request.id) { this.post(request); }
					},
				} : undefined,
			}));
			this.tools.setVisible(!this.surface.inert);
		}
		return this.tools;
	}

	preview(accessor: ServicesAccessor, target: BotChatPreview, area: HTMLElement) {
		if (!this.ready || this.surface.inert || this._store.isDisposed) { return undefined; }
		return this.ensureTools(accessor, area)?.open(accessor, target);
	}

	toggleTools(accessor: ServicesAccessor, area: HTMLElement, open?: boolean): void {
		if (this.surface.inert || this._store.isDisposed) { return; }
		const next = open ?? !this.toolsOpen;
		if (!next && !this.tools) { return; }
		this.ensureTools(accessor, area)?.setOpen(next);
	}

	openGit(accessor: ServicesAccessor, area: HTMLElement, turn?: GitTurn): void {
		if (!this.ready || this.surface.inert || this._store.isDisposed) { return; }
		this.ensureTools(accessor, area)?.openGit(turn);
	}

	openTool(accessor: ServicesAccessor, area: HTMLElement, id: LaunchpadToolId): Promise<void> {
		if (this.surface.inert || this._store.isDisposed) { return Promise.resolve(); }
		return this.ensureTools(accessor, area)?.openTool(id) ?? Promise.resolve();
	}

	openFolder(accessor: ServicesAccessor, area: HTMLElement, folder: BotChatToolsFolder): Promise<void> {
		if (this.surface.inert || this._store.isDisposed) { return Promise.resolve(); }
		return this.ensureTools(accessor, area)?.openFolder(folder) ?? Promise.resolve();
	}

	refreshTools(): void {
		this.tools?.refreshContext();
	}

	focusToolsClose(): void {
		this.tools?.focusCollapse();
	}

	setToolsInset(inset: number): void {
		this.toolsInset = Math.max(0, Math.round(inset));
		this.syncToolsInset();
	}

	private syncToolsInset(force = false): void {
		if (this._store.isDisposed) { return; }
		const right = this.toolsOpen ? 0 : this.toolsInset;
		if (!force && this.lastToolsInset === right) { return; }
		this.lastToolsInset = right;
		void this.webview.postMessage({
			type: 'workflow-host',
			windowChrome: { active: right > 0, height: 52, left: 0, right, toolsOnly: true },
		});
	}

	setVisible(visible: boolean): void {
		if (this.visible === visible) { return; }
		this.visible = visible;
		if (!visible) { this.cancelNavigation?.(); }
		this.surface.inert = !visible || this.selecting;
		if (this.selecting) {
			if (visible) { this.selectionDeadline.schedule(); } else { this.selectionDeadline.cancel(); }
		}
		this.folderGit?.setVisible(visible);
		this.tools?.setVisible(visible);
		this.visibility.fire(visible);
		if (this.kind === 'bot' && this.createTools && this.loaded) { this.post({ action: visible ? 'git-visible' : 'git-hidden' }); }
		// Background frames can have their first paint throttled by Chromium.
		if (!this.ready) {
			if (visible) { this.deadline.schedule(); } else { this.deadline.cancel(); }
		}
	}

	/** Only the destination document can confirm the rendered selection. */
	navigate(target: EntryNavigation): Promise<boolean> {
		this.cancelNavigation?.();
		if (!this.visible || this._store.isDisposed) { return Promise.resolve(false); }
		return new Promise(resolve => {
			const done = (ok: boolean) => {
				this.cancelNavigation = undefined;
				mainWindow.clearTimeout(timer);
				listener.dispose();
				resolve(ok);
			};
			this.cancelNavigation = () => done(false);
			const timer = mainWindow.setTimeout(() => done(false), 20000);
			const send = () => void this.webview.postMessage({ type: 'workflow-host', entryNavigation: target });
			const listener = this.webview.onMessage(({ message }) => {
				if (message?.type === 'workflow-frame-ready') { send(); }
				if (message?.type === 'workflow-entry-ready' && message.version === 1 && message.requestId === target.requestId &&
					message.projectId === target.projectId && message.entryId === target.entryId &&
					message.runId === target.runId && message.conversationId === target.conversationId &&
					(!target.turnId || message.turnId === target.turnId) && this.visible) { done(true); }
			});
			if (this.loaded) { send(); }
		});
	}

	stopBoard(): void {
		if (this.canStopBoard && !this._store.isDisposed) {
			void this.webview.postMessage({ type: 'workflow-host', stopKanban: true });
		}
	}

	post(botChat: BotChatRequest | GitToolRequest): void {
		if (this.kind === 'kanban') { return; }
		if (this.kind === 'bot' && (botChat.action === 'open' || botChat.action === 'new')) {
			this.lastSelectionRequest = generateUuid();
			botChat = { ...botChat, requestId: this.lastSelectionRequest };
			this.syncFolderGit();
			this.selectionRequest = botChat;
			this.surface.inert = true;
			if (this.visible) { this.selectionDeadline.schedule(); }
		}
		void this.webview.postMessage(this.kind === 'workflow' ? { type: 'workflow-host', workflowRun: botChat } : { type: 'workflow-host', botChat });
	}

	retrySelection(): void {
		if (!this.visible || !this.selectionRequest || this._store.isDisposed) { return; }
		this.selectionDeadline.schedule();
		void this.webview.postMessage({ type: 'workflow-host', botChat: this.selectionRequest });
	}

	flush(background = false): Promise<boolean> {
		if (!this.ready || this.kind === 'kanban') { return Promise.resolve(true); }
		this.flushRequest?.done(false);
		return new Promise(resolve => {
			const id = generateUuid();
			// A parked document can finish saving after a long upload or submission.
			const timer = background ? undefined : mainWindow.setTimeout(() => done(false), 5000);
			const done = (value: boolean) => {
				mainWindow.clearTimeout(timer);
				this.flushRequest = undefined;
				resolve(value);
			};
			this.flushRequest = { id, done };
			this.post({ action: 'flush', requestId: id });
		});
	}

	override dispose(): void {
		this.cancelNavigation?.();
		this.flushRequest?.done(false);
		super.dispose();
		this.surface.remove();
	}
}
