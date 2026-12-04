/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '../../../base/common/uri.js';

/** A website can identify a published version. The Studio account supplies the server and credentials. */
export function parseStudioStoreImport(uri: URI, protocol: string): { entryId: string; version: string } | undefined {
	if (uri.scheme !== protocol || uri.authority !== 'store' || uri.query || uri.fragment) { return undefined; }
	const match = /^\/import\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/(\d+\.\d+\.\d+)$/i.exec(uri.path);
	return match && match[2].length <= 64 ? { entryId: match[1], version: match[2] } : undefined;
}
