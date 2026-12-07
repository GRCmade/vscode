/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { groupByMap } from '../../base/common/collections.js';
import { edition } from './studioProjectDetailsView.js';
import { shorten } from '../../base/common/labels.js';
import { basename } from '../../base/common/path.js';
import type { LaunchpadProject } from './studioLaunchpadCards.js';
import type { LaunchpadLabel } from './studioLaunchpadPicker.js';

export interface LibraryVariant {
	edition: string;
	version?: string;
	location: string;
}

export function displayVersion(version?: string): string | undefined {
	const value = version?.trim();
	return value && (/^\d/.test(value) ? `v${value}` : value);
}

/** Labels are shared across filters and pin sections. A matching name is a display group, while actions retain the individual URI. */
export function libraryVariants(projects: LaunchpadProject[], t: LaunchpadLabel): Map<string, LibraryVariant> {
	const variants = new Map<string, LibraryVariant>();
	for (const entries of groupByMap(projects, p => p.name).values()) {
		if (entries.length < 2) { continue; }
		const locations = entries.map(project => {
			const path = (project.path || project.uri).replaceAll('\\', '/');
			const snapshot = project.distribution === 'release' && /\/steamharness\/release\/snapshots\/([\da-f]{64})\/[^/]+\/?$/i.exec(path);
			const label = snapshot ? `${t('Snapshot', '快照')} ${snapshot[1].slice(0, 8)}` : basename(path) || path;
			return { project, path, label };
		});
		for (const peers of groupByMap(locations, entry => entry.label).values()) {
			const paths = peers.map(entry => entry.path);
			// Workspace aliases and remote hosts can share a display path. Their URIs are distinct.
			const labels = peers.length === 1 ? [peers[0].label] : shorten(new Set(paths).size === paths.length ? paths : peers.map(entry => entry.project.uri), '/');
			peers.forEach(({ project }, index) => {
				variants.set(project.uri, { edition: edition(project, t), version: displayVersion(project.version), location: labels[index] });
			});
		}
	}
	return variants;
}
