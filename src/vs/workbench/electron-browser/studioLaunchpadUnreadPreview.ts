/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IStorageService, StorageScope, StorageTarget } from '../../platform/storage/common/storage.js';
import { validPreviewScope, type LibraryPreviewScope } from './studioLibrarySnapshot.js';

const storageKey = 'studio.launchpad.unreadPreview.v1';
interface UnreadSnapshot { key: string; local?: boolean; social?: boolean }

/** Only the toolbar dot is restored. Each source replaces its own bit on the first successful read. */
export class StudioLaunchpadUnreadPreview {
	private snapshot?: UnreadSnapshot;

	constructor(private readonly storage: IStorageService) { }

	select(scope?: LibraryPreviewScope): void {
		const key = validPreviewScope(scope) && scope.owner !== 'local' ? scope.key : undefined;
		this.snapshot = key ? { key } : undefined;
		const raw = this.storage.get(storageKey, StorageScope.PROFILE);
		if (!raw) { return; }
		try {
			const saved = raw.length <= 256 ? JSON.parse(raw) : undefined;
			if (this.snapshot && saved?.key === key) {
				this.snapshot.local = typeof saved.local === 'boolean' ? saved.local : undefined;
				this.snapshot.social = typeof saved.social === 'boolean' ? saved.social : undefined;
				return;
			}
		} catch { /* Discard a malformed record. */ }
		this.storage.remove(storageKey, StorageScope.PROFILE);
	}

	unread(scope: LibraryPreviewScope, local: boolean | undefined, social: boolean | undefined): boolean {
		const snapshot = this.snapshot;
		if (!validPreviewScope(scope) || snapshot?.key !== scope.key) { return false; }
		const nextLocal = local ?? snapshot.local;
		const nextSocial = social ?? snapshot.social;
		if (nextLocal !== snapshot.local || nextSocial !== snapshot.social) {
			snapshot.local = nextLocal;
			snapshot.social = nextSocial;
			this.storage.store(storageKey, JSON.stringify(snapshot), StorageScope.PROFILE, StorageTarget.MACHINE);
		}
		return nextLocal === true || nextSocial === true;
	}
}
