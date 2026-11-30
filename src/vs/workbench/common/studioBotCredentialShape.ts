/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const fieldName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const reserved = new Set(['__proto__', 'constructor', 'prototype']);
export type StudioCredentialStructure = { format: 'hidden' } | {
	format: 'object'; fields: { name: string; type: 'null' | 'array' | 'object' | 'string' | 'number' | 'boolean' }[]; partial?: true;
};
export type WebBotCredentialKind = 'api-key' | 'password' | 'ssh-private-key' | 'structured';
export interface WebBotCredentialSlot { name: string; kind: WebBotCredentialKind }
export interface WebBotCredentialCapture extends WebBotCredentialSlot { fields?: readonly string[]; replace?: true }
export type WebBotCredentialRequest = { action: 'capture'; slot: WebBotCredentialCapture } | { action: 'list' }
	| { action: 'read'; slot: { name: string; kind: WebBotCredentialKind | 'access-key-pair' }; publicKey: JsonWebKey };
export type WebBotCredentialAccess = { prefix: string; label: string; request: WebBotCredentialRequest };
export type WebBotCredentialReceipt = 'declined' | 'changed' | { status: 'saved' | 'existing'; structure: StudioCredentialStructure };

/** Only top-level names and types can leave the vault; a name can itself repeat a secret. */
export function describeStudioCredentialShape(value: string): StudioCredentialStructure {
	if (new TextEncoder().encode(value).length > 65_536) { return { format: 'hidden' }; }
	let object: unknown;
	try { object = JSON.parse(value); }
	catch { return { format: 'hidden' }; }
	if (!object || typeof object !== 'object' || Array.isArray(object)) { return { format: 'hidden' }; }
	const entries = Object.entries(object as Record<string, unknown>);
	const candidates = entries.filter(([name]) => fieldName.test(name) && !reserved.has(name)).slice(0, 16);
	const names = new Set(candidates.map(([name]) => name));
	// The paste is size-bounded, but its nesting depth may exceed the call stack.
	const pending: unknown[] = [object];
	while (pending.length && names.size) {
		const item = pending.pop();
		if (item && typeof item === 'object') {
			for (const child of Object.values(item)) { pending.push(child); }
		} else {
			const text = String(item).trim();
			if (text && text.length <= 64) {
				for (const name of names) {
					if (name === text || text.length >= 4 && name.includes(text)) { names.delete(name); }
				}
			}
		}
	}
	if (!names.size) { return { format: 'hidden' }; }
	const fields = candidates.filter(([name]) => names.has(name)).map(([name, field]) => ({ name,
		type: (field === null ? 'null' : Array.isArray(field) ? 'array' : typeof field) as Extract<StudioCredentialStructure, { format: 'object' }>['fields'][number]['type'] }));
	return { format: 'object', fields, ...(fields.length < entries.length && { partial: true }) };
}
