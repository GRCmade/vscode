/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ICommandService } from '../../platform/commands/common/commands.js';
import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { entryWorkbenches, type WorkbenchKind } from './studioLaunchpadBotChatFrame.js';
import { isPlainFolder, type LaunchpadProject } from './studioLaunchpadCards.js';

export type RefreshReason = 'load' | 'activity' | 'retry';
export type EntryKind = WorkbenchKind | 'folder';
export const entryKinds = ['bot', 'workflow', 'kanban', 'folder'] as const;
export interface WorkbenchEntry { type: EntryKind; entryId?: string; name: string; primary?: boolean }
export interface Chat {
	id: string; title: string; im: boolean; protected?: boolean; updatedAt: number; pinnedAt: number;
	createdAt?: number; endedAt?: number; durationMs?: number; activeSince?: number; messageCount?: number;
	status?: 'running' | 'waiting' | 'background' | 'failed' | 'success' | 'aborted' | 'timed_out' | 'interrupted'; executingUri?: string;
	workdir?: string;
	gitWorktree?: true;
}
interface History { key: string; archivedCount?: number; uris: string[]; projectId: string; entryId: string; sessions: Chat[]; unavailable?: boolean }
export interface Group extends History { kind: EntryKind; historyKey?: string; remote?: true; offline?: boolean; stale?: boolean; denied?: boolean }
interface Catalogue { groups: History[]; blocked: { uri: string; entryId?: string }[] }
interface Target { uri: string; projectId?: string; entryId?: string }
interface RemoteRead { target: Required<Target>; signature?: string; reading?: object; next: number; failures: number }
const remoteUri = (uri: string) => /^https?:\/\//.test(uri);

function includesTarget(targets: Target[], uri: string, entryId?: string, projectId?: string): boolean {
	return targets.some(target => target.uri === uri && (!target.entryId || target.entryId === entryId)
		&& (!projectId || !target.projectId || target.projectId === projectId));
}

/** A shared history can span a joined copy and a copy opened only for preview. */
function filterGroups(groups: Group[], targets: Target[]): Group[] {
	return groups.flatMap(group => {
		const uris = group.uris.filter(uri => includesTarget(targets, uri, group.entryId, group.projectId));
		if (!uris.length) { return []; }
		return uris.length === group.uris.length ? [group] : [{ ...group, uris,
			sessions: group.sessions.filter(chat => !chat.executingUri || uris.includes(chat.executingUri)) }];
	});
}

export function workbenchEntries(project: LaunchpadProject): WorkbenchEntry[] {
	if (project.previewOnly || project.missing) { return []; }
	if (project.remote && (!project.projectId || !project.entries?.length || !remoteUri(project.uri))) { return []; }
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
	private readonly remote = new Map<string, RemoteRead>();
	private localTargets: Target[] = [];
	private members: Target[] = [];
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

	orderKey(uri: string, project: LaunchpadProject, entryId?: string): string {
		const { key } = this.membership(uri, project, entryId);
		return JSON.stringify([this.kind, key, this.pins.get(key)]);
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

	/** Only members participate in the sidebar, search, startup, and speculative opens. */
	get joinedGroups(): Group[] {
		return this.members.length === this.targets.length ? this.groups : filterGroups(this.groups, this.members);
	}

	get joinedBlocked(): Catalogue['blocked'] {
		return this.blocked.filter(item => includesTarget(this.members, item.uri, item.entryId));
	}

	get hasMembers(): boolean { return this.members.length > 0; }

	get resolvingRemote(): boolean { return [...this.remote.values()].some(slot => !slot.signature); }

	ready(uri: string, entryId?: string): boolean {
		if (!remoteUri(uri)) { return this.loaded && !this.failed; }
		return this.groups.some(group => group.remote && group.uris.includes(uri) && group.entryId === entryId
			&& !(group.unavailable && this.remote.get(group.key)?.reading));
	}

	update(entries: (Target & { joined: boolean })[]): void {
		const targets = entries.map(({ uri, projectId, entryId }) => ({ uri, projectId, entryId }));
		this.members = entries.filter(entry => entry.joined);
		const key = JSON.stringify(targets);
		if (key === this.targetKey) { return; }
		this.targetKey = key;
		this.targets = targets;
		this.invalidate();
		this.failed = false;
		this.loaded = false;
		this.signature = '';
		// Drop removed copies immediately, even when the remaining provider is offline.
		this.groups = filterGroups(this.groups, targets);
		this.blocked = this.blocked.filter(item => includesTarget(targets, item.uri, item.entryId));
		this.localTargets = targets.filter(target => !remoteUri(target.uri));
		this.remote.clear();
		for (const { uri, projectId, entryId } of targets) {
			if (!remoteUri(uri) || !entryId || !projectId) { continue; }
			const key = JSON.stringify(['remote', this.kind, projectId, entryId, uri]);
			this.remote.set(key, { target: { uri, projectId, entryId }, signature: JSON.stringify(this.groups.find(group => group.key === key)), next: 0, failures: 0 });
		}
		if (this.kind === 'folder') {
			this.groups = targets.map(({ uri }) => ({ kind: this.kind, key: JSON.stringify([this.kind, uri]), uris: [uri], projectId: '', entryId: '', sessions: [] }));
		}
		this.loaded = this.kind === 'folder' || !this.localTargets.length;
	}

	get refreshing(): boolean { return !!this.reading; }

	invalidate(): void {
		this.reading = undefined;
		for (const slot of this.remote.values()) { slot.reading = undefined; slot.next = 0; }
	}

	// Keep slow hosts independent of the local history worker and of each other.
	private refreshRemote(commands: ICommandService, complete: (changed: boolean) => void, force: boolean): void {
		for (const [key, slot] of this.remote) {
			if (slot.reading || !force && Date.now() < slot.next) { continue; }
			const { uri, projectId, entryId } = slot.target;
			const read = slot.reading = {};
			void commands.executeCommand<Pick<Group, 'sessions' | 'unavailable' | 'offline'> & { retryable?: boolean }>('studio.internalRemoteWorkbenchTasks', this.kind,
				{ owner: this.owner, uri, projectId, entryId }).catch(() => undefined).then(result => {
				if (slot.reading !== read || this.remote.get(key) !== slot) { return; }
				slot.reading = undefined;
				const unavailable = !result || !!result.unavailable;
				slot.failures = unavailable ? Math.min(3, slot.failures + 1) : 0;
				slot.next = Date.now() + (this.kind === 'kanban' || slot.failures > 1 ? 8000 : 2000);
				const index = this.groups.findIndex(item => item.key === key);
				// Reuse only this account's joined entry in memory. Access loss and successful empty
				// responses must clear the list. A disconnected runtime cannot confirm live activity.
				const previous = unavailable && result?.retryable ? this.groups[index]?.sessions : undefined;
				const stale = !!previous?.length;
				const sessions = stale ? previous.map(chat => chat.status === 'running' || chat.status === 'background' || chat.status === 'waiting'
					? { ...chat, status: undefined, activeSince: undefined } : chat)
					: unavailable || this.kind === 'kanban' ? [] : result.sessions;
				const group: Group = { key, kind: this.kind, projectId, entryId, uris: [uri], remote: true, unavailable,
					offline: result?.offline, stale, denied: unavailable && !result?.retryable, sessions };
				const signature = JSON.stringify(group);
				if (signature === slot.signature) { complete(false); return; }
				slot.signature = signature;
				if (index < 0) { this.groups.push(group); } else { this.groups[index] = group; }
				complete(true);
			});
		}
	}

	async refresh(commands: ICommandService, complete: (changed: boolean) => void, protectedIds?: string[], reason: RefreshReason = 'load'): Promise<void> {
		if (this.kind === 'folder' || !this.targets.length) { return; }
		this.refreshRemote(commands, complete, reason === 'retry');
		const local = this.localTargets;
		if (!local.length || this.kind === 'kanban' && reason === 'activity') { return; }
		if (this.reading) { this.reading.next = complete; return; }
		const read: NonNullable<WorkbenchCatalogue['reading']> = {};
		this.reading = read;
		try {
			const result = await commands.executeCommand<Catalogue>(entryWorkbenches[this.kind].list, this.owner, local, protectedIds).catch(() => undefined);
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
				this.groups = [...this.groups.filter(group => group.remote), ...result.groups.map(group => {
					const key = JSON.stringify([this.kind, group.key]);
					return { ...group, kind: this.kind, key, historyKey: group.key, sessions: this.kind === 'kanban' ? [] : group.sessions ?? this.groups.find(g => g.key === key)?.sessions ?? [] };
				})];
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
