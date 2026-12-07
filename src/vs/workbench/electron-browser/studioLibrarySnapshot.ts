/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { projectEntryTypes } from '../browser/studioProjectDetailsView.js';
import { URI } from '../../base/common/uri.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import type { LaunchpadProject } from '../browser/studioLaunchpadCards.js';

export interface LibraryPreviewScope { key: string; owner: string; expiresAt?: number }
export interface LibrarySnapshot { recent: LaunchpadProject[]; builtins: LaunchpadProject[] }
const storageKey = 'studio.launchpad.libraryPreview.v1';
const limit = 512_000;
const hash = /^[a-f0-9]{64}$/;

export function validPreviewScope(scope?: LibraryPreviewScope | null): scope is LibraryPreviewScope {
	return !!scope && typeof scope.key === 'string' && hash.test(scope.key) && (scope.owner === 'local' || typeof scope.owner === 'string' && hash.test(scope.owner))
		&& (scope.expiresAt === undefined || Number.isFinite(scope.expiresAt) && scope.expiresAt > Date.now());
}

function localUri(value: string): URI | undefined {
	if (typeof value !== 'string' || value.length > 16_384) { return; }
	try {
		const uri = URI.parse(value, true);
		if (uri.scheme === 'file' && uri.path.startsWith('/') && !uri.query && !uri.fragment) { return uri; }
	} catch { /* Ignore malformed entries in local storage. */ }
	return undefined;
}

/** Project only the fields needed to paint a card. In particular, never copy actions, cover files or window state. */
function cards(rows: LaunchpadProject[], budget: { left: number }, builtin: boolean): LaunchpadProject[] {
	const result: LaunchpadProject[] = [];
	for (const row of rows.slice(0, 200)) {
		const uri = row && localUri(row.uri);
		if (!uri || !['folder', 'workspace'].includes(row.kind) || typeof row.name !== 'string' || !row.name) { continue; }
		const parent = row.managed && row.kind === 'workspace' && row.parentUri ? localUri(row.parentUri) : undefined;
		if (row.managed && !parent) { continue; }
		const card: LaunchpadProject = { uri: uri.toString(), kind: row.kind, name: row.name.slice(0, 512), path: (parent || uri).fsPath };
		if (parent) { card.managed = true; card.parentUri = parent.toString(); }
		if (builtin) { card.builtin = true; }
		if (row.distribution === 'source' || row.distribution === 'release' || row.distribution === 'download') { card.distribution = row.distribution; }
		if (!builtin && row.storeImported === true && (card.distribution === 'release' || card.distribution === 'download')) { card.storeImported = true; }
		if (typeof row.projectId === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(row.projectId)) { card.projectId = row.projectId; }
		const entryTypes = projectEntryTypes({ entries: Array.isArray(row.entries) ? row.entries.filter(entry => entry && typeof entry.type === 'string') : undefined, entryTypes: Array.isArray(row.entryTypes) ? row.entryTypes : undefined });
		if (entryTypes.length) { card.entryTypes = entryTypes; }
		if (typeof row.projectType === 'string') { card.projectType = row.projectType.slice(0, 64); }
		if (typeof row.version === 'string') { card.version = row.version.slice(0, 128); }
		if (Number.isFinite(row.lastOpened)) { card.lastOpened = row.lastOpened; }
		if (!builtin && row.pinnedAt && Number.isSafeInteger(row.pinnedAt) && row.pinnedAt > 0) { card.pinnedAt = row.pinnedAt; }
		if (row.artwork?.accentColor && /^#[\da-f]{6}$/i.test(row.artwork.accentColor)) { card.artwork = { accentColor: row.artwork.accentColor }; }
		if (typeof row.avatarUrl === 'string' && row.avatarUrl.length < 8192 && row.avatarUrl.length < budget.left / 4 && row.avatarUrl.startsWith('data:image/')) { card.avatarUrl = row.avatarUrl; }
		budget.left -= JSON.stringify(card).length + 1;
		if (budget.left < 0) { break; }
		result.push(card);
	}
	return result;
}

export class StudioLibrarySnapshot {
	constructor(private readonly storage: IStorageService) { }
	read(scope: LibraryPreviewScope): LibrarySnapshot | undefined {
		try {
			const raw = this.storage.get(storageKey, StorageScope.PROFILE);
			if (!validPreviewScope(scope) || !raw || raw.length > limit) { return; }
			const value = JSON.parse(raw);
			if (value.key !== scope.key || !Array.isArray(value.recent) || !Array.isArray(value.builtins)) { return; }
			const budget = { left: limit };
			return { recent: cards(value.recent, budget, false), builtins: cards(value.builtins, budget, true) };
		} catch { return undefined; }
	}
	write(scope: LibraryPreviewScope, recent: LaunchpadProject[], builtins: LaunchpadProject[]): void {
		if (!validPreviewScope(scope)) { return; }
		const budget = { left: limit - 256 };
		const encoded = JSON.stringify({ key: scope.key, recent: cards(recent, budget, false), builtins: cards(builtins, budget, true) });
		if (this.storage.get(storageKey, StorageScope.PROFILE) !== encoded) { this.storage.store(storageKey, encoded, StorageScope.PROFILE, StorageTarget.MACHINE); }
	}
}
