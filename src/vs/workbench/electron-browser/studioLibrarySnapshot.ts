/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { projectEntryTypes } from '../browser/studioProjectDetailsView.js';
import { URI } from '../../base/common/uri.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import type { LaunchpadProject } from '../browser/studioLaunchpadCards.js';
import type { LibraryAppearance, PublishedProjects } from '../browser/studioPublishedProjects.js';

export interface LibraryPreviewScope { key: string; owner: string; expiresAt?: number; avatar?: { name: string; avatarUrl?: string } }
export interface LibrarySnapshot { recent: LaunchpadProject[]; builtins: LaunchpadProject[] }
const storageKey = 'studio.launchpad.libraryPreview.v1';
const appearanceKey = 'studio.launchpad.libraryAppearance.v1';
const limit = 512_000;
const hash = /^[a-f0-9]{64}$/;
const projectId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const color = /^#[\da-f]{6}$/i;

function inlineIcon(value: string | undefined, maxLength: number): value is string {
	return typeof value === 'string' && value.length <= maxLength && /^data:image\/(?:svg\+xml[,;]|(?:png|jpeg|webp);base64,)/i.test(value);
}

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
		if (!builtin && row.storeImported === true && card.distribution) { card.storeImported = true; }
		if (typeof row.projectId === 'string' && projectId.test(row.projectId)) { card.projectId = row.projectId; }
		const entryTypes = projectEntryTypes({ entries: Array.isArray(row.entries) ? row.entries.filter(entry => entry && typeof entry.type === 'string') : undefined, entryTypes: Array.isArray(row.entryTypes) ? row.entryTypes : undefined });
		if (entryTypes.length) { card.entryTypes = entryTypes; }
		if (typeof row.projectType === 'string') { card.projectType = row.projectType.slice(0, 64); }
		if (typeof row.version === 'string') { card.version = row.version.slice(0, 128); }
		if (Number.isFinite(row.lastOpened)) { card.lastOpened = row.lastOpened; }
		if (!builtin && row.pinnedAt && Number.isSafeInteger(row.pinnedAt) && row.pinnedAt > 0) { card.pinnedAt = row.pinnedAt; }
		const art = row.artwork;
		if (art || entryTypes.length) {
			card.artwork = {};
			if (art?.accentColor && color.test(art.accentColor)) { card.artwork.accentColor = art.accentColor; }
			if (art?.backgroundColor && color.test(art.backgroundColor)) { card.artwork.backgroundColor = art.backgroundColor; }
			const icons = Array.isArray(art?.entries) ? art.entries.slice(0, 3).filter(src => inlineIcon(src, Math.min(8192, budget.left / 12))) : [];
			if (icons.length) { card.artwork.entries = icons; }
			// Older snapshots kept the entry types but lost the multi-entry artwork.
			const types = Array.isArray(art?.entryTypes) ? art.entryTypes.filter(type => ['bot', 'workflow', 'kanban'].includes(type)).slice(0, 3) : entryTypes;
			if (types.length > 1 || art?.entryTypes?.length) { card.artwork.entryTypes = types; }
		}
		if (inlineIcon(row.avatarUrl, Math.min(8192, budget.left / 4))) { card.avatarUrl = row.avatarUrl; }
		budget.left -= JSON.stringify(card).length + 1;
		if (budget.left < 0) { break; }
		result.push(card);
	}
	return result;
}

export class StudioLibrarySnapshot {
	constructor(private readonly storage: IStorageService) { }

	/** Keep public Store presentation apart from local identity, membership and actions. */
	readAppearance(scope: LibraryPreviewScope, language: string): LibraryAppearance {
		const empty = { key: scope.key, listings: {} };
		try {
			const raw = this.storage.get(appearanceKey, StorageScope.PROFILE);
			if (!validPreviewScope(scope) || !raw || raw.length > limit) { return empty; }
			const value = JSON.parse(raw);
			if (value.key !== scope.key) { return empty; }
			return { ...empty, listings: displayListings(value.listings), listingsKnown: value.listingsKnown === true,
				remoteRows: scope.owner !== 'local' ? remoteRows(value.remoteRows) : undefined,
				categoryLabel: value.language === language && typeof value.categoryLabel === 'string' ? value.categoryLabel.slice(0, 128) : undefined };
		} catch { return empty; }
	}

	writeAppearance(scope: LibraryPreviewScope, language: string, appearance: LibraryAppearance): void {
		if (!validPreviewScope(scope) || appearance.key !== scope.key) { return; }
		const rows = scope.owner !== 'local' ? remoteRows(appearance.remoteRows) : undefined;
		appearance.listings = displayListings(appearance.listings, JSON.stringify(rows ?? []).length);
		const encoded = JSON.stringify({ key: scope.key, language, categoryLabel: appearance.categoryLabel?.slice(0, 128),
			remoteRows: rows,
			listingsKnown: appearance.listingsKnown === true, listings: appearance.listings });
		if (encoded.length <= limit && this.storage.get(appearanceKey, StorageScope.PROFILE) !== encoded) { this.storage.store(appearanceKey, encoded, StorageScope.PROFILE, StorageTarget.MACHINE); }
	}

	updateListings(scope: LibraryPreviewScope, language: string, appearance: LibraryAppearance, result: PublishedProjects, ids: readonly string[]): void {
		if (!validPreviewScope(scope) || appearance.key !== scope.key) { return; }
		const retained = { ...appearance.listings };
		const current: PublishedProjects = {};
		for (const id of ids) {
			delete retained[id];
			if (projectId.test(id) && Object.hasOwn(result, id)) { current[id] = result[id]; }
		}
		appearance.listings = { ...current, ...retained };
		appearance.listingsKnown = true;
		this.writeAppearance(scope, language, appearance);
	}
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
		const builtinCards = cards(builtins, { left: limit / 4 }, true);
		const budget = { left: limit - 256 - JSON.stringify(builtinCards).length };
		const encoded = JSON.stringify({ key: scope.key, recent: cards(recent, budget, false), builtins: builtinCards });
		if (this.storage.get(storageKey, StorageScope.PROFILE) !== encoded) { this.storage.store(storageKey, encoded, StorageScope.PROFILE, StorageTarget.MACHINE); }
	}
}

/** Restore the index layout only. Links and actions must come from the signed-in account. */
function remoteRows(rows: LibraryAppearance['remoteRows']): LibraryAppearance['remoteRows'] {
	if (!Array.isArray(rows)) { return; }
	return rows.slice(0, 100).flatMap(row => typeof row?.name === 'string' && row.name && row.name.length <= 120
		? [{ name: row.name, entryTypes: projectEntryTypes({ entryTypes: Array.isArray(row.entryTypes) ? row.entryTypes : [] }) }] : []);
}

function displayListings(rows: PublishedProjects, reserved = 0): PublishedProjects {
	const result: PublishedProjects = {};
	let remaining = limit - 2048 - reserved;
	for (const [id, row] of Object.entries(rows ?? {}).slice(0, 200)) {
		if (!projectId.test(id) || !row || typeof row.name !== 'string' || !row.name.trim()) { continue; }
		const item = { name: row.name.slice(0, 512),
			...(typeof row.developerName === 'string' && row.developerName.length <= 240 ? { developerName: row.developerName } : {}),
			avatarUrl: '', accentColor: color.test(row.accentColor) ? row.accentColor : '',
			backgroundColor: row.backgroundColor && color.test(row.backgroundColor) ? row.backgroundColor : undefined };
		// Keep room for the identity of other cards even when a listing uses a full-size image.
		if (inlineIcon(row.avatarUrl, Math.min(128_000, remaining / 2))) { item.avatarUrl = row.avatarUrl; }
		remaining -= JSON.stringify(item).length + id.length + 6;
		if (remaining < 0) { break; }
		result[id] = item;
	}
	return result;
}
