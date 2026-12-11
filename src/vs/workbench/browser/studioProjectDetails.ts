/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $ } from '../../base/browser/dom.js';
import type { ICommandService } from '../../platform/commands/common/commands.js';
import { studioProjectCardIcon, studioProjectIcon } from '../common/studioProjectIcons.js';
import { picture, type StudioLabel } from './studioUiElements.js';
import { projectDetailMark, renderProjectDetails, renderProjectEntryList, type ProjectDetailsData, type ProjectDetailsEntry, type ProjectRuntimeDependency } from './studioProjectDetailsView.js';
import './media/studioProjectDetailsView.css';
import './media/studioProjectDetails.css';

export { edition, typeLabel } from './studioProjectDetailsView.js';

export interface StudioProjectEntry extends ProjectDetailsEntry {
	entryId: string;
}

export interface StudioProjectDetails extends ProjectDetailsData {
	path: string;
	entries?: readonly StudioProjectEntry[];
}

export type StudioRuntimeDependencyReader = (project: { uri: string; projectId?: string; managed?: boolean }) => Promise<readonly ProjectRuntimeDependency[] | undefined>;

export function projectRuntimeDependencyReader(commands: ICommandService, hostUri: (uri: string) => string | undefined = uri => uri): StudioRuntimeDependencyReader {
	return async project => {
		const uri = hostUri(project.uri);
		return uri && uri.startsWith('file:') ? commands.executeCommand('studio.internalProjectRuntimeDependencies', uri, project.projectId, project.managed === true) : undefined;
	};
}

export function glyph(p: StudioProjectDetails): string {
	return studioProjectIcon(p.projectType) ?? (p.kind === 'workspace' ? 'project' : p.distribution ? 'package' : 'folder');
}

export function projectMark(p: StudioProjectDetails): HTMLElement {
	return projectDetailMark(document, projectAvatarSource(p.avatarUrl, p.projectType), glyph(p));
}

export function projectTypeMark(type: string | undefined, fallback: HTMLElement): HTMLElement {
	const source = studioProjectCardIcon(type);
	return source ? picture(source) : fallback;
}

export function projectAvatarSource(url: string | undefined, type: string | undefined): string | undefined {
	return url?.startsWith('data:image/') ? url : studioProjectCardIcon(type);
}

function withEntryAvatars(entries: readonly ProjectDetailsEntry[]): ProjectDetailsEntry[] {
	return entries.map(entry => ({ ...entry, avatarUrl: projectAvatarSource(entry.avatarUrl, entry.type) }));
}

/** A compact, keyboard-accessible Store upgrade action shared by both detail views. */
export function storeUpgradeControl(t: StudioLabel, uri: string, install: () => Promise<unknown>) {
	const action = $('span.studio-project-store-upgrade', { hidden: true });
	const versionLabel = $('span.studio-project-store-upgrade-version');
	const trigger = $('span.studio-project-store-upgrade-icon', { role: 'button', tabindex: 0 }, $('span.codicon.codicon-arrow-up', { 'aria-hidden': 'true' }));
	action.append(versionLabel, trigger);
	trigger.dataset.key = 'store-upgrade:' + uri;
	let busy = false;
	const activate = async () => {
		if (busy || action.hidden) { return; }
		busy = true;
		trigger.setAttribute('aria-disabled', 'true');
		trigger.setAttribute('aria-busy', 'true');
		try { await install(); } catch { /* The host reports an installation failure. */ }
		finally {
			busy = false;
			trigger.setAttribute('aria-disabled', 'false');
			trigger.removeAttribute('aria-busy');
		}
	};
	trigger.onclick = () => { void activate(); };
	trigger.onkeydown = event => {
		if (event.key !== 'Enter' && event.key !== ' ') { return; }
		event.preventDefault();
		if (!event.repeat) { void activate(); }
	};
	return {
		element: action,
		update(version?: string) {
			action.hidden = !version;
			if (!version) { return; }
			versionLabel.textContent = version;
			const label = t(`Upgrade to ${version}`, `升级到 ${version}`);
			trigger.title = label;
			trigger.setAttribute('aria-label', label);
		},
	};
}

interface ProjectDetailsOptions {
	versionAction?: HTMLElement;
	actions: readonly HTMLElement[];
	secondaryActions?: HTMLElement;
	openEntry?(entryId: string): void;
	currentWindow?: boolean;
	extraFacts?: [label: string, value: string | undefined][];
	usage?: HTMLElement;
	runtimeDependencies?: HTMLElement;
}

/** Native surfaces add window state and their own actions to the shared details view. */
export function projectDetails(p: StudioProjectDetails, t: StudioLabel, options: ProjectDetailsOptions): HTMLElement {
	const versionAction = p.version && options.versionAction;
	const detail = renderProjectDetails(document, { ...p, version: versionAction ? undefined : p.version, avatarUrl: projectAvatarSource(p.avatarUrl, p.projectType), entries: p.entries && withEntryAvatars(p.entries) },
		t, { ...options, fallbackIcon: glyph(p), showWindowStatus: true });
	if (versionAction) {
		const facts = detail.querySelector('.lp-detail-facts');
		const row = $('div', undefined, $('dt', undefined, t('Project version', '项目版本')),
			$('dd.studio-project-version-value', undefined, $('span', undefined, p.version!), versionAction));
		facts?.insertBefore(row, facts.querySelector('.lp-detail-location')?.parentElement ?? null);
	}
	return detail;
}

export function projectEntryList(entries: readonly ProjectDetailsEntry[], t: StudioLabel): HTMLElement {
	return renderProjectEntryList(document, withEntryAvatars(entries), t);
}
