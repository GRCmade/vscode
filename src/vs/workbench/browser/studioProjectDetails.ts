/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $ } from '../../base/browser/dom.js';
import { Emitter } from '../../base/common/event.js';
import { CommandsRegistry, type ICommandService } from '../../platform/commands/common/commands.js';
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

/** History belongs to the exact workspace URI, not its parent folder or source Bot. */
export function projectHistoryFields(recent: { lastOpened: number; pinnedAt?: number } | undefined) {
	return { lastOpened: recent && recent.lastOpened > 0 ? recent.lastOpened : undefined, pinnedAt: recent?.pinnedAt };
}

export function hasProjectRuntimeDependencies(project: Pick<StudioProjectDetails, 'projectType' | 'managed' | 'missing'>): boolean {
	return !!project.projectType && (!project.missing || !!project.managed);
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

type StoreUpgradePhase = 'downloading' | 'ready' | 'confirming' | 'installing';
interface StoreUpgradeStatus { phase: StoreUpgradePhase; version?: string }
const storeUpgradeStates = new Map<string, StoreUpgradeStatus>();
const storeUpgradeChanged = new Emitter<string>();
export const onDidChangeStoreUpgrade = storeUpgradeChanged.event;

/** Only the confirmed replacement retires the old project runtime. */
export function storeInstallation(uri: string): StoreUpgradeStatus | undefined {
	const status = storeUpgradeStates.get(uri);
	return status?.phase === 'installing' ? status : undefined;
}

CommandsRegistry.registerCommand('studio.internalStoreProjectUpgradeChanged', (_accessor, uri: string, status: StoreUpgradeStatus | null) => {
	if (typeof uri !== 'string' || !uri.startsWith('file:')) { return; }
	if (status === null) { storeUpgradeStates.delete(uri); }
	else if (['downloading', 'ready', 'confirming', 'installing'].includes(status?.phase)) { storeUpgradeStates.set(uri, status); }
	else { return; }
	storeUpgradeChanged.fire(uri);
});

/** A keyboard-accessible Store upgrade action shared by the workbench and both detail views. */
export function storeUpgradeControl(t: StudioLabel, uri: string, install: (ready: boolean) => Promise<unknown>) {
	const action = $('span.studio-project-store-upgrade', { hidden: true });
	const versionLabel = $('span.studio-project-store-upgrade-version');
	const statusLabel = $('span.studio-project-store-upgrade-status', { role: 'status' });
	const glyph = $('span.codicon.codicon-cloud-download', { 'aria-hidden': 'true' });
	const buttonLabel = $('span');
	const trigger = $('span.studio-project-store-upgrade-icon', { role: 'button', tabindex: 0 }, glyph, buttonLabel, versionLabel);
	action.append(trigger, statusLabel);
	trigger.dataset.key = 'store-upgrade:' + uri;
	let version: string | undefined;
	let starting = false;
	let confirming = false;
	let ready = false;
	const render = () => {
		const status = storeUpgradeStates.get(uri);
		const targetVersion = status?.version ?? version;
		const phase = confirming && status?.phase === 'ready' ? 'confirming' : status?.phase ?? (starting ? 'downloading' : undefined);
		action.hidden = !targetVersion;
		if (!targetVersion) { return; }
		const label = t(`Update to ${targetVersion}`, `更新到 ${targetVersion}`);
		const feedback = phase === 'downloading' ? t('Downloading update…', '正在下载更新…')
			: phase === 'ready' ? t('Download complete', '下载完成')
				: phase === 'confirming' ? t('Waiting for confirmation…', '等待安装确认…')
					: phase === 'installing' ? t('Installing update…', '正在安装更新…') : '';
		ready = phase === 'ready';
		const busy = !!phase && !ready;
		const name = ready ? t(`Install ${targetVersion}`, `安装 ${targetVersion}`) : feedback || label;
		const icon = busy ? 'loading' : ready ? 'package' : 'cloud-download';
		if (!glyph.classList.contains('codicon-' + icon)) { glyph.className = 'codicon codicon-' + icon; }
		versionLabel.textContent = busy ? '' : ' v' + targetVersion;
		if (statusLabel.textContent !== feedback) { statusLabel.textContent = feedback; }
		buttonLabel.textContent = ready ? t('Install', '安装') : feedback || t('Update', '更新');
		trigger.title = name;
		trigger.setAttribute('aria-label', name);
		trigger.setAttribute('aria-disabled', String(busy));
		trigger.setAttribute('aria-busy', String(busy));
	};
	const subscription = storeUpgradeChanged.event(changedUri => { if (uri === changedUri) { render(); } });
	const activate = async () => {
		if (action.hidden || trigger.getAttribute('aria-disabled') === 'true') { return; }
		const installNow = ready;
		if (installNow) { confirming = true; }
		else { starting = true; }
		render();
		try { if (await install(installNow) === true) { version = undefined; } } catch { /* The host reports installation failures. */ }
		finally {
			if (installNow) { confirming = false; }
			else { starting = false; }
			render();
		}
	};
	trigger.onclick = () => { void activate(); };
	trigger.onkeydown = event => {
		if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.isComposing || event.key !== 'Enter' && event.key !== ' ') { return; }
		event.preventDefault();
		if (!event.repeat) { void activate(); }
	};
	return {
		element: action,
		update(nextVersion?: string) { version = nextVersion; render(); },
		dispose: () => subscription.dispose(),
	};
}

interface ProjectDetailsOptions {
	versionAction?: HTMLElement;
	actions: readonly HTMLElement[];
	secondaryActions?: HTMLElement;
	openEntry?(entryId: string): void;
	entryAction?(entry: ProjectDetailsEntry): HTMLElement | undefined;
	defaultEntry?: ProjectDetailsEntry;
	currentWindow?: boolean;
	extraFacts?: [label: string, value: string | undefined][];
	usage?: HTMLElement;
	runtimeDependencies?: HTMLElement;
}

/** Native surfaces add window state and their own actions to the shared details view. */
export function projectDetails(p: StudioProjectDetails, t: StudioLabel, options: ProjectDetailsOptions): HTMLElement {
	const versionAction = p.version && options.versionAction;
	const detail = renderProjectDetails(document, { ...p, version: versionAction ? undefined : p.version, avatarUrl: projectAvatarSource(p.avatarUrl, p.projectType) },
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
	return renderProjectEntryList(document, entries, t);
}
