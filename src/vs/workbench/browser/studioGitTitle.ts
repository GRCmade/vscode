/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioGitTitle.css';
import { Disposable, MutableDisposable } from '../../base/common/lifecycle.js';
import { hasKey } from '../../base/common/types.js';
import type { IInstantiationService } from '../../platform/instantiation/common/instantiation.js';
import { createStudioGitStatusBar, type FolderGitStatus, type StudioGitSource } from './studioSourceControl.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';

/** A single mount for the active folder. Keep the existing review action
 * independent of the provider's checkout and sync commands. */
export class StudioGitTitle extends Disposable {
	readonly element = element('div', 'studio-git-title');
	private readonly native = element('span', 'studio-git-native');
	private readonly binding = this._register(new MutableDisposable());
	private key?: StudioGitSource | string;
	private readonly preview: HTMLButtonElement;
	private readonly branch = element('span', 'lp-git-branch');
	private readonly changes = element('span', 'lp-git-count');
	private readonly sync = element('span', 'lp-git-sync');
	private readonly syncIcon = icon('sync');
	private readonly diffIcon = icon('diff');

	constructor(private readonly services: IInstantiationService, private readonly t: StudioLabel, open: () => void) {
		super();
		this.element.setAttribute('role', 'group');
		this.preview = button('', 'git-branch', open, 'studio-git-preview');
		this.preview.append(this.branch, this.diffIcon, this.changes, this.syncIcon, this.sync);
		this.element.append(this.native, this.preview);
		this.element.hidden = true;
	}

	update(status?: FolderGitStatus, source?: StudioGitSource, review = false): void {
		const isFolder = source && hasKey(source, { createPane: true });
		const key = source && !isFolder ? JSON.stringify([
			source.repository, source.folder?.toString(), source.draftFolders?.map(folder => folder.toString()),
		]) : source;
		if (key !== this.key) {
			this.binding.clear();
			this.key = key;
			if (source && createStudioGitStatusBar) {
				this.binding.value = isFolder ? source.mountStatusBar(this.native, this.t)
					: createStudioGitStatusBar(this.native, source, this.services, this.t);
			}
		}
		this.element.hidden = !status;
		if (!status) { return; }
		const { branch, changed, behind, ahead } = status;
		this.branch.textContent = branch;
		this.changes.textContent = String(changed);
		this.changes.hidden = this.diffIcon.hidden = changed === 0;
		this.preview.classList.toggle('clean', changed === 0);
		this.sync.hidden = this.syncIcon.hidden = !behind && !ahead;
		this.sync.textContent = this.sync.hidden ? '' : `${behind ?? 0}↓ ${ahead ?? 0}↑`;
		const label = review ? this.t('Preview Git changes', '预览 Git 变更') : this.t('Open Source Control', '打开源代码管理');
		const files = this.t(`${changed} changed files`, `${changed} 个文件变更`);
		this.element.ariaLabel = [label, files].join(' · ');
		this.preview.ariaLabel = this.preview.title = source ? this.element.ariaLabel :
			[label, files, branch, this.sync.textContent].filter(Boolean).join(' · ');
		if (review && !source) { this.preview.setAttribute('aria-haspopup', 'dialog'); }
		else { this.preview.removeAttribute('aria-haspopup'); }
	}
}
