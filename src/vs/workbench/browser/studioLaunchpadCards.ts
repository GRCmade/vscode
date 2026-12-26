/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioProjectArtwork.css';
import { encodeBase64 } from '../../base/common/buffer.js';
import { URI } from '../../base/common/uri.js';
import type { ICommandService } from '../../platform/commands/common/commands.js';
import type { IFileService } from '../../platform/files/common/files.js';
import { studioProjectCardBackground } from '../common/studioProjectIcons.js';
import { projectMark, projectTypeMark, type StudioProjectDetails } from '../browser/studioProjectDetails.js';
import { element, icon, picture, type StudioLabel } from '../browser/studioUiElements.js';

export { edition, glyph, projectMark, typeLabel } from '../browser/studioProjectDetails.js';
export { picture } from '../browser/studioUiElements.js';

export interface LibraryArtwork {
	cover?: { name: string; mtime: number };
	accentColor?: string;
	backgroundColor?: string;
	entries?: string[];
	files?: string[];
	entryTypes?: string[];
}

export interface LaunchpadProject extends StudioProjectDetails {
	previewOnly?: true;
	/** Presentation lookup only; never use a cached ID for a project action. */
	previewProjectId?: string;
	pinnedAt?: number;
	publishedCoverKey?: string;
	artwork?: LibraryArtwork;
	builtin?: true;
	managed?: true;
	parentUri?: string;
	/** Verified presentation only. Not a project reference or an entry to register. */
	botSource?: { name: string; entryName: string; entryAvatarUrl?: string; sameDirectory?: true };
}

export function isPlainFolder(project: LaunchpadProject): boolean {
	return project.kind === 'folder' && !project.projectType && !project.entries?.length && !project.distribution && !project.remote && !project.managed && !project.builtin;
}

export type LaunchpadProjectMetadata = Pick<LaunchpadProject, 'projectId' | 'projectType' | 'avatarUrl' | 'distribution' | 'storeImported' | 'artwork' | 'version' | 'entries' | 'description'> & { projectName?: string };

export function setLibraryPinned(commands: ICommandService, owner: string | undefined, project: LaunchpadProject, uri: string, pinned: boolean, fromUri?: string): Promise<boolean | undefined> {
	return commands.executeCommand<boolean>('studio.internalSetLibraryPinned', owner ?? null, { uri, label: project.name, kind: project.kind, lastOpened: project.lastOpened ?? 0, managed: project.managed }, pinned, fromUri);
}

export function projectCoverReader(files: IFileService, allowed: (uri: URI) => boolean = () => true): (project: LaunchpadProject) => Promise<string | undefined> {
	const covers = new Map<string, Promise<string | undefined>>();
	return async project => {
		const cover = project.artwork?.cover;
		if (project.kind !== 'folder' || !cover || !/^studio-cover\.(webp|jpg|png)$/.test(cover.name)) { return; }
		const root = URI.parse(project.uri);
		if (!allowed(root)) { return; }
		const key = JSON.stringify([project.uri, cover.name, cover.mtime]);
		let data = covers.get(key);
		if (!data) {
			const pending = (async () => {
				const file = URI.joinPath(root, cover.name);
				const stat = await files.stat(file);
				if (!stat.isFile || stat.isSymbolicLink || stat.size > 2_000_000) { return; }
				const { value } = await files.readFile(file, { limits: { size: 2_000_000 } });
				return `data:image/${cover.name.endsWith('.jpg') ? 'jpeg' : cover.name.split('.').pop()};base64,${encodeBase64(value)}`;
			})().catch(() => undefined);
			if (covers.size >= 24) { covers.delete(covers.keys().next().value!); }
			covers.set(key, pending);
			// A transient file/provider failure must not pin the fallback artwork for this revision.
			void pending.then(value => { if (!value && covers.get(key) === pending) { covers.delete(key); } });
			data = pending;
		}
		return data;
	};
}

export interface StoreListing {
	id: string; name: string; description?: string; version?: string; projectType?: string; avatarUrl?: string; accentColor?: string; images?: string[]; entries?: string[]; entryTypes?: string[];
}

export interface StoreListingDetails extends StoreListing {
	summary?: string; updatedAt?: string; projectEntries?: { name: string; type: string; primary: boolean }[];
}

export function storeArtwork(p: StoreListing, cover?: string | Promise<string | undefined>): HTMLElement {
	return artwork({ accentColor: p.accentColor, entries: p.entries?.length ? p.entries : p.avatarUrl ? [p.avatarUrl] : [], entryTypes: p.entryTypes }, projectTypeMark(p.projectType, icon('extensions')), p.projectType, cover);
}

export function libraryArtwork(p: LaunchpadProject, cover?: Promise<string | undefined>): HTMLElement {
	return artwork(p.artwork, projectMark(p), p.avatarUrl?.startsWith('data:image/') ? undefined : p.projectType, cover);
}

export function openProjectLabel(p: LaunchpadProject, t: StudioLabel): string {
	if (p.windowId !== undefined) { return t('Switch to window', '切换到项目窗口'); }
	if (p.managed) { return t('Open Bot workspace', '打开 Bot 工作区'); }
	if (p.missing) { return t('Locate project…', '重新定位项目…'); }
	switch (p.distribution) {
		case 'source': return t('Open in IDE', '在 IDE 中打开');
		case 'release': case 'download': return t('Open in Steam mode', '在 Steam 模式打开');
		default: return t('Open in new window', '在新窗口打开');
	}
}

/** Use real entry identities or file names; never fetch a URL supplied by a local manifest. */
function artwork(art: LibraryArtwork | undefined, fallback: HTMLElement, fallbackType: string | undefined, cover?: string | Promise<string | undefined>): HTMLElement {
	const surface = element('span', 'lp-artwork sh-project-art'); surface.setAttribute('aria-hidden', 'true');
	const stack = element('span', 'lp-art-stack');
	const marks = art?.entries?.filter(src => src.startsWith('data:image/')).slice(0, 3).map(src => picture(src));
	let accent = art?.accentColor;
	if (marks?.length) { stack.append(...marks); }
	else if (art?.entryTypes?.length) {
		accent ??= studioProjectCardBackground(art.entryTypes[0]);
		stack.append(...art.entryTypes.slice(0, 3).map(type => projectTypeMark(type, icon('extensions'))));
	} else if (art?.files?.length) {
		for (const filename of art.files.slice(0, 3)) {
			const sheet = element('span', 'lp-art-file'); sheet.title = filename;
			sheet.append(icon('file'), element('small', '', (filename.split('.').pop() || filename).slice(0, 6)), element('span', 'lp-file-lines')); stack.append(sheet);
		}
	} else {
		accent ??= studioProjectCardBackground(fallbackType);
		stack.append(fallback);
	}
	if (typeof accent === 'string' && /^#[\da-f]{6}$/i.test(accent)) { surface.style.setProperty('--lp-art-accent', accent); }
	if (art?.backgroundColor && /^#[\da-f]{6}$/i.test(art.backgroundColor)) { surface.style.setProperty('--sh-art-fill', art.backgroundColor); }
	surface.append(stack);
	if (cover) {
		void Promise.resolve(cover).then(src => {
			if (!src) { return; }
			const img = picture(src, 'lp-cover'); img.addEventListener('load', () => { stack.hidden = true; }, { once: true });
			img.addEventListener('error', () => img.remove(), { once: true }); surface.append(img);
		}, () => undefined);
	}
	return surface;
}
