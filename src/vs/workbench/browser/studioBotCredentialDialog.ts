/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import type { WebBotCredentialCapture, WebBotCredentialKind } from '../common/studioBotCredentialShape.js';
import { createStudioBotDialog, type StudioBotDialogOutlet } from './studioBotDialog.js';
import { button, element, type StudioLabel } from './studioUiElements.js';
import './media/studioWebBotCredentials.css';

export type CredentialManagerKind = WebBotCredentialKind | 'access-key-pair';
export interface CredentialManagerSlot { kind: CredentialManagerKind; name: string }
export type CredentialManagerAction = { action: 'list' } | ({ action: 'add' | 'replace'; value: string } & CredentialManagerSlot) | ({ action: 'delete' } & CredentialManagerSlot);
export type CredentialManagerResult = { status: 'ok'; rows: CredentialManagerSlot[] } | { status: 'invalid' | 'too-large' | 'existing' | 'missing' | 'changed' | 'unavailable' };

export function showStudioCredentialDialog(options: {
	container: HTMLElement; name: string; t: StudioLabel; store: DisposableStore; close(): void; capture?: WebBotCredentialCapture; outlet?: StudioBotDialogOutlet;
	prepare?(slot: CredentialManagerSlot): Promise<boolean>;
	apply(action: CredentialManagerAction): Promise<CredentialManagerResult | undefined>;
}) {
	const { container, name, t, store, close, capture, outlet } = options;
	const origin = container.ownerDocument.activeElement;
	const title = capture ? capture.replace ? t('Replace credential', '替换凭据') : t('Save credential', '保存凭据') : t('Credential management', '凭据管理');
	const frame = outlet ? undefined : createStudioBotDialog(title, name, 'key', 'credentials', close, t);
	const dialog = frame?.dialog ?? outlet!.surface.closest('dialog')!;
	const body = frame?.body ?? element('div');
	dialog.classList.add('studio-web-bot-credentials');
	const status = element('p', 'studio-credentials-status'); status.setAttribute('role', 'status');
	const panel = element('div'); body.classList.add('studio-credentials-content'); body.append(status, panel);
	if (frame) { store.add(addDisposableListener(dialog, 'close', close)); }
	else { outlet!.lifetime.add(toDisposable(close)); }
	store.add(toDisposable(() => {
		const field = dialog.querySelector<HTMLInputElement>('input:is([type=password], [type=file])');
		if (field) { field.value = ''; }
		if (outlet) { body.remove(); outlet.close(); }
		else {
			dialog.close(); dialog.remove();
			if (origin instanceof HTMLElement && origin.isConnected) { origin.focus({ preventScroll: true }); }
		}
	}));
	if (frame) { container.append(dialog); dialog.showModal(); frame.dismiss.focus({ preventScroll: true }); }
	else { outlet!.surface.append(body); outlet!.ready(); }
	let rows: CredentialManagerSlot[] = [];
	const labels: Record<CredentialManagerKind, string> = {
		'api-key': t('API key or token', 'API Key 或令牌'),
		password: t('Password', '密码'),
		'ssh-private-key': t('SSH private key', 'SSH 私钥'),
		structured: t('Structured credential', '结构化凭据'),
		'access-key-pair': t('Access key pair', '访问密钥对'),
	};
	let busy = false;
	const control = (label: string, glyph: string, run: () => void, className = 'studio-credentials-button') => button(label, glyph, run, className);
	const request = async (action: CredentialManagerAction, failure?: () => void) => {
		if (busy || store.isDisposed) { return; }
		busy = true;
		panel.setAttribute('inert', '');
		status.textContent = action.action === 'list' ? t('Loading credentials…', '正在加载凭据…') : '';
		let result: CredentialManagerResult | undefined;
		try {
			result = await options.apply(action);
		} catch { /* Do not render errors that could contain submitted input. */ }
		finally {
			if ('value' in action) { action.value = ''; }
			busy = false;
			panel.removeAttribute('inert');
		}
		if (store.isDisposed || !dialog.open) { return; }
		if (result?.status === 'ok') {
			rows = result.rows;
			status.textContent = '';
			list(action.action !== 'list');
		} else {
			status.textContent = result?.status === 'invalid' ? t('Check the credential alias or type.', '请检查凭据别名或类型。')
				: result?.status === 'too-large' ? t('The credential is too large to save (maximum 64 KiB).', '凭据过大，无法保存（最大 64 KiB）。')
				: result?.status === 'existing' ? t('This credential alias and type already exist.', '此凭据别名和类型已存在。')
					: result?.status === 'changed' ? t('This credential changed. Refresh before editing again.', '凭据已变更，请刷新后再编辑。')
					: result?.status === 'missing' ? t('This credential was removed. Reopen the list to refresh.', '该凭据已被删除，请重新打开列表刷新。')
						: t('Credential storage is unavailable. Reopen this dialog to try again.', '凭据存储不可用，请重新打开弹窗后重试。');
			if (action.action === 'list') { panel.replaceChildren(control(t('Try again', '重试'), 'refresh', () => void request({ action: 'list' }))); }
			failure?.();
		}
	};
	const list = (focus = false) => {
		const add = control(t('Add credential', '添加凭据'), 'add', () => edit(), 'studio-credentials-button primary');
		const toolbar = element('div', 'studio-credentials-toolbar');
		const refresh = control('', 'refresh', () => void request({ action: 'list' }), 'studio-credentials-icon');
		refresh.title = t('Refresh', '刷新'); refresh.setAttribute('aria-label', refresh.title); toolbar.append(refresh, add);
		panel.replaceChildren(toolbar);
		if (rows.length) {
			const table = element('table'), head = element('thead'), headings = element('tr'), body = element('tbody');
			for (const label of [t('Alias', '别名'), t('Type', '类型'), t('Actions', '操作')]) {
				const cell = element('th', '', label); cell.scope = 'col'; headings.append(cell);
			}
			head.append(headings);
			for (const row of rows) {
				const tools = element('td');
				for (const [label, glyph, callback] of [
					[t('Replace credential', '替换凭据'), 'edit', () => void prepare(row, edit)],
					[t('Delete credential', '删除凭据'), 'trash', () => void prepare(row, confirmRemove)],
				] as const) {
					const action = control('', glyph, callback, 'studio-credentials-icon');
					action.title = `${label}: ${row.name}`; action.setAttribute('aria-label', action.title);
					tools.append(action);
				}
				const tr = element('tr'); tr.append(element('td', '', row.name), element('td', '', labels[row.kind]), tools); body.append(tr);
			}
			table.append(head, body); panel.append(table);
		} else { panel.append(element('p', 'studio-credentials-empty', t('No saved credentials.', '暂无已保存的凭据。'))); }
		if (focus) { add.focus({ preventScroll: true }); }
	};
	const prepare = async (row: CredentialManagerSlot, next: (row: CredentialManagerSlot) => void) => {
		if (busy || store.isDisposed) { return; }
		if (!options.prepare) { next(row); return; }
		busy = true; panel.setAttribute('inert', '');
		let ready = false;
		try {
			ready = await options.prepare(row);
			if (!ready && !store.isDisposed) { status.textContent = t('Credential unavailable. Refresh the list.', '凭据不可用，请刷新列表。'); }
		} catch { if (!store.isDisposed) { status.textContent = t('Credential storage is unavailable.', '凭据存储不可用。'); } }
		finally { busy = false; panel.removeAttribute('inert'); }
		if (ready && !store.isDisposed) { next(row); }
	};
	const cancel = () => { if (capture) { close(); } else { status.textContent = ''; list(true); } };
	const confirmRemove = (row: CredentialManagerSlot) => {
		const cancelButton = control(t('Cancel', '取消'), '', cancel);
		const remove = control(t('Delete credential', '删除凭据'), 'trash', () => void request({ action: 'delete', name: row.name, kind: row.kind }, () => cancelButton.focus()));
		const actions = element('div', 'studio-credentials-toolbar'); actions.append(cancelButton, remove);
		panel.replaceChildren(element('p', '', t(`Delete the saved credential “${row.name}”?`, `删除已保存的凭据「${row.name}」？`)), actions);
		cancelButton.focus({ preventScroll: true });
	};
	const edit = (row?: CredentialManagerSlot) => {
		status.textContent = '';
		const form = element('form');
		const alias = element('input'); alias.required = true; alias.pattern = '[a-z0-9][a-z0-9._\\-]{0,63}'; alias.maxLength = 64;
		alias.value = row?.name ?? ''; alias.readOnly = !!row; alias.spellcheck = false; alias.autocomplete = 'off';
		const kind = element('select');
		const choices = row ? [[row.kind, labels[row.kind]]] : Object.entries(labels).filter(([key]) => key !== 'access-key-pair');
		for (const [value, label] of choices) { const option = element('option', '', label); option.value = value; kind.append(option); }
		kind.disabled = !!row;
		const valueLabel = element('label');
		let valueInput: HTMLInputElement;
		const renderValue = () => {
			const keyFile = kind.value === 'ssh-private-key';
			const structured = kind.value === 'structured';
			valueInput = element('input'); valueInput.type = keyFile ? 'file' : 'password';
			valueInput.required = keyFile; valueInput.autocomplete = 'new-password';
			if (structured) {
				const fields = capture?.fields;
				valueInput.placeholder = fields ? JSON.stringify(Object.fromEntries(fields.map(field => [field, '']))) : '{"field":""}';
			}
			valueLabel.replaceChildren(keyFile ? t('SSH private key file', 'SSH 私钥文件') : t('Credential value', '凭据值'), valueInput);
		};
		kind.addEventListener('change', renderValue); renderValue();
		const aliasLabel = element('label', '', t('Alias', '别名')); aliasLabel.append(alias);
		const typeLabel = element('label', '', t('Type', '类型')); typeLabel.append(kind);
		const save = control(t('Save', '保存'), 'save', () => { }, 'studio-credentials-button primary'); save.type = 'submit';
		const actions = element('div', 'studio-credentials-toolbar'); actions.append(control(t('Cancel', '取消'), '', cancel), save);
		form.append(aliasLabel, typeLabel, valueLabel, actions);
		form.addEventListener('submit', async event => {
			event.preventDefault();
			if (busy || save.disabled) { return; }
			save.disabled = true;
			const field = valueInput, file = field.files?.[0];
			try {
				if (file && file.size > 65_536) { throw new Error(); }
				const value = file ? await file.text() : field.value;
				if (!dialog.open || store.isDisposed || !form.isConnected || field !== valueInput) { return; }
				field.value = '';
				await request({ action: (capture ? capture.replace : row) ? 'replace' : 'add', name: alias.value, kind: kind.value as CredentialManagerKind, value }, () => field.focus());
			} catch {
				if (!store.isDisposed && form.isConnected) { status.textContent = t('Choose a private key file up to 64 KiB.', '请选择不超过 64 KiB 的私钥文件。'); }
			} finally { save.disabled = false; }
		});
		panel.replaceChildren(form);
		(row ? valueInput! : alias).focus({ preventScroll: true });
	};
	if (capture) { edit(capture); } else { void request({ action: 'list' }); }
}
