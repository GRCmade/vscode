/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Dimension } from '../../../../base/browser/dom.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { StudioStartView } from '../../../browser/parts/editor/studioStart.js';
import { IStudioLaunchpadWebviews } from '../../../browser/studioLaunchpadView.js';
import { StudioStartInput } from '../../../browser/parts/editor/studioStartInput.js';
import { EditorExtensions, IEditorFactoryRegistry } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWebviewService } from '../../webview/browser/webview.js';
import { IWebviewViewService } from '../../webviewView/browser/webviewViewService.js';
import { ProjectCreationDialogRequest, StudioProjectCreateDialog } from './studioProjectCreateDialog.js';
import { ProjectUploadDialogRequest, StudioProjectUploadDialog } from './studioProjectUploadDialog.js';

class StudioLaunchpadWebviews implements IStudioLaunchpadWebviews {
	declare readonly _serviceBrand: undefined;
	constructor(
		@IWebviewService public readonly webviews: IWebviewService,
		@IWebviewViewService public readonly views: IWebviewViewService
	) { }
}
registerSingleton(IStudioLaunchpadWebviews, StudioLaunchpadWebviews, InstantiationType.Delayed);

class StudioStartEditor extends EditorPane {
	static readonly ID = 'studio.startEditor';
	private view: StudioStartView | undefined;
	constructor(group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IInstantiationService private readonly instantiation: IInstantiationService) {
		super(StudioStartEditor.ID, group, telemetry, theme, storage);
	}
	protected createEditor(parent: HTMLElement): void { this.view = this._register(this.instantiation.createInstance(StudioStartView, parent)); }
	layout(size: Dimension): void {
		if (this.view) { this.view.element.style.width = `${size.width}px`; this.view.element.style.height = `${size.height}px`; }
	}
	override setVisible(visible: boolean): void { super.setVisible(visible); this.view?.setVisible(visible); }
	override focus(): void { this.view?.focus(); }
}

Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(StudioStartInput.ID, class {
	canSerialize(): boolean { return true; }
	serialize(): string { return '{}'; }
	deserialize(instantiation: IInstantiationService): EditorInput { return instantiation.createInstance(StudioStartInput); }
});
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(StudioStartEditor, StudioStartEditor.ID, 'Studio'), [new SyncDescriptor(StudioStartInput)]);
CommandsRegistry.registerCommand('studio.openStart', accessor => accessor.get(IEditorService).openEditor(
	accessor.get(IInstantiationService).createInstance(StudioStartInput), { pinned: true, revealIfOpened: true }));
CommandsRegistry.registerCommand('studio.internalShowCreateProject', async (accessor, request: ProjectCreationDialogRequest) => {
	const dialog = accessor.get(IInstantiationService).createInstance(StudioProjectCreateDialog, request);
	try { return await dialog.show(); }
	finally { dialog.dispose(); }
});

let projectUploadDialog: StudioProjectUploadDialog | undefined;
CommandsRegistry.registerCommand('studio.internalShowProjectUpload', async (accessor, request: ProjectUploadDialogRequest) => {
	if (projectUploadDialog) { return; }
	const dialog = projectUploadDialog = accessor.get(IInstantiationService).createInstance(StudioProjectUploadDialog, request);
	try { await dialog.show(); }
	finally { dialog.dispose(); projectUploadDialog = undefined; }
});
CommandsRegistry.registerCommand('studio.internalUpdateProjectUpload', (_accessor, progress: { id: string; message: string }) => {
	projectUploadDialog?.update(progress);
});
