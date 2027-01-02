/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../base/common/event.js';
import type { IDisposable } from '../../base/common/lifecycle.js';
import type { URI } from '../../base/common/uri.js';
import type { IInstantiationService } from '../../platform/instantiation/common/instantiation.js';

export type StudioGitMode = 'scm' | 'graph';

export interface StudioSourceControl extends IDisposable {
	setVisible(visible: boolean, mode?: StudioGitMode): void;
}

export interface StudioSourceControlTarget {
	readonly t: (english: string, chinese: string) => string;
	readonly folder?: URI;
	readonly draftFolders?: readonly URI[];
	readonly repository: string;
	readonly changed: () => void;
}

export interface StudioGitLocation extends Pick<StudioSourceControlTarget, 'folder' | 'draftFolders' | 'repository'> {
	readonly changed?: () => void;
}
export type StudioGitSource = StudioFolderGit | StudioGitLocation;

type StatusBarFactory = (host: HTMLElement, source: StudioGitLocation, services: IInstantiationService, t: StudioSourceControlTarget['t']) => IDisposable;
export let createStudioGitStatusBar: StatusBarFactory | undefined;
export function registerStudioGitStatusBar(factory: StatusBarFactory): void {
	createStudioGitStatusBar = factory;
}

export interface FolderGitStatus {
	readonly branch: string;
	readonly changed: number;
	readonly ahead?: number;
	readonly behind?: number;
}

export interface StudioFolderGit extends StudioSourceControl {
	readonly onDidChange: Event<void>;
	readonly status: FolderGitStatus | undefined;
	hasChange(resource: URI): boolean;
	openChange(resource: URI): Promise<void>;
	refresh(): void;
	mountStatusBar(host: HTMLElement, t: StudioSourceControlTarget['t']): IDisposable;
	createPane(parent: HTMLElement, t: StudioSourceControlTarget['t']): StudioSourceControl;
}

type FolderFactory = (folder: URI, services: IInstantiationService) => StudioFolderGit;
export let createStudioFolderGit: FolderFactory | undefined;
export function registerStudioFolderGit(factory: FolderFactory): void {
	createStudioFolderGit = factory;
}

type Factory = (parent: HTMLElement, target: StudioSourceControlTarget, services: IInstantiationService) => StudioSourceControl;

/** The SCM contribution installs its native view without loading SCM from the launchpad. */
export let createStudioSourceControl: Factory | undefined;
export function registerStudioSourceControl(factory: Factory): void {
	createStudioSourceControl = factory;
}
