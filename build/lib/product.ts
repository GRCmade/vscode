/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import baseProduct from '../../product.json' with { type: 'json' };
import type { IExtensionDefinition } from './builtInExtensions.ts';

type BuildProduct = Omit<typeof baseProduct, 'builtInExtensions'> & {
	builtInExtensions: IExtensionDefinition[];
	webBuiltInExtensions?: IExtensionDefinition[];
	darwinCredits?: string;
	win32VersionedUpdate?: boolean;
};

function readProduct(): BuildProduct {
	try {
		return JSON.parse(readFileSync(resolve(import.meta.dirname, '../../.build/studio/product.json'), 'utf8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
		return baseProduct;
	}
}

// Studio prepares this configuration without replacing the fork's tracked baseline.
export const product = readProduct();
