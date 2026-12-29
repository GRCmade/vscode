/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isValidBasename } from '../../base/common/extpath.js';
import { basename, dirname, extname, joinPath } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { IBulkEditService, ResourceFileEdit } from '../../editor/browser/services/bulkEditService.js';
import { IClipboardService } from '../../platform/clipboard/common/clipboardService.js';
import { IConfigurationService } from '../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../platform/dialogs/common/dialogs.js';
import { FileSystemProviderCapabilities, IFileService } from '../../platform/files/common/files.js';
import { createDecorator } from '../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../platform/quickinput/common/quickInput.js';
import { IUndoRedoService, UndoRedoSource } from '../../platform/undoRedo/common/undoRedo.js';
import { IUriIdentityService } from '../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkingCopyFileService } from '../services/workingCopy/common/workingCopyFileService.js';
import { FolderItem, insideFolder } from './studioFolderModel.js';
import type { StudioLabel } from './studioUiElements.js';

export const IStudioFolderTransfer = createDecorator<IStudioFolderTransfer>('studioFolderTransfer');
export interface IStudioFolderTransfer {
	readonly _serviceBrand: undefined;
	upload(target: URI, files?: FileList): Promise<void>;
	download(resources: readonly URI[]): Promise<void>;
}

export function folderActionLabels(t: StudioLabel) {
	return {
		openToSide: t('Open to the Side', '在侧边打开'), openWith: t('Open With…', '打开方式…'),
		'explorer.download': t('Download…', '下载…'), 'explorer.upload': t('Upload…', '上传…'),
		'filesExplorer.findInFolder': t('Find in Folder…', '在文件夹中查找…'),
		'workbench.action.openImagesInCarousel': t('Open in Images Preview', '在图片预览中打开'),
		'files.openTimeline': t('Open Timeline', '打开时间线'),
		openInIntegratedTerminal: t('Open in Integrated Terminal', '在集成终端中打开'),
		openInTerminal: t('Open in External Terminal', '在外部终端中打开'),
		move: t('Move', '移动'), confirmMove: t('Move {0} items to “{1}”?', '将 {0} 项移动到“{1}”？'),
		selectForCompare: t('Select for Compare', '选择以进行比较'), compare: t('Compare with Selected', '与已选项目进行比较'),
		compareSelected: t('Compare Selected', '比较选中的项目'),
		openGit: t('Open Source Control', '打开源代码管理'), openGitChanges: t('Open Changes', '查看更改'),
		gitCount: t('{0} changed files', '{0} 个文件变更'),
		newFile: t('New File', '新建文件'), newFolder: t('New Folder', '新建文件夹'), rename: t('Rename', '重命名'),
		copy: t('Copy', '复制'), cut: t('Cut', '剪切'), paste: t('Paste', '粘贴'), duplicate: t('Duplicate', '制作副本'),
		delete: t('Delete', '删除'), selectAll: t('Select All', '全选'), undo: t('Undo', '撤销'), redo: t('Redo', '重做'),
		copyRelativePath: t('Copy Relative Path', '复制相对路径'), selectedCount: t('{0} selected', '已选择 {0} 项'),
		moveToTrash: t('Move to Trash', '移到回收站'), deletePermanently: t('Delete Permanently', '永久删除'),
		confirmTrash: t('Move {0} selected items to the trash?', '将选中的 {0} 项移到回收站？'),
		confirmDelete: t('Permanently delete {0} selected items? The trash is unavailable or disabled.', '回收站不可用或已关闭，确定永久删除选中的 {0} 项？'),
		invalidName: t('Enter a valid file or folder name.', '请输入有效的文件或文件夹名称。'),
		nameTaken: t('An item with this name already exists.', '同名文件或文件夹已存在。'),
		recursivePaste: t('A folder cannot be pasted into itself or a subfolder.', '不能将文件夹粘贴到自身或其子目录中。'),
		emptyClipboard: t('There are no files to paste.', '剪贴板中没有可粘贴的文件。'),
		unsupportedPaste: t('These files cannot be pasted into this folder.', '这些文件无法粘贴到当前文件夹。'),
		unsaved: t('Save your changes before deleting these items.', '请先保存未保存的更改，再删除所选项目。'),
		readOnly: t('This folder is read-only.', '此文件夹为只读。'),
	};
}

export type FolderEdit = 'newFile' | 'newFolder' | 'rename' | 'duplicate' | 'copy' | 'cut' | 'paste' | 'delete' | 'undo' | 'redo' | 'move';

interface CutSelection { root: URI; resources: URI[] }

// A resource list supplied by another app must never imply permission to move its originals.
const cuts = new WeakMap<IClipboardService, CutSelection>();

export class FolderOperations {
	private readonly source = new UndoRedoSource();

	constructor(
		private readonly root: URI,
		private readonly labels: Record<string, string>,
		@IFileService private readonly files: IFileService,
		@IClipboardService private readonly clipboard: IClipboardService,
		@IBulkEditService private readonly bulk: IBulkEditService,
		@IQuickInputService private readonly input: IQuickInputService,
		@IDialogService private readonly dialogs: IDialogService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IWorkingCopyFileService private readonly workingCopies: IWorkingCopyFileService,
		@IUndoRedoService private readonly undoRedo: IUndoRedoService,
		@IUriIdentityService private readonly identity: IUriIdentityService,
	) { }

	get canUndo(): boolean { return this.undoRedo.canUndo(this.source); }
	get canRedo(): boolean { return this.undoRedo.canRedo(this.source); }

	isCut(resource: URI): boolean {
		return cuts.get(this.clipboard)?.resources.some(uri => this.identity.extUri.isEqual(uri, resource)) ?? false;
	}

	cancelCut(): void { cuts.delete(this.clipboard); }

	private async check(root: URI, uri: URI): Promise<void> {
		if (!await insideFolder(this.files, root, uri)) { throw new Error(this.labels.outsideFolder); }
	}

	private async checkWritable(directory: URI): Promise<void> {
		await this.check(this.root, directory);
		if (this.files.hasCapability(directory, FileSystemProviderCapabilities.Readonly) || (await this.files.stat(directory)).readonly) {
			throw new Error(this.labels.readOnly);
		}
	}

	private async target(directory: URI, item?: FolderItem, folder = false): Promise<URI | undefined> {
		const original = item?.name ?? '';
		const end = item && !item.directory ? original.length - extname(item.resource).length : original.length;
		const validateInput = async (value: string) => {
			if (!isValidBasename(value) || /[\\/\0]/.test(value)) { return this.labels.invalidName; }
			const target = joinPath(directory, value);
			if (item && this.identity.extUri.isEqual(target, item.resource)) { return undefined; }
			return await this.files.exists(target) ? this.labels.nameTaken : undefined;
		};
		const name = await this.input.input({
			title: item ? this.labels.rename : folder ? this.labels.newFolder : this.labels.newFile,
			prompt: this.labels.name, value: original, valueSelection: [0, end], validateInput,
		});
		if (name === undefined || name === original) { return undefined; }
		const error = await validateInput(name);
		if (error) { throw new Error(error); }
		return joinPath(directory, name);
	}

	private async transfers(resources: URI[], directory: URI, cut?: CutSelection): Promise<ResourceFileEdit[]> {
		const edits: ResourceFileEdit[] = [];
		const uris = this.identity.extUri;
		const reserved = new Set<string>();
		const realDirectory = await this.files.realpath(directory) ?? directory;
		for (const resource of resources) {
			if (resource.scheme !== directory.scheme || resource.authority !== directory.authority || resource.query || resource.fragment) {
				throw new Error(this.labels.unsupportedPaste);
			}
			if (cut) { await this.check(cut.root, resource); }
			else if (uris.isEqualOrParent(resource, this.root)) { await this.check(this.root, resource); }
			const stat = await this.files.stat(resource);
			if (stat.isDirectory && (uris.isEqualOrParent(directory, resource) || uris.isEqualOrParent(realDirectory, await this.files.realpath(resource) ?? resource))) {
				throw new Error(this.labels.recursivePaste);
			}
			const name = basename(resource);
			if (!isValidBasename(name) || /[\\/\0]/.test(name)) { throw new Error(this.labels.invalidName); }
			const extension = stat.isDirectory ? '' : extname(resource);
			const stem = name.slice(0, name.length - extension.length);
			let target = joinPath(directory, name);
			if (cut && uris.isEqual(target, resource)) { continue; }
			for (let n = 1; reserved.has(uris.getComparisonKey(target)) || await this.files.exists(target); n++) {
				target = joinPath(directory, `${stem} copy${n === 1 ? '' : ' ' + n}${extension}`);
			}
			reserved.add(uris.getComparisonKey(target));
			edits.push(new ResourceFileEdit(resource, target, { copy: !cut, overwrite: false }));
		}
		return edits;
	}

	async run(action: FolderEdit, directory: URI, items: FolderItem[], current: () => boolean, external?: URI[]): Promise<URI[] | undefined> {
		if (action === 'undo' || action === 'redo') {
			if (action === 'undo' ? !this.canUndo : !this.canRedo) { return; }
			await this.undoRedo[action](this.source);
			return [];
		}
		const resources = items.map(item => item.resource);
		if (action !== 'newFile' && action !== 'newFolder' && action !== 'paste' && !resources.length) { return; }
		for (const resource of resources) { await this.check(this.root, resource); }
		if (!current()) { return; }
		if (action === 'copy' || action === 'cut') {
			await this.clipboard.writeResources(resources);
			this.cancelCut();
			if (action === 'cut') { cuts.set(this.clipboard, { root: this.root, resources }); }
			return;
		}
		await this.checkWritable(directory);
		if (!current()) { return; }
		let edits: ResourceFileEdit[];
		let cut: CutSelection | undefined;
		switch (action) {
			case 'newFile':
			case 'newFolder':
			case 'rename': {
				const item = action === 'rename' ? items[0] : undefined;
				const target = await this.target(directory, item, action === 'newFolder');
				if (!target) { return; }
				edits = [new ResourceFileEdit(item?.resource, target, { folder: item?.directory ?? action === 'newFolder', overwrite: false })];
				break;
			}
			case 'delete': {
				const trash = this.files.hasCapability(directory, FileSystemProviderCapabilities.Trash) && this.configuration.getValue<boolean>('files.enableTrash');
				const result = await this.dialogs.confirm({
					type: 'warning', message: (trash ? this.labels.confirmTrash : this.labels.confirmDelete).replace('{0}', String(items.length)),
					detail: items.slice(0, 10).map(item => item.name).join('\n') + (items.length > 10 ? '\n…' : ''),
					primaryButton: trash ? this.labels.moveToTrash : this.labels.deletePermanently,
				});
				if (!result.confirmed) { return; }
				for (const resource of resources) {
					if (this.workingCopies.getDirty(resource).length) { throw new Error(this.labels.unsaved); }
				}
				edits = items.map(item => new ResourceFileEdit(item.resource, undefined, { recursive: item.directory, folder: item.directory, skipTrashBin: !trash }));
				break;
			}
			case 'move': {
				if (this.configuration.getValue<boolean>('explorer.confirmDragAndDrop') && !(await this.dialogs.confirm({
					message: this.labels.confirmMove.replace('{0}', String(resources.length)).replace('{1}', basename(directory)),
					primaryButton: this.labels.move,
				})).confirmed) { return; }
				edits = await this.transfers(resources, directory, { root: this.root, resources });
				break;
			}
			case 'duplicate':
			case 'paste': {
				const incoming = external ?? (action === 'paste' ? await this.clipboard.readResources() : resources);
				if (!incoming.length) { throw new Error(this.labels.emptyClipboard); }
				if (incoming.length === 1 && !this.identity.extUri.isEqual(directory, this.root) && this.identity.extUri.isEqual(directory, incoming[0])) {
					directory = dirname(directory);
				}
				const pending = cuts.get(this.clipboard);
				if (action === 'paste' && !external && pending) {
					if (pending.resources.length === incoming.length && pending.resources.every((uri, i) => this.identity.extUri.isEqual(uri, incoming[i]))) { cut = pending; }
					else { this.cancelCut(); }
				}
				edits = await this.transfers(incoming, directory, cut);
				break;
			}
		}
		if (!current()) { return; }
		await this.checkWritable(directory);
		if (!current() || cut && cuts.get(this.clipboard) !== cut) { return; }
		if (edits.length) {
			const result = await this.bulk.apply(edits, { label: this.labels[action], undoRedoSource: this.source, confirmBeforeUndo: true });
			if (!result.isApplied) { return; }
		}
		if (cut && cuts.get(this.clipboard) === cut) { this.cancelCut(); }
		return edits.flatMap(edit => edit.newResource ? [edit.newResource] : []);
	}
}
