/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { extname } from '../../../../../base/common/resources.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { BaseBinaryResourceEditor } from '../../../../browser/parts/editor/binaryEditor.js';
import { IEditorPlaceholderContents } from '../../../../browser/parts/editor/editorPlaceholder.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { FileEditorInput } from './fileEditorInput.js';
import { BINARY_FILE_EDITOR_ID, BINARY_TEXT_FILE_MODE } from '../../common/files.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { IEditorOptions } from '../../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IEditorResolverService, ResolvedStatus, ResolvedEditor } from '../../../../services/editor/common/editorResolverService.js';
import { OpenWithEditorPicker } from '../../../../services/editor/browser/openWithEditorPicker.js';
import { isEditorInputWithOptions } from '../../../../common/editor.js';
import { DiffEditorInput } from '../../../../common/editor/diffEditorInput.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';

interface IPreviewOffer {
	message: string;
	label: string;
	openLabel: string;
	runningLabel: string;
	format: string;
	extensionId: string;
	releaseId: string;
}

/**
 * An implementation of editor for binary files that cannot be displayed.
 */
export class BinaryFileEditor extends BaseBinaryResourceEditor {

	static readonly ID = BINARY_FILE_EDITOR_ID;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@ICommandService private readonly commandService: ICommandService,
		@IEditorService private readonly editorService: IEditorService,
		@IEditorResolverService private readonly editorResolverService: IEditorResolverService,
		@IStorageService storageService: IStorageService,
		@IInstantiationService private readonly instantiationService: IInstantiationService
	) {
		super(
			BinaryFileEditor.ID,
			group,
			{
				openInternal: (input, options) => this.openInternal(input, options)
			},
			telemetryService,
			themeService,
			storageService
		);
	}

	protected override async getContents(input: EditorInput, options: IEditorOptions): Promise<IEditorPlaceholderContents> {
		const contents = await super.getContents(input, options);
		if (input instanceof FileEditorInput && !(this.group.activeEditor instanceof DiffEditorInput)) {
			const format = extname(input.resource).toLowerCase();
			if (format) {
				contents.resolved = this.previewOffer(input, format, contents.actions).catch(() => undefined);
			}
		}
		return contents;
	}

	private async previewOffer(input: FileEditorInput, format: string, actions: IEditorPlaceholderContents['actions']): Promise<IEditorPlaceholderContents | undefined> {
		const offer = await this.commandService.executeCommand<IPreviewOffer | undefined>('studio.internalPreviewForFile', format);
		if (!offer || offer.format !== format) {
			return undefined;
		}

		return {
			icon: '$(extensions)', label: offer.message,
			actions: [{
				label: offer.label, runningLabel: offer.runningLabel,
				run: async report => {
					const progress = this.commandService.onDidExecuteCommand(({ commandId, args }) => {
						if (commandId !== 'studio.internalProjectTransfer') { return; }
						const update = args[0] as { source?: string; releaseId?: string; message?: string } | undefined;
						if (update?.source === 'preview' && update.releaseId === offer.releaseId && typeof update.message === 'string' && this.input === input) {
							report?.(update.message);
						}
					});
					let view: string | undefined;
					try {
						view = await this.commandService.executeCommand<string | undefined>('studio.internalInstallFilePreview', offer);
					} finally {
						progress.dispose();
					}
					if (!view || this.input !== input || this.group.activeEditor !== input || this.editorService.activeEditor !== input) {
						return;
					}
					await this.editorService.replaceEditors([{
						editor: input, replacement: { resource: input.resource, options: { override: view, pinned: this.group.isPinned(input) } }
					}], this.group);
				}
			}, { ...actions[0], label: offer.openLabel }]
		};
	}

	private async openInternal(input: EditorInput, options: IEditorOptions | undefined): Promise<void> {
		if (input instanceof FileEditorInput && this.group.activeEditor) {

			// We operate on the active editor here to support re-opening
			// diff editors where `input` may just be one side of the
			// diff editor.
			// Since `openInternal` can only ever be selected from the
			// active editor of the group, this is a safe assumption.
			// (https://github.com/microsoft/vscode/issues/124222)
			const activeEditor = this.group.activeEditor;
			const untypedActiveEditor = activeEditor?.toUntyped();
			if (!untypedActiveEditor) {
				return; // we need untyped editor support
			}

			// Try to let the user pick an editor
			const pickedOptions = await this.instantiationService.createInstance(OpenWithEditorPicker).pick({
				...untypedActiveEditor,
				options: { ...options }
			});
			if (!pickedOptions) {
				return;
			}

			let resolvedEditor: ResolvedEditor | undefined = await this.editorResolverService.resolveEditor({
				...untypedActiveEditor,
				options: pickedOptions
			}, this.group);

			if (resolvedEditor === ResolvedStatus.NONE) {
				resolvedEditor = undefined;
			} else if (resolvedEditor === ResolvedStatus.ABORT) {
				return;
			}

			// If the result if a file editor, the user indicated to open
			// the binary file as text. As such we adjust the input for that.
			if (isEditorInputWithOptions(resolvedEditor)) {
				for (const editor of resolvedEditor.editor instanceof DiffEditorInput ? [resolvedEditor.editor.original, resolvedEditor.editor.modified] : [resolvedEditor.editor]) {
					if (editor instanceof FileEditorInput) {
						editor.setForceOpenAsText();
						editor.setPreferredLanguageId(BINARY_TEXT_FILE_MODE); // https://github.com/microsoft/vscode/issues/131076
					}
				}
			}

			// Replace the active editor with the picked one
			await this.group.replaceEditors([{
				editor: activeEditor,
				replacement: resolvedEditor?.editor ?? input,
				options: {
					...resolvedEditor?.options ?? options
				}
			}]);
		}
	}

	override getTitle(): string {
		return this.input ? this.input.getName() : localize('binaryFileEditor', "Binary File Viewer");
	}
}
