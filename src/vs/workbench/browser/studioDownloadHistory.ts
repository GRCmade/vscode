/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import type { ProjectTransfer } from './studioLaunchpadTransfers.js';

export const downloadHistoryLimit = 100;
type Entry = Pick<ProjectTransfer, 'id' | 'title' | 'version' | 'previousVersion' | 'source' | 'kind' | 'received' | 'total'> & {
	stage: 'complete' | 'failed' | 'cancelled';
	endedAt: number;
};

// Never store live actions or free-form failures, which can include local paths or URLs.
function entry(value: Partial<ProjectTransfer> | undefined, endedAt: number): Entry | undefined {
	if (!value || !Number.isSafeInteger(endedAt) || endedAt <= 0 || endedAt > 8640000000000000) { return; }
	const { id, title, version, previousVersion, source, kind, stage, received, total } = value;
	if (typeof id !== 'string' || !/^[\w.-]{1,128}$/.test(id) || typeof title !== 'string' || !title || title.length > 512
		|| typeof version !== 'string' || version.length > 256 || (previousVersion !== undefined && (typeof previousVersion !== 'string' || previousVersion.length > 256))
		|| (stage !== 'complete' && stage !== 'failed' && stage !== 'cancelled')
		|| (source !== undefined && source !== 'preview' && source !== 'server')
		|| (kind !== undefined && kind !== 'install' && kind !== 'update' && kind !== 'package')
		|| typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0
		|| typeof received !== 'number' || !Number.isSafeInteger(received) || received < 0) {
		return;
	}
	return { id, title, version, previousVersion, source, kind, stage, received, total, endedAt };
}

/** Machine-local, independent of the library snapshot and its startup preview. */
export class DownloadHistory {
	private readonly key: string;

	constructor(private readonly storage: IStorageService, scope: string) {
		this.key = 'studio.launchpad.downloadHistory.v1.' + scope;
	}

	read(): Entry[] {
		const records: Entry[] = [];
		const seen = new Set<string>();
		try {
			const raw = this.storage.getObject<Entry[]>(this.key, StorageScope.PROFILE);
			if (Array.isArray(raw)) {
				for (const item of raw.slice(0, downloadHistoryLimit)) {
					const record = entry(item, item?.endedAt);
					if (record && !seen.has(record.id)) {
						records.push(record);
						seen.add(record.id);
					}
				}
			}
		} catch { /* Unreadable profile state must not block new transfers. */ }
		return records;
	}

	record(progress: ProjectTransfer, endedAt: number): number {
		const next = entry(progress, endedAt);
		if (!next) { return endedAt; }
		const rows = this.read();
		// An editor can replay its last failure to a reconnected launchpad.
		const previous = rows.find(row => row.id === next.id);
		if (previous?.stage === next.stage) { return previous.endedAt; }
		this.write([next, ...rows.filter(row => row.id !== next.id)].slice(0, downloadHistoryLimit));
		return endedAt;
	}

	remove(ids: ReadonlySet<string>): void {
		if (ids.size) { this.write(this.read().filter(row => !ids.has(row.id))); }
	}

	private write(rows: Entry[]): void {
		try {
			this.storage.store(this.key, rows.length ? rows : undefined, StorageScope.PROFILE, StorageTarget.MACHINE);
		} catch { /* Keep the live list usable even when the profile cannot be written. */ }
	}
}
