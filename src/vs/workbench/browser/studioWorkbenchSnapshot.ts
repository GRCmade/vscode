/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { entryKinds, type EntryKind, type Group } from './studioLaunchpadWorkbenchCatalogue.js';

export interface WorkbenchLocation { kind: EntryKind; uri: string; projectId: string; entryId: string; id?: string; shortcut?: boolean }
type HistoryResult = 'failed' | 'aborted' | 'timed_out' | 'interrupted';
function isHistoryResult(value: unknown): value is HistoryResult {
	return value === 'failed' || value === 'aborted' || value === 'timed_out' || value === 'interrupted';
}

export interface PreviewEntry extends WorkbenchLocation {
	parentProject?: { name: string; projectType?: string; avatarUrl?: string };
	location?: string;
	name: string;
	selected?: boolean;
	managed?: true;
	avatarUrl?: string;
	workbenchPinnedAt?: number;
	position?: number;
	history: { id: string; title: string; updatedAt: number; pinnedAt?: number; position?: number; result?: HistoryResult; gitWorktree?: true }[];
}

const key = 'studio.launchpad.workbench.preview.v2';
const limit = 96 * 1024;
const maxEntries = 64;
const maxRecords = 10;

function inlineAvatar(value: unknown): string | undefined {
	return typeof value === 'string' && value.length <= 8192 && /^data:image\/(?:svg\+xml[,;]|(?:png|jpeg|webp);base64,)/i.test(value) ? value : undefined;
}

/** The last profile preview is display data only. Never restore runtime handles, drafts, grants or live status. */
export function readWorkbenchSnapshot(storage: IStorageService, scope: string): PreviewEntry[] {
	try {
		const raw = storage.get(key, StorageScope.PROFILE);
		if (!raw || raw.length > limit) { return []; }
		const snapshot = JSON.parse(raw);
		if (snapshot.scope !== scope || !Array.isArray(snapshot.rows) || snapshot.rows.length > maxEntries) { return []; }
		return snapshot.rows.filter((row: PreviewEntry) => row && entryKinds.includes(row.kind)
			&& [row.uri, row.name, row.projectId, row.entryId].every(value => typeof value === 'string')
			&& (row.parentProject === undefined || typeof row.parentProject?.name === 'string'
				&& (row.parentProject.projectType === undefined || typeof row.parentProject.projectType === 'string'))
			&& (row.location === undefined || typeof row.location === 'string')
			&& (row.selected === undefined || typeof row.selected === 'boolean')
			&& (row.shortcut === undefined || typeof row.shortcut === 'boolean')
			&& (row.managed === undefined || row.managed === true)
			&& (row.id === undefined || typeof row.id === 'string')
			&& (row.workbenchPinnedAt === undefined || Number.isFinite(row.workbenchPinnedAt))
			&& (row.position === undefined || Number.isSafeInteger(row.position))
			&& Array.isArray(row.history) && row.history.length <= maxRecords
			&& row.history.every(item => item && typeof item.id === 'string' && typeof item.title === 'string' && Number.isFinite(item.updatedAt)
				&& (item.pinnedAt === undefined || Number.isFinite(item.pinnedAt)) && (item.position === undefined || Number.isSafeInteger(item.position))
				&& (item.gitWorktree === undefined || item.gitWorktree === true)
				&& (item.result === undefined || isHistoryResult(item.result))))
			.map((row: PreviewEntry) => ({ ...row, avatarUrl: inlineAvatar(row.avatarUrl),
				parentProject: row.parentProject && { ...row.parentProject, avatarUrl: inlineAvatar(row.parentProject.avatarUrl) } }));
	} catch { return []; }
}

/** Removal must survive a restart even if the next catalogue read is delayed or fails. */
export function removeSnapshotEntry(storage: IStorageService, scope: string, kind: EntryKind, uri: string, entryId?: string): void {
	const previous = readWorkbenchSnapshot(storage, scope);
	const rows = previous.filter(row => row.kind !== kind || row.uri !== uri || entryId !== undefined && row.entryId !== entryId);
	if (rows.length !== previous.length) {
		storage.store(key, JSON.stringify({ scope, rows }), StorageScope.PROFILE, StorageTarget.MACHINE);
	}
}

export function writeWorkbenchSnapshot(storage: IStorageService, scope: string, copies: readonly {
	group: Group; hostUri: string; name: string; parentProject?: PreviewEntry['parentProject']; location?: string; pinnedAt?: number; avatarUrl?: string; managed?: true;
	position?: number;
}[], pinnedPosition: (group: Group, chat: Group['sessions'][number]) => number | undefined, current?: { uri: string; key: string; id?: string; shortcut?: boolean }): void {
	const rows: PreviewEntry[] = [];
	const positions = new Map<PreviewEntry, number>();
	const seen = new Set<Group>();
	const active = (copy: typeof copies[number]) => copy.hostUri === current?.uri && copy.group.key === current.key;
	let size = 0;
	// Prioritize the active copy for the size budget and shared history, but keep its visual position.
	const order = copies.map((copy, index) => ({ copy, index })).sort((a, b) => Number(active(b.copy)) - Number(active(a.copy)));
	for (const { copy, index: position } of order) {
		const { group, hostUri } = copy;
		if (group.unavailable) { continue; }
		const history: PreviewEntry['history'] = [];
		for (const item of group.sessions) {
			if (item.executingUri ? item.executingUri !== hostUri : seen.has(group)) { continue; }
			if (history.length >= maxRecords && (!active(copy) || !current?.id)) { break; }
			if (history.length >= maxRecords && item.id !== current?.id) { continue; }
			if (history.length >= maxRecords) { history.pop(); }
			history.push({ id: item.id, ...(item.gitWorktree && { gitWorktree: true }), title: item.title.slice(0, 160), updatedAt: item.updatedAt, pinnedAt: item.pinnedAt || undefined,
				position: item.pinnedAt ? pinnedPosition(group, item) : undefined, result: isHistoryResult(item.status) ? item.status : undefined });
		}
		seen.add(group);
		const row: PreviewEntry = { kind: group.kind, uri: hostUri, projectId: group.projectId, entryId: group.entryId, position: copy.position,
			parentProject: copy.parentProject && { name: copy.parentProject.name.slice(0, 160), projectType: copy.parentProject.projectType },
			name: copy.name.slice(0, 160), location: copy.location?.slice(0, 160), workbenchPinnedAt: copy.pinnedAt, selected: active(copy), managed: copy.managed,
			id: active(copy) ? current?.id : undefined, shortcut: active(copy) ? current?.shortcut : undefined, history };
		size += JSON.stringify(row).length + 1;
		if (size > limit - 512) { break; }
		positions.set(row, position);
		rows.push(row);
		if (rows.length >= maxEntries) { break; }
	}
	// Spend the remaining space on small project icons only after reserving all preview rows.
	let available = Math.min(32 * 1024, limit - size - 512);
	const storeAvatar = (target: { avatarUrl?: string }, value?: string) => {
		const avatarUrl = inlineAvatar(value);
		if (!avatarUrl) { return; }
		const cost = JSON.stringify(avatarUrl).length + 16;
		if (cost <= available) { target.avatarUrl = avatarUrl; available -= cost; }
	};
	for (const row of rows) {
		const copy = copies[positions.get(row)!];
		if (row.parentProject) { storeAvatar(row.parentProject, copy.parentProject?.avatarUrl); }
		storeAvatar(row, copy.avatarUrl);
	}
	rows.sort((a, b) => positions.get(a)! - positions.get(b)!);
	const value = JSON.stringify({ scope, rows });
	if (value.length <= limit && storage.get(key, StorageScope.PROFILE) !== value) {
		storage.store(key, value, StorageScope.PROFILE, StorageTarget.MACHINE);
	}
}
