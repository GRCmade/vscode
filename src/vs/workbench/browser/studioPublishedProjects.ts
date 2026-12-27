/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export interface PublishedProject {
	name: string;
	developerName?: string;
	avatarUrl: string;
	accentColor: string;
	backgroundColor?: string;
	coverKey?: string;
}
export type PublishedProjects = Record<string, PublishedProject>;
export type PublishedReader = (ids: readonly string[]) => Promise<PublishedProjects | undefined>;
export interface LibraryAppearance {
	key: string;
	listings: PublishedProjects;
	listingsKnown?: boolean;
	categoryLabel?: string;
	remoteRows?: readonly { name: string; entryTypes: string[] }[];
}

/** A transient presentation overlay. Never persist remote names or artwork into the scanned library. */
export class PublishedProjectLookup {
	private key = '';
	private validUntil = 0;
	private items: PublishedProjects = {};
	private verified = new Set<string>();
	private request = 0;
	private changed?: (result: PublishedProjects | undefined, ids: readonly string[]) => void;
	get(id?: string): PublishedProject | undefined { return id && Object.hasOwn(this.items, id) ? this.items[id] : undefined; }
	status(id: string): 'listed' | 'unlisted' | 'unknown' {
		if (this.get(id)) { return 'listed'; }
		return this.verified.has(id) ? 'unlisted' : 'unknown';
	}
	update(ids: readonly string[], scope: string, read: PublishedReader | undefined, changed: (result: PublishedProjects | undefined, ids: readonly string[]) => void): void {
		this.changed = changed;
		const projects = [...new Set(ids)].sort();
		const key = JSON.stringify([scope, projects]);
		if (this.key === key && Date.now() < this.validUntil) { return; }
		const previous = this.key;
		this.key = key; this.validUntil = Date.now() + 30_000;
		const request = ++this.request;
		if (previous !== key) { this.items = {}; this.verified.clear(); }
		if (!read || !projects.length) { return; }
		void read(projects).catch(() => undefined).then(result => {
			if (request !== this.request) { return; }
			this.items = result ?? {};
			this.verified = new Set(result ? projects : []);
			this.changed?.(result, projects);
		});
	}
}
