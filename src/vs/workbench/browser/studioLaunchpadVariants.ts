/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { groupByMap } from '../../base/common/collections.js';
import { shorten } from '../../base/common/labels.js';
import { basename } from '../../base/common/path.js';
import type { LaunchpadProject } from './studioLaunchpadCards.js';
import type { LaunchpadLabel } from './studioLaunchpadPicker.js';

export interface LibraryVariant {
	edition: string;
	version?: string;
	location: string;
}

function variantEdition(project: LaunchpadProject, t: LaunchpadLabel): string {
	switch (project.distribution) {
		case 'source': return t('Source', '源码');
		case 'release': return t('Release', '发行版');
		case 'download': return t('Downloaded source', '已下载源码');
		default: return project.kind === 'workspace' ? t('Workspace', '工作区') : project.projectType ? t('Project', '项目') : t('Folder', '文件夹');
	}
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
				const version = project.version?.trim();
				variants.set(project.uri, { edition: variantEdition(project, t), version: version && (/^\d/.test(version) ? `v${version}` : version), location: labels[index] });
			});
		}
	}
	return variants;
}
