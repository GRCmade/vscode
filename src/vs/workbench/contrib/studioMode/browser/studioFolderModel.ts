/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { compareFileNames } from '../../../../base/common/comparers.js';
import { extUri, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { FileType, IFileService } from '../../../../platform/files/common/files.js';

export const columns = ['name', 'modified', 'type', 'size'] as const;
export type SortColumn = typeof columns[number];
export interface FolderItem {
	readonly name: string;
	readonly resource: URI;
	readonly directory: boolean;
	readonly link: boolean;
	readonly type: string;
	modified?: number;
	size?: number;
}

export interface FolderPosition {
	path: string;
	selected?: string;
	scroll: number;
	filter: string;
}

export interface FolderPreferences {
	grid: boolean;
	showDotFiles: boolean;
	sort: SortColumn;
	descending: boolean;
}

export function visibleItems(items: readonly FolderItem[], filter: string, preferences: FolderPreferences): FolderItem[] {
	const query = filter.toLowerCase();
	const { sort, descending, showDotFiles } = preferences;
	return items.filter(item => (showDotFiles || !item.name.startsWith('.')) && item.name.toLowerCase().includes(query)).sort((a, b) => {
		if (a.directory !== b.directory) { return a.directory ? -1 : 1; }
		const delta = sort === 'type' ? compareFileNames(a.type, b.type) : sort === 'name' ? compareFileNames(a.name, b.name) : (a[sort] ?? -1) - (b[sort] ?? -1);
		return (descending ? -delta : delta) || compareFileNames(a.name, b.name);
	});
}

/** Resolve saved positions and links against the actual workspace, never a supplied root. */
export async function insideFolder(files: IFileService, root: URI, resource: URI): Promise<boolean> {
	if (extUri.isEqual(root, resource)) { return true; }
	const path = extUri.relativePath(root, resource);
	if (!path || !extUri.isEqualOrParent(resource, root) || path.split('/').some(segment => !segment || segment === '..' || segment === '.')) { return false; }
	const base = await files.realpath(root);
	if (base) {
		const target = await files.realpath(resource);
		return !!target && extUri.isEqualOrParent(target, base);
	}
	// Virtual providers with no realpath capability cannot safely follow links.
	let parent = root;
	for (const segment of path.split('/')) {
		parent = joinPath(parent, segment);
		if ((await files.stat(parent)).isSymbolicLink) { return false; }
	}
	return true;
}

export async function readFolder(files: IFileService, directory: URI, labels: Record<string, string>): Promise<FolderItem[]> {
	await files.activateProvider(directory.scheme);
	// resolve() reports an unreadable directory as empty. Keep permission errors distinct.
	const provider = files.getProvider(directory.scheme);
	if (!provider) { throw new Error(labels.readError); }
	const entries = await provider.readdir(directory);
	return entries.map(([name, kind]) => {
		const directoryItem = !!(kind & FileType.Directory);
		const dot = name.lastIndexOf('.');
		const type = directoryItem ? labels.folder : dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : labels.file;
		return { name, resource: joinPath(directory, name), directory: directoryItem, link: !!(kind & FileType.SymbolicLink), type };
	});
}
