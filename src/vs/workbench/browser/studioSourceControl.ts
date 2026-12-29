/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IDisposable } from '../../base/common/lifecycle.js';
import type { URI } from '../../base/common/uri.js';
import type { IInstantiationService } from '../../platform/instantiation/common/instantiation.js';

export interface StudioSourceControl extends IDisposable {
	setVisible(visible: boolean): void;
}

export interface StudioSourceControlTarget {
	readonly t: (english: string, chinese: string) => string;
	readonly folder?: URI;
	readonly draftFolders?: readonly URI[];
	readonly repository: string;
	readonly changed: () => void;
}

type Factory = (parent: HTMLElement, target: StudioSourceControlTarget, services: IInstantiationService) => StudioSourceControl;

/** The SCM contribution installs its native view without loading SCM from the launchpad. */
export let createStudioSourceControl: Factory | undefined;
export function registerStudioSourceControl(factory: Factory): void {
	createStudioSourceControl = factory;
}
