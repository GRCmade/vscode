/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../base/common/async.js';
import { CancellationTokenSource } from '../../base/common/cancellation.js';
import { Emitter } from '../../base/common/event.js';
import { Disposable, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { isUUID } from '../../base/common/uuid.js';
import { mainWindow } from '../../base/browser/window.js';
import type { BotChatActions } from './studioLaunchpadBotChatFrame.js';
import type { BotChatToolsContext } from './studioLaunchpadBotChatTools.js';
import { button, element } from './studioLaunchpadPicker.js';
import { createStudioSourceControl, type StudioFolderGit, type StudioGitMode, type StudioSourceControl } from './studioSourceControl.js';

export interface GitStatus {
	id: string; repository?: string; branch: string; changed: number; ahead: number; behind: number;
}
export interface GitTurn { messageId: string; index: number }
export interface GitToolRequest {
	action: 'git-refresh' | 'git-read' | 'git-run' | 'git-tool-ready';
	id: string;
	requestId?: string;
	messageId?: string;
	fileId?: string;
	ticket?: string;
	operation?: string;
}
export interface GitToolConnection {
	readonly services: Pick<BotChatActions, 'keys' | 'webviews' | 'views'>;
	current(): GitStatus | undefined;
	latestTurn(): string | undefined;
	send(request: GitToolRequest): void;
}

type Mode = 'workspace' | 'turn' | StudioGitMode;

function gitModes(t: BotChatToolsContext['t'], select: (id: Mode) => void, review: boolean) {
	const bar = element('div', 'lp-git-modes');
	bar.setAttribute('role', 'group');
	bar.ariaLabel = t('Git views', 'Git 视图');
	const buttons: HTMLButtonElement[] = [];
	const mode = (id: Mode, label: string, glyph: string) => {
		const item = button(label, glyph, () => select(id), 'lp-git-mode');
		item.dataset.mode = id;
		item.title = item.ariaLabel = label;
		bar.append(item);
		buttons.push(item);
		return item;
	};
	if (review) { mode('workspace', t('Working Tree', '工作区'), 'diff'); }
	const turn = review ? mode('turn', t('Turn Changes', '本轮变更'), 'comment-discussion') : undefined;
	mode('scm', t('Source Control', '源代码管理'), 'source-control');
	mode('graph', t('Git Graph', '提交图'), 'git-merge');
	return {
		bar, turn,
		update(active: Mode) {
			for (const item of buttons) {
				item.setAttribute('aria-pressed', String(item.dataset.mode === active));
			}
		},
	};
}

/** Saved folders have native Git, even when there is no conversation review. */
export class LaunchpadFolderGitTool extends Disposable {
	private readonly root = element('div', 'lp-git-tool');
	private readonly pane: StudioSourceControl;
	private mode: StudioGitMode = 'scm';

	constructor(parent: HTMLElement, git: StudioFolderGit, t: BotChatToolsContext['t']) {
		super();
		const modes = gitModes(t, id => {
			if (id === 'scm' || id === 'graph') {
				this.mode = id;
				modes.update(id);
				this.pane.setVisible(!this.root.hidden, id);
			}
		}, false);
		const host = element('div', 'lp-git-scm');
		this.root.hidden = true;
		this.root.append(modes.bar, host);
		parent.append(this.root);
		this._register(toDisposable(() => this.root.remove()));
		this.pane = this._register(git.createPane(host, t));
		modes.update(this.mode);
	}

	setVisible(visible: boolean): void {
		this.root.hidden = !visible;
		this.pane.setVisible(visible, this.mode);
	}
}

/** A conversation owns its review surface, requests and native SCM pane. Never
 * use project-supplied paths, commands or markup to create a workbench view. */
export class LaunchpadGitTool extends Disposable {
	private readonly root = element('div', 'lp-git-tool');
	private readonly review = element('div', 'lp-git-review');
	private readonly scm = element('div', 'lp-git-scm');
	private readonly notice = element('div', 'lp-git-loading');
	private readonly modes: ReturnType<typeof gitModes>;
	private readonly view: ReturnType<BotChatActions['webviews']['createWebviewElement']>;
	private readonly visibility = this._register(new Emitter<boolean>());
	private readonly native = this._register(new MutableDisposable<StudioSourceControl>());
	private readonly refresh = this._register(new RunOnceScheduler(() => {
		if (this.visible && this.matches()) { this.connection.send({ action: 'git-refresh', id: this.id }); }
	}, 240));
	private readonly id: string;
	private readonly repository: string;
	private mode: Mode = 'workspace';
	private turn?: GitTurn;
	private folder?: string;
	private ready = false;
	private visible = false;
	private reviewing = false;
	private needsRead = true;
	private readRequest?: string;
	private actionRequest?: string;

	constructor(parent: HTMLElement, private readonly ctx: BotChatToolsContext, private readonly connection: GitToolConnection) {
		super();
		const { t } = ctx;
		const current = connection.current()!;
		this.id = current.id;
		this.repository = current.repository!;
		this.modes = gitModes(t, id => this.select(id), true);
		const latest = this.connection.latestTurn();
		if (latest) { this.turn = { messageId: latest, index: 0 }; }
		this.modes.turn!.hidden = !this.turn;
		this.notice.setAttribute('role', 'status');
		this.notice.textContent = t('Opening Git changes…', '正在打开 Git 变更…');
		this.root.hidden = true;
		this.review.hidden = this.scm.hidden = true;
		this.root.append(this.modes.bar, this.notice, this.review, this.scm);
		parent.append(this.root);
		this._register(toDisposable(() => this.root.remove()));
		const { keys, webviews, views } = connection.services;
		const viewType = 'studio.launchpadGitReview', title = t('Git changes', 'Git 变更');
		const webview = this.view = this._register(webviews.createWebviewElement({ providedViewType: viewType, title, options: {}, contentOptions: {}, extension: undefined }));
		webview.setContextKeyService(this._register(keys.createScoped(this.review)));
		const source = new CancellationTokenSource();
		this._register(toDisposable(() => source.dispose(true)));
		const fail = () => {
			if (this._store.isDisposed) { return; }
			this.ready = false;
			this.notice.textContent = t('Could not open the Git preview. Close the Git tab and try again.', '无法打开 Git 预览，请关闭 Git 标签后重试。');
			this.layout();
		};
		this._register(webview.onFatalError(fail));
		this._register(webview.onMessage(({ message }) => {
			if (message?.type === 'git-ready') { this.ready = this.needsRead = true; this.layout(); return; }
			if (!this.reviewing || !this.matches()) { return; }
			if (message?.type === 'git-refresh') { this.refresh.schedule(); return; }
			if (typeof message?.requestId !== 'string' || !isUUID(message.requestId)) { return; }
			const requestId = message.requestId;
			if (message.type === 'bot-git-workspace' && this.mode === 'workspace' ||
				message.type === 'bot-git-review' && this.mode === 'turn' && message.messageId === this.turn?.messageId) {
				const fileId = this.mode === 'workspace' && typeof message.fileId === 'string' && isUUID(message.fileId) ? message.fileId : undefined;
				this.readRequest = requestId;
				connection.send({ action: 'git-read', id: this.id, requestId, fileId, messageId: this.mode === 'turn' ? this.turn?.messageId : undefined });
			} else if (message.type === 'git-action' && this.mode === 'workspace' && typeof message.ticket === 'string' && isUUID(message.ticket)
				&& ['fetch', 'pull', 'push', 'sync', 'publish'].includes(message.action)) {
				this.actionRequest = requestId;
				connection.send({ action: 'git-run', id: this.id, requestId, ticket: message.ticket, operation: message.action });
			}
		}));
		webview.mountTo(this.review, mainWindow);
		void views.resolve(viewType, { title, webview, onDidChangeVisibility: this.visibility.event, onDispose: webview.onDidDispose,
			dispose: fail, show: preserveFocus => { if (!preserveFocus && this.reviewing) { webview.focus(); } },
		}, source.token).then(undefined, fail);
	}

	matches(): boolean {
		const current = this.connection.current();
		return current?.id === this.id && current.repository === this.repository;
	}

	show(turn?: GitTurn): void {
		if (turn) { this.turn = turn; this.modes.turn!.hidden = false; }
		this.select(turn ? 'turn' : 'workspace', true);
	}

	turnCompleted(): void {
		const latest = this.connection.latestTurn();
		// Never replace a historical comparison while the user is reading it.
		if (latest && this.mode !== 'turn') {
			this.turn = { messageId: latest, index: 0 };
			this.modes.turn!.hidden = false;
		}
		if (this.mode === 'workspace' && this.reviewing && !this.actionRequest) {
			void this.view.postMessage({ type: 'git-reload' });
		}
	}

	private select(mode: Mode, reload = false): void {
		if (!reload && this.mode === mode) { return; }
		this.mode = mode;
		this.needsRead = true;
		this.layout();
	}

	setVisible(visible: boolean): void {
		if (this.visible !== visible && !visible && this.mode === 'workspace') { this.needsRead = true; }
		this.visible = visible;
		this.layout();
	}

	accept(requestId: string, result: { type?: string; status?: string }): void {
		if (!this.matches() || !result || !requestId) { return; }
		if (result.type === 'git-result' && requestId === this.actionRequest) {
			this.actionRequest = undefined;
		} else if (requestId === this.readRequest && (result.type === 'error' ||
			result.type === (this.mode === 'turn' ? 'bot-git-review-result' : 'bot-git-workspace-result'))) {
			this.readRequest = undefined;
		} else { return; }
		if (!this.reviewing) { this.needsRead = true; return; }
		void this.view.postMessage({ ...result, requestId });
	}

	private layout(): void {
		const visible = this.visible && this.matches();
		const managing = visible && (this.mode === 'scm' || this.mode === 'graph');
		this.root.hidden = !visible;
		this.scm.hidden = !managing;
		this.notice.hidden = !visible || managing || this.ready;
		this.modes.update(this.mode);
		const reviewing = visible && !managing && this.ready;
		if (reviewing !== this.reviewing) {
			this.reviewing = reviewing;
			this.review.hidden = !reviewing;
			this.visibility.fire(reviewing);
		}
		if (reviewing && this.needsRead) {
			this.needsRead = false;
			this.readRequest = this.actionRequest = undefined;
			const turn = this.mode === 'turn' ? this.turn : undefined;
			void this.view.postMessage({ type: 'git-display', messageId: turn?.messageId, index: turn?.index ?? 0 });
		}
		if (managing) {
			const folder = this.ctx.folderTarget('git')?.uri;
			if (this.folder !== folder?.toString()) {
				this.native.clear();
				this.folder = folder?.toString();
			}
			if (!this.native.value) {
				this.scm.replaceChildren();
				const draftFolders = this.ctx.gitDraftFolders?.();
				if ((folder || draftFolders?.length) && createStudioSourceControl) {
					this.native.value = createStudioSourceControl(this.scm, {
						t: this.ctx.t, folder, draftFolders, repository: this.repository, changed: () => this.refresh.schedule(),
					}, this.ctx.instantiation);
				} else {
					this.scm.append(element('p', 'lp-git-loading', this.ctx.t('Source Control needs a local repository for this conversation.', '当前对话需要本地仓库才能使用源代码管理。')));
				}
			}
		}
		this.native.value?.setVisible(managing, this.mode === 'graph' ? 'graph' : 'scm');
	}
}
