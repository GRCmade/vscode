/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Dimension, triggerUpload } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { FolderBrowser } from '../../../browser/studioFolderBrowser.js';
import { IStudioFolderTransfer } from '../../../browser/studioFolderOperations.js';
import { studioModeState } from '../../../browser/parts/studioMode.js';
import { EditorExtensions, EditorInputCapabilities, IEditorOpenContext, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { BrowserFileUpload, FileDownload } from '../../files/browser/fileImportExport.js';
import { ExplorerItem } from '../../files/common/explorerModel.js';

// The launchpad has no Explorer tree selection. Resolve the browser's explicit targets instead.
class StudioFolderTransfer implements IStudioFolderTransfer {
	declare readonly _serviceBrand: undefined;
	constructor(
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IFileService private readonly files: IFileService,
		@IConfigurationService private readonly config: IConfigurationService,
		@IFilesConfigurationService private readonly fileConfig: IFilesConfigurationService,
	) { }

	private async resolve(resource: URI): Promise<ExplorerItem> {
		return ExplorerItem.create(this.files, this.config, this.fileConfig, await this.files.resolve(resource), undefined);
	}

	async upload(target: URI, files?: FileList): Promise<void> {
		const input = files ?? await triggerUpload();
		if (input?.length) {
			await this.instantiation.createInstance(BrowserFileUpload).upload(await this.resolve(target), input);
		}
	}

	async download(resources: readonly URI[]): Promise<void> {
		await this.instantiation.createInstance(FileDownload).download(await Promise.all(resources.map(resource => this.resolve(resource))));
	}
}
registerSingleton(IStudioFolderTransfer, StudioFolderTransfer, InstantiationType.Delayed);

// Recreated only after inspection. Never serialize a folder browser as an IDE tab.
export class StudioFolderInput extends EditorInput {
	override get typeId(): string { return 'studio.folder'; }
	readonly resource = undefined;
	override get capabilities(): EditorInputCapabilities { return EditorInputCapabilities.Singleton | EditorInputCapabilities.Readonly; }
	override getName(): string { return studioModeState.state.labels.folder; }
	override matches(other: EditorInput | IUntypedEditorInput): boolean { return other instanceof StudioFolderInput; }
}

class StudioFolderEditor extends EditorPane {
	static readonly ID = 'studio.folderEditor';
	private readonly browser = this._register(new MutableDisposable<FolderBrowser>());
	private readonly git = this._register(new DisposableStore());
	private host!: HTMLElement;

	constructor(group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) { super(StudioFolderEditor.ID, group, telemetry, theme, storage); }

	protected createEditor(parent: HTMLElement): void { this.host = parent; }
	override async setInput(input: StudioFolderInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		const folders = this.workspace.getWorkspace().folders;
		if (!token.isCancellationRequested && this.input === input && folders.length === 1 && !this.browser.value) {
			this.browser.value = this.instantiation.createInstance(FolderBrowser, this.host, folders[0], { labels: studioModeState.state.labels });
			const git = this.browser.value.git;
			if (git) {
				const update = () => studioModeState.setFolderGit(!!git.status);
				this.git.add(git.onDidChange(update));
				this.git.add(toDisposable(() => studioModeState.setFolderGit(false)));
				update();
			}
		}
	}
	layout(size: Dimension): void { this.host.style.height = `${size.height}px`; this.browser.value?.layout(); }
	override clearInput(): void { this.git.clear(); this.browser.clear(); super.clearInput(); }
	override focus(): void { this.browser.value?.focus(); }
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(StudioFolderEditor, StudioFolderEditor.ID, 'Studio'), [new SyncDescriptor(StudioFolderInput)]);
