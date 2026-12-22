/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { OverlayLayoutElement } from '../../base/browser/overlayLayoutElement.js';
import { Orientation, Sash } from '../../base/browser/ui/sash/sash.js';
import { mainWindow } from '../../base/browser/window.js';
import { RunOnceScheduler } from '../../base/common/async.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import { Schemas } from '../../base/common/network.js';
import { URI } from '../../base/common/uri.js';
import { generateUuid } from '../../base/common/uuid.js';
import { BrowserViewUri } from '../../platform/browserView/common/browserViewUri.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import { editorGroupToColumn } from '../services/editor/common/editorGroupColumn.js';
import { IEditorGroupsService, IEmbeddedEditorPart } from '../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../services/editor/common/editorService.js';
import { element } from './studioLaunchpadPicker.js';

export type BotChatPreview = { kind: 'file'; uri: URI; view?: string; line?: number; column?: number; original?: URI }
	| { kind: 'browser'; url: string } | { kind: 'panel' };

/** A single, non-restoring Steam editor group owned by a live Bot copy. */
export class BotChatTools extends Disposable {
	private readonly anchor = element('div', 'lp-chat-tools');
	private readonly overlay = this._register(new OverlayLayoutElement());
	private readonly part: IEmbeddedEditorPart;
	private readonly sync = this._register(new RunOnceScheduler(() => this.layout(), 0));
	private visible = true;

	constructor(parent: HTMLElement, label: string, id: string, private readonly groups: IEditorGroupsService) {
		super();
		this.anchor.hidden = true;
		parent.append(this.anchor);
		// Keep native controls outside the launchpad's button, font and box-sizing rules.
		const host = this.overlay.content;
		host.className = 'part editor lp-chat-editors';
		host.setAttribute('aria-label', label);
		host.hidden = true;
		parent.closest('.monaco-workbench')!.append(this.overlay.root);
		this.overlay.setAnchorElement(this.anchor);
		const part = this.part = this._register(groups.createEmbeddedEditorPart(host, `workbench.parts.botChat.${id}`, label, { persist: false }));
		this._register(part.enforceSingleGroup(part.activeGroup));
		this._register(part.enforcePartOptions({ showTabs: 'multiple', editorActionsLocation: 'default', enablePreview: true }));
		this._register(part.activeGroup.onDidActiveEditorChange(() => this.sync.schedule()));
		this._register(part.activeGroup.onDidCloseEditor(() => this.sync.schedule()));
		const sash = this._register(new Sash(this.anchor, { getVerticalSashLeft: () => -3 }, { orientation: Orientation.VERTICAL, size: 6 }));
		let width = 0;
		this._register(sash.onDidStart(() => width = this.anchor.clientWidth));
		this._register(sash.onDidChange(({ startX, currentX }) => this.anchor.style.setProperty('--preview-width', `${width + startX - currentX}px`)));
		this._register(sash.onDidReset(() => this.anchor.style.removeProperty('--preview-width')));
		sash.layout();
		const observer = new mainWindow.ResizeObserver(() => this.resize());
		observer.observe(this.anchor);
		this._register(toDisposable(() => { observer.disconnect(); this.anchor.remove(); }));
	}

	get dirty(): boolean { return this.part.activeGroup.editors.some(editor => editor.isDirty()); }

	setVisible(visible: boolean): void {
		this.visible = visible;
		this.layout();
	}

	private layout(): void {
		const hidden = !this.visible || this.part.activeGroup.isEmpty;
		if (this.anchor.hidden !== hidden) {
			this.anchor.hidden = this.overlay.content.hidden = hidden;
			if (!hidden) { this.overlay.setAnchorElement(this.anchor); this.resize(); }
			this.part.setVisible(!hidden);
		} else if (hidden && !this.part.activeGroup.isEmpty) {
			// An editor may finish resolving after the Bot was parked.
			this.part.setVisible(false);
		}
	}

	private resize(): void {
		const { clientWidth, clientHeight } = this.anchor;
		if (clientWidth && clientHeight) { this.part.layout(clientWidth, clientHeight, 0, 0); }
	}

	async open(accessor: ServicesAccessor, target: BotChatPreview): Promise<number | undefined> {
		const editors = accessor.get(IEditorService);
		const commands = accessor.get(ICommandService);
		await this.part.whenReady;
		if (!this.visible || this._store.isDisposed) { return undefined; }
		const group = this.part.activeGroup;
		if (target.kind === 'file') {
			const { uri, line, column, view } = target;
			if (!URI.isUri(uri) || (uri.scheme !== Schemas.file && uri.scheme !== Schemas.vscodeRemote)) { return undefined; }
			const selection = line ? { startLineNumber: line, startColumn: column ?? 1 } : undefined;
			if (target.original) {
				if (!await editors.openEditor({ original: { resource: target.original }, modified: { resource: uri }, options: { pinned: true } }, group)) { return undefined; }
			} else if (!await editors.openEditor({ resource: uri, options: { override: view, selection, pinned: true } }, group)) { return undefined; }
		} else if (target.kind === 'browser') {
			if (!/^https?:\/\//i.test(target.url)) { return undefined; }
			if (CommandsRegistry.getCommand('workbench.action.browser.open')) {
				const resource = BrowserViewUri.forId(generateUuid());
				if (!await editors.openEditor({ resource, options: { pinned: true, viewState: { url: target.url } } }, group)) { return undefined; }
			} else {
				await commands.executeCommand('simpleBrowser.show', target.url, { forceNew: true, viewColumn: editorGroupToColumn(this.groups, group) + 1 });
			}
		}
		if (this._store.isDisposed || !this.visible) { return undefined; }
		// Webview panels (including Simple Browser) take one-based VS Code columns.
		return editorGroupToColumn(this.groups, group) + 1;
	}
}
