/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IStudioStartService } from './studioStart.js';

export class StudioStartInput extends EditorInput {
	static readonly ID = 'studio.start';
	override get typeId(): string { return StudioStartInput.ID; }
	get resource(): URI { return URI.from({ scheme: 'studio-start', path: '/start' }); }
	constructor(@IStudioStartService private readonly start: IStudioStartService) {
		super();
		let label = this.getName();
		this._register(start.onDidChange(() => {
			const next = this.getName();
			if (next !== label) { label = next; this._onDidChangeLabel.fire(); }
		}));
	}
	override getName(): string { return this.start.state?.labels.overview ?? 'SteamHarness'; }
	override matches(other: EditorInput | IUntypedEditorInput): boolean { return other instanceof StudioStartInput || super.matches(other); }
}
