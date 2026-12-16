/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createRequire } from 'node:module';
import { join } from '../../../base/common/path.js';

/** Configures the macOS main process to use the login keychain only without user interaction. */
export function disableStudioKeychainUserInteraction(resourcesPath: string): boolean {
	try {
		const addon = createRequire(import.meta.url)(join(resourcesPath, 'studio-macos.node')) as { disableKeychainUserInteraction(): boolean };
		return addon.disableKeychainUserInteraction() === true;
	} catch {
		// An unavailable policy also disables direct Safe Storage access.
		return false;
	}
}
