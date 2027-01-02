/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Dimension } from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Event } from '../../../../base/common/event.js';
import { getNLSLanguage } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { WorkspaceFolderCountContext } from '../../../common/contextkeys.js';
import { EditorExtensions, EditorInputCapabilities, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { WorkspaceTrustContext } from '../../workspace/common/workspace.js';
import { ISCMService, ISCMViewService, VIEW_PANE_ID } from '../common/scm.js';
import { StudioGitGraph } from './studioGitGraph.js';

const t = (english: string, chinese: string) => getNLSLanguage()?.startsWith('zh') ? chinese : english;

class GitGraphInput extends EditorInput {
	override get typeId(): string { return 'studio.gitGraphInput'; }
	readonly resource = undefined;
	override get capabilities(): EditorInputCapabilities { return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton; }
	override getName(): string { return t('Git Graph', 'Git 提交图'); }
	override getIcon() { return Codicon.gitMerge; }
	override matches(other: EditorInput | IUntypedEditorInput): boolean { return other instanceof GitGraphInput; }
}

/** The full-width editor follows workspace membership, never other launchpad sessions. */
class GitGraphEditor extends EditorPane {
	static readonly ID = 'studio.gitGraphEditor';
	private graph?: StudioGitGraph;
	private host?: HTMLElement;

	constructor(group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IInstantiationService private readonly services: IInstantiationService,
		@ISCMService private readonly scm: ISCMService,
		@ISCMViewService private readonly views: ISCMViewService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) {
		super(GitGraphEditor.ID, group, telemetry, theme, storage);
	}

	protected createEditor(parent: HTMLElement): void {
		this.host = parent;
		this.graph = this._register(this.services.createInstance(StudioGitGraph, parent, {
			repositories: () => {
				const folders = this.workspace.getWorkspace().folders;
				const repos = Array.from(this.scm.repositories).filter(({ provider }) =>
					provider.providerId === 'git' && provider.rootUri && (this.workspace.getWorkspaceFolder(provider.rootUri)
						|| folders.some(folder => this.scm.getRepository(folder.uri)?.provider === provider)));
				const active = this.views.activeRepository.get()?.repository;
				return active && repos.includes(active) ? [active, ...repos.filter(repo => repo !== active)] : repos;
			},
			onDidChange: Event.any(Event.signal(this.scm.onDidAddRepository), Event.signal(this.scm.onDidRemoveRepository),
				Event.signal(this.workspace.onDidChangeWorkspaceFolders)),
		}, t));
	}

	override setVisible(visible: boolean): void {
		super.setVisible(visible);
		this.graph?.setVisible(visible);
	}

	layout(size: Dimension): void {
		if (this.host) { this.host.style.height = size.height + 'px'; }
	}

	override focus(): void { this.graph?.focus(); }
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(GitGraphEditor, GitGraphEditor.ID, 'Git Graph'), [new SyncDescriptor(GitGraphInput)]);

registerAction2(class extends Action2 {
	constructor() {
		const available = ContextKeyExpr.and(WorkspaceFolderCountContext.greater(0), WorkspaceTrustContext.IsTrusted, ContextKeyExpr.greater('scm.historyProviderCount', 0));
		super({
			id: 'studio.openGitGraph',
			title: { value: t('Open Git Graph', '打开 Git 提交图'), original: 'Open Git Graph' },
			icon: Codicon.gitMerge,
			f1: true,
			precondition: available,
			menu: { id: MenuId.SCMTitle, when: ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_PANE_ID), available), group: 'navigation', order: 5 },
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IEditorService).openEditor(new GitGraphInput(), { pinned: true });
	}
});
