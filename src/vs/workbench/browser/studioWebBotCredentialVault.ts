/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeBase64, VSBuffer } from '../../base/common/buffer.js';
import type { ISecretStorageService } from '../../platform/secrets/common/secrets.js';
import { describeStudioCredentialShape, type WebBotCredentialCapture, type WebBotCredentialKind, type WebBotCredentialReceipt,
	type WebBotCredentialRequest, type WebBotCredentialSlot } from '../common/studioBotCredentialShape.js';
export type WebBotCredentialAction = { action: 'list' } | { action: 'add' | 'replace'; name: string; kind: WebBotCredentialKind; value: string } | { action: 'delete'; name: string; kind: WebBotCredentialKind };
type Result = { status: 'ok'; rows: WebBotCredentialSlot[] } | { status: 'invalid' | 'too-large' | 'existing' | 'missing' | 'unavailable' };

const namePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const prefixPattern = /^web-bot-credentials:v1:[a-f0-9]{64}:$/;
const isKind = (kind: string): kind is WebBotCredentialKind => kind === 'api-key' || kind === 'password' || kind === 'ssh-private-key' || kind === 'structured';
const maxBytes = 65_536;
type Authorize = () => Promise<string | undefined>;

async function withVaultLock<T>(secrets: Pick<ISecretStorageService, 'type' | 'keys'>, authorize: Authorize, signal: AbortSignal,
	run: (prefix: string, valid: () => Promise<boolean>) => Promise<T>): Promise<T | undefined> {
	if (secrets.type !== 'persisted' || !secrets.keys || !navigator.locks || signal.aborted) { return; }
	const prefix = await authorize();
	if (!prefix || !prefixPattern.test(prefix) || signal.aborted) { return; }
	const valid = async () => !signal.aborted && await authorize() === prefix && !signal.aborted;
	return navigator.locks.request(prefix, { signal }, async () => await valid() ? run(prefix, valid) : undefined);
}

async function savedValue(secrets: ISecretStorageService, key: string): Promise<string | undefined> {
	const value = await secrets.get(key);
	if (value === undefined && (await secrets.keys!()).includes(key)) { throw new Error('Cannot read the saved Bot credential.'); }
	return value;
}

export async function inspectWebBotCredential(secrets: ISecretStorageService, authorize: Authorize, signal: AbortSignal, slot: WebBotCredentialRequestSlot) {
	if (!namePattern.test(slot.name) || !isKind(slot.kind) && slot.kind !== 'access-key-pair') { return; }
	return withVaultLock(secrets, authorize, signal, async (prefix, valid) => {
		const value = await savedValue(secrets, `${prefix}${slot.kind}:${slot.name}`);
		return await valid() ? { value } : undefined;
	});
}
type WebBotCredentialRequestSlot = Extract<WebBotCredentialRequest, { action: 'read' }>['slot'];

export function webBotCredentialReceipt(status: 'saved' | 'existing', slot: WebBotCredentialSlot, value: string): WebBotCredentialReceipt {
	return { status, structure: slot.kind === 'structured' ? describeStudioCredentialShape(value) : { format: 'hidden' } };
}

export async function captureWebBotCredential(secrets: ISecretStorageService, authorize: Authorize, signal: AbortSignal,
	slot: WebBotCredentialCapture, before: string | undefined, value: string) {
	if (new TextEncoder().encode(value).length > maxBytes) { return 'too-large' as const; }
	return withVaultLock(secrets, authorize, signal, async (prefix, valid) => {
		const key = `${prefix}${slot.kind}:${slot.name}`;
		const current = await savedValue(secrets, key);
		if (!await valid()) { return; }
		if (slot.replace && (current !== before || current === undefined)) { return 'changed' as const; }
		if (!slot.replace && current !== undefined) { return webBotCredentialReceipt('existing', slot, current); }
		await secrets.set(key, value);
		return webBotCredentialReceipt('saved', slot, value);
	});
}

/** Only the trusted Node host can open the one-use envelope, even with RPC tracing enabled. */
export async function readWebBotCredential(secrets: ISecretStorageService, authorize: Authorize,
	signal: AbortSignal, request: Extract<WebBotCredentialRequest, { action: 'read' }>, id: string) {
	const found = await inspectWebBotCredential(secrets, authorize, signal, request.slot);
	if (!found) { return; }
	if (found.value === undefined) { return { status: 'missing' as const }; }
	const text = new TextEncoder().encode(found.value);
	const sealed = await sealStudioCredential(text, request.publicKey, id);
	return signal.aborted || !await authorize() || signal.aborted ? undefined : sealed;
}

/** Only ciphertext crosses a command boundary; bind each envelope to its intended request. */
export async function sealStudioCredential(text: Uint8Array<ArrayBuffer>, publicKey: JsonWebKey, id: string) {
	try {
		if (text.length > maxBytes) { return { status: 'invalid' as const }; }
		const nonce = new TextEncoder().encode(id);
		const wrappingKey = await crypto.subtle.importKey('jwk', publicKey, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['wrapKey']);
		const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const [data, wrapped] = await Promise.all([
			crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: nonce }, key, text),
			crypto.subtle.wrapKey('raw', key, wrappingKey, { name: 'RSA-OAEP', label: nonce }),
		]);
		const encode = (value: Uint8Array) => encodeBase64(VSBuffer.wrap(value));
		return { status: 'sealed' as const, iv: encode(iv), key: encode(new Uint8Array(wrapped)), data: encode(new Uint8Array(data)) };
	} finally { text.fill(0); }
}

/** Only metadata goes to the extension host. The write and cross-tab lock stay in the trusted browser workbench. */
export async function applyWebBotCredentialAction(secrets: Pick<ISecretStorageService, 'type' | 'keys' | 'set' | 'delete'>,
	authorize: () => Promise<string | undefined>, signal: AbortSignal, action: WebBotCredentialAction): Promise<Result> {
	return await withVaultLock(secrets, authorize, signal, async (prefix, valid): Promise<Result> => {
		const keys = new Set(await secrets.keys!());
		if (!await valid()) { return { status: 'unavailable' }; }
		if (action.action !== 'list') {
			const { name, kind } = action;
			if (!namePattern.test(name) || !isKind(kind)) { return { status: 'invalid' }; }
			const key = `${prefix}${kind}:${name}`;
			if (action.action === 'delete') {
				await secrets.delete(key); keys.delete(key);
			} else {
				if (new TextEncoder().encode(action.value).length > maxBytes) { return { status: 'too-large' }; }
				if (keys.has(key) && action.action === 'add') { return { status: 'existing' }; }
				if (!keys.has(key) && action.action === 'replace') { return { status: 'missing' }; }
				await secrets.set(key, action.value); keys.add(key);
			}
		}
		if (signal.aborted) { return { status: 'unavailable' }; }
		const rows: WebBotCredentialSlot[] = [];
		for (const key of keys) {
			if (!key.startsWith(prefix)) { continue; }
			const [kind, name, extra] = key.slice(prefix.length).split(':');
			if (extra === undefined && namePattern.test(name) && isKind(kind)) { rows.push({ name, kind }); }
		}
		return { status: 'ok', rows: rows.sort((a, b) => a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind)) };
	}) ?? { status: 'unavailable' };
}
