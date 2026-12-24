/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ICommandService } from '../../platform/commands/common/commands.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { entryWorkbenches, type WorkbenchKind } from './studioLaunchpadBotChatFrame.js';
import { isPlainFolder, type LaunchpadProject } from './studioLaunchpadCards.js';

export type EntryKind = WorkbenchKind | 'folder';
export const entryKinds = ['bot', 'workflow', 'kanban', 'folder'] as const;
export interface WorkbenchEntry { type: EntryKind; entryId?: string; name: string; primary?: boolean }
export interface Chat {
	id: string; title: string; im: boolean; protected?: boolean; updatedAt: number; pinnedAt: number;
	createdAt?: number; endedAt?: number; durationMs?: number; activeSince?: number; messageCount?: number;
	status?: 'running' | 'waiting' | 'background' | 'failed' | 'success' | 'aborted' | 'timed_out' | 'interrupted'; executingUri?: string;
	workdir?: string;
}
interface History { key: string; archivedCount?: number; uris: string[]; projectId: string; entryId: string; sessions: Chat[]; unavailable?: boolean }
export interface Group extends History { kind: EntryKind; historyKey?: string }
interface Catalogue { groups: History[]; blocked: { uri: string; entryId?: string }[] }
interface Target { uri: string; projectId?: string; entryId?: string }

export function workbenchEntries(project: LaunchpadProject): WorkbenchEntry[] {
	if (project.remote || project.previewOnly || project.missing) { return []; }
	const supports = (kind: string | undefined): kind is WorkbenchKind => kind === 'bot' ||
		(!project.managed && project.kind === 'folder' && (kind === 'workflow' || kind === 'kanban'));
	if (project.entries?.length) {
		return project.entries.flatMap(entry => entry.available !== false && supports(entry.type) ? [{ ...entry, type: entry.type }] : []);
	}
	if (supports(project.projectType)) { return [{ type: project.projectType, name: project.name }]; }
	return isPlainFolder(project) ? [{ type: 'folder', name: project.name }] : [];
}

function readKeys(storage: IStorageService, key: string): Set<string> {
	try {
		const saved = storage.getObject<string[]>(key, StorageScope.PROFILE, []);
		return new Set(Array.isArray(saved) ? saved.filter(key => typeof key === 'string') : []);
	} catch { return new Set(); }
}

/** Each provider keeps its original account-scoped membership and its own in-flight read. */
export class WorkbenchCatalogue {
	private readonly storageKey: string;
	private readonly joined: Set<string>;
	private readonly pins = new Map<string, number>();
	private readonly excludedBuiltins: Set<string>;
	private signature = '';
	private reading?: { next?: (changed: boolean) => void };
	private targets: Target[] = [];
	private targetKey = '';
	groups: Group[] = [];
	blocked: Catalogue['blocked'] = [];
	loaded = false;
	failed = false;

	constructor(readonly kind: EntryKind, private readonly owner: string | null, private readonly storage: IStorageService) {
		const namespace = kind === 'folder' ? 'folders' : entryWorkbenches[kind].storage;
		this.storageKey = `studio.launchpad.${namespace}.joined:${JSON.stringify(owner)}`;
		this.joined = readKeys(storage, this.storageKey);
		this.excludedBuiltins = readKeys(storage, this.storageKey + '.excludedBuiltins');
		try {
			const pins = storage.getObject<Record<string, number>>(this.storageKey + '.pins', StorageScope.PROFILE, {});
			for (const [key, time] of Object.entries(pins)) {
				if (Number.isFinite(time) && time > 0) { this.pins.set(key, time); }
			}
		} catch { /* Ignore invalid local pin metadata without losing membership. */ }
	}

	private membership(uri: string, project: LaunchpadProject, entryId?: string) {
		// Built-in install paths can change on upgrade. Local copies have distinct membership even with shared history.
		return project.builtin
			? { keys: this.excludedBuiltins, key: JSON.stringify([project.projectId || uri, entryId ?? '']) }
			: { keys: this.joined, key: JSON.stringify([uri, project.projectId || '', entryId ?? '']) };
	}

	isJoined(uri: string, project: LaunchpadProject, entryId?: string): boolean {
		const { keys, key } = this.membership(uri, project, entryId);
		return project.builtin ? !keys.has(key) : keys.has(key);
	}

	// Workbench pins belong to individual joined entries, independently of Library pins.
	pinnedAt(uri: string, project: LaunchpadProject, entryId?: string): number | undefined {
		return this.pins.get(this.membership(uri, project, entryId).key);
	}

	setPinned(uri: string, project: LaunchpadProject, entryId: string | undefined, pinned: boolean): void {
		const { key } = this.membership(uri, project, entryId);
		if (pinned === this.pins.has(key) || (pinned && !this.isJoined(uri, project, entryId))) { return; }
		if (pinned) { this.pins.set(key, Date.now()); } else { this.pins.delete(key); }
		this.storage.store(this.storageKey + '.pins', Object.fromEntries(this.pins), StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	setJoined(uri: string, project: LaunchpadProject, entryId: string | undefined, joined: boolean): void {
		if (!joined) { this.setPinned(uri, project, entryId, false); }
		const { keys, key } = this.membership(uri, project, entryId);
		if (project.builtin ? !joined : joined) { keys.add(key); } else { keys.delete(key); }
		this.storage.store(project.builtin ? this.storageKey + '.excludedBuiltins' : this.storageKey, [...keys], StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	update(targets: Target[]): void {
		const key = JSON.stringify(targets);
		if (key === this.targetKey) { return; }
		this.targetKey = key;
		this.targets = targets;
		this.invalidate();
		this.failed = false;
		this.loaded = false;
		this.signature = '';
		// Drop removed copies immediately, even when the remaining provider is offline.
		const retained = (uri: string, entryId?: string, projectId?: string) => targets.some(target =>
			target.uri === uri && (!target.entryId || target.entryId === entryId) && (!projectId || !target.projectId || target.projectId === projectId));
		this.groups = this.groups.flatMap(group => {
			const uris = group.uris.filter(uri => retained(uri, group.entryId, group.projectId));
			return uris.length ? [{ ...group, uris, sessions: group.sessions.filter(chat => !chat.executingUri || uris.includes(chat.executingUri)) }] : [];
		});
		this.blocked = this.blocked.filter(item => retained(item.uri, item.entryId));
		if (this.kind === 'folder' || !targets.length) {
			this.groups = targets.map(({ uri }) => ({ kind: this.kind, key: JSON.stringify([this.kind, uri]), uris: [uri], projectId: '', entryId: '', sessions: [] }));
			this.loaded = true;
		}
	}

	get refreshing(): boolean { return !!this.reading; }

	invalidate(): void { this.reading = undefined; }

	async refresh(commands: ICommandService, complete: (changed: boolean) => void, protectedIds?: string[]): Promise<void> {
		if (this.kind === 'folder' || !this.targets.length) { return; }
		if (this.reading) { this.reading.next = complete; return; }
		const read: NonNullable<WorkbenchCatalogue['reading']> = {};
		this.reading = read;
		try {
			const result = await commands.executeCommand<Catalogue>(entryWorkbenches[this.kind].list, this.owner, this.targets, protectedIds).catch(() => undefined);
			if (this.reading !== read) { return; }
			this.loaded = true;
			if (!result) {
				const changed = !this.failed;
				this.failed = true;
				complete(changed);
				return;
			}
			const signature = JSON.stringify(result);
			const changed = this.failed || signature !== this.signature;
			this.failed = false;
			if (changed) {
				this.signature = signature;
				this.blocked = result.blocked;
				this.groups = result.groups.map(group => {
					const key = JSON.stringify([this.kind, group.key]);
					return { ...group, kind: this.kind, key, historyKey: group.key, sessions: this.kind === 'kanban' ? [] : group.sessions ?? this.groups.find(g => g.key === key)?.sessions ?? [] };
				});
			}
			complete(changed);
		} finally {
			if (this.reading === read) {
				this.reading = undefined;
				if (read.next) { void this.refresh(commands, read.next, protectedIds); }
			}
		}
	}
}
