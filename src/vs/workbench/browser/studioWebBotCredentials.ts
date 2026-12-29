/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../base/browser/window.js';
import { Event } from '../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { Schemas } from '../../base/common/network.js';
import { URI } from '../../base/common/uri.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import { ISecretStorageService } from '../../platform/secrets/common/secrets.js';
import { IWorkspaceTrustEnablementService, IWorkspaceTrustManagementService, IWorkspaceTrustRequestService } from '../../platform/workspace/common/workspaceTrust.js';
import { getNLSLanguage } from '../../nls.js';
import type { WebBotCredentialAccess, WebBotCredentialCapture, WebBotCredentialReceipt } from '../common/studioBotCredentialShape.js';
import { IWorkbenchLayoutService } from '../services/layout/browser/layoutService.js';
import { type LaunchpadLabel } from './studioLaunchpadPicker.js';
import { showStudioCredentialDialog } from './studioBotCredentialDialog.js';
import { takeStudioCredentialOutlet } from './studioBotDialog.js';
import { applyWebBotCredentialAction, captureWebBotCredential, inspectWebBotCredential, readWebBotCredential, webBotCredentialReceipt,
	type WebBotCredentialAction } from './studioWebBotCredentialVault.js';

interface CaptureDialog {
	slot: WebBotCredentialCapture;
	before: string | undefined;
	authorize(): Promise<string | undefined>;
	finish(result: WebBotCredentialReceipt | 'unavailable'): void;
}

export class StudioWebBotCredentials extends Disposable {

	private readonly current = this._register(new MutableDisposable<{ id: string; dispose(): void }>());
	private readonly requests = new Map<string, AbortController>();
	private leaseKey: Promise<string | undefined> | undefined;
	private readonly t: LaunchpadLabel = (en, zh) => getNLSLanguage()?.startsWith('zh') ? zh : en;

	constructor(
		authority: string,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@ICommandService private readonly commands: ICommandService,
		@IWorkspaceTrustManagementService trust: IWorkspaceTrustManagementService,
		@IWorkspaceTrustEnablementService enablement: IWorkspaceTrustEnablementService,
		@ISecretStorageService private readonly secrets: ISecretStorageService,
	) {
		super();
		this._register(CommandsRegistry.registerCommand('studio.internalCanPersistWebBotCredentials', async () => {
			await trust.workspaceTrustInitialized;
			return trust.isWorkspaceTrusted() && this.secrets.type === 'persisted' && typeof this.secrets.keys === 'function' && !!navigator.locks;
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalWebBotCredentialLeaseKey', () => this.leaseKey ??= this.claimLeaseKey()));
		this._register(CommandsRegistry.registerCommand('studio.internalIsWebBotFolderTrusted', async (accessor, resource: string, interactive?: boolean) => {
			const uri = URI.parse(resource);
			if (uri.scheme !== Schemas.file || uri.authority || uri.query || uri.fragment) { return false; }
			const request = interactive === true ? accessor.get(IWorkspaceTrustRequestService) : undefined;
			const folder = uri.with({ scheme: Schemas.vscodeRemote, authority });
			await trust.workspaceTrustInitialized;
			return !enablement.isWorkspaceTrustEnabled() || (await trust.getUriTrustInfo(folder)).trusted ||
				await request?.requestResourcesTrust({ uri: folder }) === true;
		}));
		this._register(CommandsRegistry.registerCommand('studio.internalShowWebBotCredentials', (_accessor, id: string, name: string, outlet?: string) => this.show(id, name, undefined, outlet)));
		this._register(CommandsRegistry.registerCommand('studio.internalRunWebBotCredential', (_accessor, id: string) => this.run(id)));
		this._register(CommandsRegistry.registerCommand('studio.internalDismissWebBotCredentials', (_accessor, id: string) => {
			this.requests.get(id)?.abort();
			if (this.current.value?.id === id) { this.current.clear(); }
		}));
		const revoke = () => {
			for (const controller of this.requests.values()) { controller.abort(); }
			this.current.clear();
		};
		this._register(Event.any(trust.onDidChangeTrust, trust.onDidChangeTrustedFolders)(revoke));
		this._register(toDisposable(revoke));
	}

	private async claimLeaseKey(): Promise<string | undefined> {
		if (!mainWindow.navigator.locks || !mainWindow.crypto.subtle) { return; }
		const storageKey = 'steamharness.bot-credential-lease';
		const lifetime = this._register(new DisposableStore());
		try {
			const prior = mainWindow.sessionStorage.getItem(storageKey);
			const random = () => Array.from(mainWindow.crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
			let key = prior && /^[a-f\d]{64}$/.test(prior) ? prior : random();
			const claim = (key: string) => new Promise<boolean>(resolve => {
				void mainWindow.navigator.locks.request(`${storageKey}:${key}`, { ifAvailable: true }, lock => {
					if (!lock || lifetime.isDisposed) { resolve(false); return; }
					return new Promise<void>(release => {
						lifetime.add(toDisposable(release));
						resolve(true);
					});
				}).catch(() => resolve(false));
			});
			if (!await claim(key)) {
				// A duplicated tab can inherit sessionStorage, but not ownership of the original window's requests.
				key = random();
				if (!await claim(key)) { lifetime.dispose(); return; }
			}
			mainWindow.sessionStorage.setItem(storageKey, key);
			return key;
		} catch { lifetime.dispose(); return undefined; }
	}

	private async run(id: string) {
		if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id) || this.requests.has(id) || this.requests.size >= 8) { return; }
		const controller = new AbortController();
		const { signal } = controller;
		this.requests.set(id, controller);
		const access = () => this.commands.executeCommand<WebBotCredentialAccess | undefined>('studio.internalWebBotCredentialAccess', id);
		try {
			const active = await access();
			if (!active || signal.aborted) { return; }
			const { request, label, prefix } = active;
			const authorize = async () => !signal.aborted && (await access())?.prefix === prefix ? prefix : undefined;
			if (request.action === 'list') {
				return await applyWebBotCredentialAction(this.secrets, authorize, signal, request);
			}
			if (request.action === 'read') {
				return await readWebBotCredential(this.secrets, authorize, signal, request, id);
			}
			const { slot } = request;
			const before = await inspectWebBotCredential(this.secrets, authorize, signal, slot);
			if (!before || signal.aborted) { return; }
			if (!slot.replace && before.value !== undefined) { return webBotCredentialReceipt('existing', slot, before.value); }
			if (slot.replace && before.value === undefined) { return 'changed'; }
			if (this.current.value) { return 'busy'; }
			return await new Promise<WebBotCredentialReceipt | 'unavailable'>(resolve => {
				if (!this.show(id, label, { slot, before: before.value, authorize, finish: resolve })) { resolve('unavailable'); }
			});
		} catch { return 'unavailable'; }
		finally { this.requests.delete(id); }
	}

	private show(id: string, name: string, capture?: CaptureDialog, outletKey?: string): boolean {
		if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id) || typeof name !== 'string' || name.length > 1024) { return false; }
		const outlet = outletKey ? takeStudioCredentialOutlet(outletKey) : undefined;
		if (outletKey && !outlet) { return false; }
		this.current.clear();
		const store = new DisposableStore();
		this.current.value = { id, dispose: () => store.dispose() };
		const controller = new AbortController();
		store.add(toDisposable(() => controller.abort()));
		const close = () => { if (this.current.value?.id === id) { this.current.clear(); } };
		store.add(toDisposable(() => {
			capture?.finish('declined');
			if (!capture) { void this.commands.executeCommand('studio.internalCloseWebBotCredentials', id).catch(() => undefined); }
		}));
		showStudioCredentialDialog({ container: this.layout.mainContainer, name, t: this.t, store, close, outlet, capture: capture?.slot, apply: async action => {
			if (action.action !== 'list' && action.kind === 'access-key-pair') { return { status: 'invalid' }; }
			if (capture && 'value' in action) {
				const receipt = await captureWebBotCredential(this.secrets, capture.authorize, controller.signal, capture.slot, capture.before, action.value);
				if (receipt === 'too-large') { return { status: 'too-large' }; }
				capture.finish(receipt ?? 'unavailable'); close(); return;
			}
			return applyWebBotCredentialAction(this.secrets, () => this.commands.executeCommand<string | undefined>('studio.internalWebBotCredentialScope', id), controller.signal, action as WebBotCredentialAction);
		} });
		return true;
	}
}
