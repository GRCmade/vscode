/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorun, observableFromEvent, observableValue } from '../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { StatusbarEntryItem } from '../../../browser/parts/statusbar/statusbarItem.js';
import { button, element, type StudioLabel } from '../../../browser/studioUiElements.js';
import { ISCMRepository, ISCMService, ISCMViewService } from '../common/scm.js';
import { getSCMStatusBarEntry } from './activity.js';
import { RepositoryPicker } from './scmViewService.js';
import { getSCMRepositoryIcon } from './util.js';

/** The native checkout/sync entries own their icons, tooltips, disabled states
 * and repository arguments. A launchpad can have several unrelated folders
 * open in the same window, so keep its provider selection local to this bar. */
export class StudioGitStatusBar extends Disposable {
	private readonly pinned = observableValue<ISCMRepository | undefined>(this, undefined);
	private readonly items: { container: HTMLElement; item: StatusbarEntryItem }[] = [];
	private readonly selector = button('', '', () => void this.choose(), 'studio-git-repository');
	private readonly glyph = element('span');
	private readonly name = element('span');
	private active?: { repository: ISCMRepository; pinned: boolean };
	private picking = false;

	constructor(
		host: HTMLElement,
		changed: Event<void>,
		private readonly repositories: () => readonly ISCMRepository[],
		private readonly t: StudioLabel,
		private readonly inWorkspace: boolean,
		@IInstantiationService private readonly services: IInstantiationService,
		@ISCMService scm: ISCMService,
		@ISCMViewService private readonly views: ISCMViewService,
	) {
		super();
		this.glyph.ariaHidden = 'true';
		this.selector.append(this.glyph, this.name);
		this.selector.setAttribute('aria-haspopup', 'listbox');
		this._register(toDisposable(() => {
			this.selector.remove();
			for (const { container, item } of this.items) { item.dispose(); container.remove(); }
		}));
		const candidates = observableFromEvent(this, Event.any(changed, scm.onDidAddRepository, scm.onDidRemoveRepository), repositories);
		this._register(autorun(reader => {
			const family = candidates.read(reader);
			const focused = this.views.activeRepository.read(reader);
			const pinned = this.inWorkspace ? (focused?.pinned ? focused.repository : undefined) : this.pinned.read(reader);
			const selected = pinned && family.includes(pinned) ? pinned : undefined;
			const automatic = this.views.automaticRepository?.read(reader) ?? focused?.repository;
			const repository = selected ?? family.find(repo => repo.id === automatic?.id) ?? family[0];
			this.active = repository ? { repository, pinned: !!selected } : undefined;
			if (repository && family.length > 1) {
				this.glyph.className = ThemeIcon.asClassName(getSCMRepositoryIcon(this.active, repository));
				this.name.textContent = repository.provider.name;
				this.selector.ariaLabel = this.selector.title = this.t('Select active repository', '选择活动存储库') + ' · ' + (repository.provider.rootUri?.fsPath ?? repository.provider.name);
				if (!this.selector.parentNode) { host.prepend(this.selector); }
			} else { this.selector.remove(); }

			const commands = repository?.provider.statusBarCommands.read(reader) ?? [];
			while (this.items.length > commands.length) {
				const { container, item } = this.items.pop()!;
				item.dispose(); container.remove();
			}
			if (!repository) { return; }
			const label = repository.provider.name + ' (' + repository.provider.label + ')';
			for (const [index, command] of commands.entries()) {
				const entry = getSCMStatusBarEntry(command, label);
				let slot = this.items[index];
				if (!slot) {
					const container = element('span', 'studio-git-command statusbar-item');
					const item = this.services.createInstance(StatusbarEntryItem, container, entry, getDefaultHoverDelegate('mouse'));
					slot = { container, item };
					this.items.push(slot);
					host.append(container);
				} else { slot.item.update(entry); }
				slot.item.labelContainer.tabIndex = entry.command ? 0 : -1;
			}
		}));
	}

	private async choose(): Promise<void> {
		if (this.picking || this._store.isDisposed || !this.active) { return; }
		const family = this.repositories();
		if (family.length < 2) { return; }
		this.picking = true;
		try {
			const picker = this.services.createInstance(RepositoryPicker,
				this.t('Select the active repository, type to filter all repositories', '选择活动存储库，键入以筛选所有存储库'),
				this.t('The active repository is updated based on active editor', '活动存储库基于活动编辑器进行更新'));
			const result = await picker.pickRepository(family, this.active);
			if (!result || this._store.isDisposed) { return; }
			const repo = result.repository;
			if (repo === 'auto' || this.repositories().includes(repo)) {
				const repository = repo === 'auto' ? undefined : repo;
				if (this.inWorkspace) { this.views.pinActiveRepository(repository); }
				else { this.pinned.set(repository, undefined); }
			}
		} finally { this.picking = false; }
	}
}
