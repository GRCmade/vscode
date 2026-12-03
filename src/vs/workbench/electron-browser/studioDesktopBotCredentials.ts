/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { Event } from '../../base/common/event.js';
import { getNLSLanguage } from '../../nls.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import { IWorkspaceTrustManagementService } from '../../platform/workspace/common/workspaceTrust.js';
import { IWorkbenchLayoutService } from '../services/layout/browser/layoutService.js';
import { showStudioCredentialDialog, type CredentialManagerResult } from '../browser/studioBotCredentialDialog.js';
import { sealStudioCredential } from '../browser/studioWebBotCredentialVault.js';
import { takeStudioCredentialOutlet } from '../browser/studioBotDialog.js';

export class StudioDesktopBotCredentials extends Disposable {
	private readonly current = this._register(new MutableDisposable<{ id: string; dispose(): void }>());

	constructor(@IWorkbenchLayoutService layout: IWorkbenchLayoutService, @ICommandService commands: ICommandService, @IWorkspaceTrustManagementService trust: IWorkspaceTrustManagementService) {
		super();
		this._register(Event.any(trust.onDidChangeTrust, trust.onDidChangeTrustedFolders)(() => this.current.clear()));
		this._register(CommandsRegistry.registerCommand('studio.internalDismissDesktopBotCredentials', (_a, id: string) => {
			if (this.current.value?.id === id) { this.current.clear(); }
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalShowDesktopBotCredentials', async (_a, id: string) => {
			if (typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id) || this.current.value || !trust.isWorkspaceTrusted()) { return false; }
			const store = new DisposableStore(); this.current.value = { id, dispose: () => store.dispose() };
			const close = () => { if (this.current.value?.id === id) { this.current.clear(); } };
			const invoke = <T>(action: object) => commands.executeCommand<T>('studio.internalDesktopBotCredentialAction', id, action);
			try {
				const session = await invoke<{ name: string; publicKey: JsonWebKey; outlet?: string } | undefined>({ action: 'open' });
				if (!session || store.isDisposed || !trust.isWorkspaceTrusted()) { return false; }
				const outlet = session.outlet ? takeStudioCredentialOutlet(session.outlet) : undefined;
				if (session.outlet && !outlet) { return false; }
				return await new Promise<boolean>(resolve => {
					store.add(toDisposable(() => resolve(true)));
					showStudioCredentialDialog({ container: layout.mainContainer, name: session.name, store, close, outlet,
						t: (en, zh) => getNLSLanguage()?.startsWith('zh') ? zh : en,
						prepare: async slot => (await invoke<{ status: string } | undefined>({ action: 'prepare', ...slot }))?.status === 'ready',
						apply: async action => {
							if (!('value' in action)) { return invoke<CredentialManagerResult>(action); }
							const { name, kind } = action;
							const envelope = await sealStudioCredential(new TextEncoder().encode(action.value), session.publicKey, JSON.stringify([id, action.action, kind, name]));
							if (store.isDisposed) { return; }
							if (envelope.status !== 'sealed') { return { status: 'too-large' }; }
							return invoke<CredentialManagerResult>({ action: action.action, name, kind, envelope });
						} });
				});
			} finally { close(); }
		}));
	}
}
