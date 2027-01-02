/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import { isUUID } from '../../base/common/uuid.js';
import { CommandsRegistry, ICommandService } from '../../platform/commands/common/commands.js';
import type { ProjectTransfer, TransferAction } from './studioLaunchpadTransfers.js';
import type { LaunchpadAccount, LaunchpadMenuAccount } from './studioLaunchpadProfile.js';

export function downloadScope(account: LaunchpadAccount | undefined): string | undefined {
	return account?.signedIn ? account.scopeKey : !account?.hasAccount ? account?.storeScopeKey : undefined;
}

function connect(scope: string): BroadcastChannel | undefined {
	// The originating editor owns the VSIX and authorization. Share only live
	// display data with the launchpad on the same origin and Store scope.
	try {
		return new BroadcastChannel('studio.previewTransfers.' + scope);
	} catch {
		return undefined;
	}
}

function isPreview(p: ProjectTransfer): boolean {
	return p?.source === 'preview' && (p.kind === 'install' || p.kind === 'update') && typeof p.scope === 'string' && !!p.scope
		&& (p.previousVersion === undefined || typeof p.previousVersion === 'string' && p.previousVersion.length <= 256)
		&& typeof p.id === 'string' && isUUID(p.id) && typeof p.title === 'string' && p.title.length <= 200
		&& typeof p.version === 'string' && p.version.length <= 256 && typeof p.controllable === 'boolean'
		&& (p.reason === undefined || typeof p.reason === 'string' && p.reason.length <= 300)
		&& Number.isSafeInteger(p.total) && p.total > 0 && Number.isSafeInteger(p.received) && p.received >= 0 && p.received <= p.total
		&& ['downloading', 'verifying', 'installing', 'cancelled', 'failed', 'complete'].includes(p.stage);
}

/** Project windows have no launchpad of their own. Keep controls in the original extension host. */
export class EditorPreviewTransfers extends Disposable {
	private channel?: BroadcastChannel;
	private scope?: string;
	private readonly tasks = new Map<string, ProjectTransfer>();

	constructor(@ICommandService private readonly commands: ICommandService) {
		super();
		this._register(CommandsRegistry.registerCommand('studio.internalProjectTransfer', (_accessor, progress: ProjectTransfer) => this.publish(progress)));
		this._register(commands.onDidExecuteCommand(({ commandId, args }) => {
			if (!this.scope || commandId !== 'studio.internalUpdateAccountMenuState') { return; }
			const account = args[0] as LaunchpadMenuAccount | undefined;
			if (account?.scopeKey !== this.scope && account?.storeScopeKey !== this.scope) { this.disconnect(); }
		}));
	}

	private publish(p: ProjectTransfer): boolean {
		if (!isPreview(p)) { return false; }
		if (this.scope !== p.scope) {
			if (p.stage !== 'downloading') { return false; }
			this.disconnect();
			const channel = this.channel = connect(p.scope);
			if (!channel) { return false; }
			this.scope = p.scope;
			channel.onmessage = ({ data }) => {
				if (this.channel !== channel) { return; }
				if (data?.action === 'sync') {
					for (const progress of this.tasks.values()) { channel.postMessage(progress); }
					return;
				}
				const task = this.tasks.get(data?.id);
				if (!task || !['cancel', 'retry', 'dismiss'].includes(data.action)) { return; }
				if (data.action === 'dismiss' && (task.stage === 'failed' || task.stage === 'cancelled')) { this.tasks.delete(task.id); }
				void this.commands.executeCommand('studio.internalControlPreviewTransfer', task.id, task.scope, data.action).catch(() => undefined);
			};
		}
		const { id, scope, title, version, previousVersion, kind, stage, controllable, received, total, reason } = p;
		const row: ProjectTransfer = { id, scope, title, version, previousVersion, kind, stage, controllable, received, total, reason, source: 'preview' };
		if (stage === 'complete' || (stage === 'cancelled' || stage === 'failed') && !controllable) {
			this.tasks.delete(id);
		} else {
			this.tasks.set(id, row);
		}
		this.channel?.postMessage(row);
		return true;
	}

	private disconnect(): void {
		for (const task of this.tasks.values()) {
			this.channel?.postMessage({ ...task, stage: task.stage === 'failed' ? 'failed' : 'cancelled', controllable: false });
		}
		this.tasks.clear();
		this.channel?.close();
		this.channel = undefined;
		this.scope = undefined;
	}

	override dispose(): void {
		this.disconnect();
		super.dispose();
	}
}

/** Launchpad-originated Store and Settings installs use the local command directly. */
export class LaunchpadPreviewTransfers extends Disposable {
	private channel?: BroadcastChannel;
	private scope?: string;
	private readonly remote = new Set<string>();

	constructor(private readonly update: (p: ProjectTransfer) => boolean, private readonly commands: ICommandService) {
		super();
	}

	setScope(scope: string | undefined): void {
		if (scope === this.scope) { return; }
		this.channel?.close();
		this.remote.clear();
		this.scope = scope;
		const channel = this.channel = scope ? connect(scope) : undefined;
		if (!channel) { return; }
		channel.onmessage = ({ data }) => {
			if (this.channel !== channel || !isPreview(data) || data.scope !== scope || !this.update(data)) { return; }
			if (data.stage === 'complete') { this.remote.delete(data.id); }
			else { this.remote.add(data.id); }
		};
		channel.postMessage({ action: 'sync' });
	}

	control(id: string, scope: string, action: TransferAction): Promise<unknown> | void {
		if (scope !== this.scope || !['cancel', 'retry', 'dismiss'].includes(action)) { return; }
		if (!this.remote.has(id)) { return this.commands.executeCommand('studio.internalControlPreviewTransfer', id, scope, action); }
		this.channel?.postMessage({ id, action });
		if (action === 'dismiss') { this.remote.delete(id); }
	}

	override dispose(): void {
		this.setScope(undefined);
		super.dispose();
	}
}
