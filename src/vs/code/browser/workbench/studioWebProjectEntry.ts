/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IStudioProjectEntry } from '../../../platform/window/common/studioProjectWindow.js';

const storageKey = 'studio.web.projectEntry';

// This tab owns the run view. Reloads can reattach, but sharing the folder URL must not open it.
export function writeStudioWebProjectEntry(storage: Storage, href: string, entryId: string | undefined, conversationId?: string, assistantNotice?: string): void {
	storage.setItem(storageKey, JSON.stringify({ href, entryId, conversationId, assistantNotice }));
}

export function readStudioWebProjectEntry(target: Pick<Window, 'sessionStorage'>, href: string, folderUri: string): IStudioProjectEntry | undefined {
	try {
		const storage = target.sessionStorage;
		const raw = storage.getItem(storageKey);
		if (raw === null) { return undefined; }
		const entry = JSON.parse(raw) as { href?: string; entryId?: string; conversationId?: string; assistantNotice?: string } | null;
		if (entry?.href === href && (entry.entryId === undefined || typeof entry.entryId === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(entry.entryId))
			&& (entry.conversationId === undefined || typeof entry.conversationId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.conversationId))) {
			if (entry.assistantNotice !== undefined) {
				storage.removeItem(storageKey);
				if (typeof entry.assistantNotice !== 'string' || !/^local-[a-f0-9-]{36}$/.test(entry.assistantNotice)
					|| !entry.conversationId || entry.entryId !== undefined) { return undefined; }
				return { uri: folderUri, conversationId: entry.conversationId, assistantNotice: entry.assistantNotice };
			}
			if (entry.conversationId) { writeStudioWebProjectEntry(storage, href, entry.entryId); }
			return { uri: folderUri, entryId: entry.entryId, ...(entry.conversationId && { conversationId: entry.conversationId }) };
		}
		storage.removeItem(storageKey);
	} catch { /* The workspace still opens if browser storage is unavailable. */ }
	return undefined;
}
