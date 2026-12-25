/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Menu } from '../../base/browser/ui/menu/menu.js';
import { toAction } from '../../base/common/actions.js';
import { defaultMenuStyles } from '../../platform/theme/browser/defaultStyles.js';
import { addDisposableListener, getWindow } from '../../base/browser/dom.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../base/common/lifecycle.js';
import type { WebBotCredentialCapture, WebBotCredentialKind } from '../common/studioBotCredentialShape.js';
import { loadingStatus } from './studioLoading.js';
import { createStudioBotDialog, type StudioBotDialogOutlet } from './studioBotDialog.js';
import { button, element, icon, type StudioLabel } from './studioUiElements.js';
import './media/studioWebBotCredentials.css';

export type CredentialManagerKind = WebBotCredentialKind | 'access-key-pair';
export interface CredentialManagerSlot { kind: CredentialManagerKind; name: string }
export type CredentialManagerAction = { action: 'list' } | ({ action: 'add' | 'replace'; value: string } & CredentialManagerSlot) | ({ action: 'delete' } & CredentialManagerSlot);
export type CredentialManagerResult = { status: 'ok'; rows: CredentialManagerSlot[] } | { status: 'invalid' | 'too-large' | 'existing' | 'missing' | 'changed' | 'unavailable' };

const pageSize = 5;

export function showStudioCredentialDialog(options: {
	container: HTMLElement; name: string; t: StudioLabel; store: DisposableStore; close(): void; capture?: WebBotCredentialCapture; outlet?: StudioBotDialogOutlet;
	prepare?(slot: CredentialManagerSlot): Promise<boolean>;
	apply(action: CredentialManagerAction): Promise<CredentialManagerResult | undefined>;
}) {
	const { container, name, t, store, close, capture, outlet } = options;
	const origin = container.ownerDocument.activeElement;
	const title = capture ? capture.replace ? t('Replace credential', '替换凭据') : t('Save credential', '保存凭据') : t('Credential management', '凭据管理');
	const frame = outlet ? undefined : createStudioBotDialog(title, name, 'key', 'credentials', close, t);
	const setPage = (outlet ?? frame!).setPage;
	const dialog = frame?.dialog ?? outlet!.surface.closest('dialog')!;
	const body = frame?.body ?? element('div');
	dialog.classList.add('studio-web-bot-credentials');
	const status = element('p', 'studio-credentials-status'); status.setAttribute('role', 'status');
	const panel = element('div', 'studio-credentials-panel'); body.classList.add('studio-credentials-content'); body.append(status, panel);
	const activeMenu = store.add(new MutableDisposable<DisposableStore>());
	const clearValue = () => { const input = panel.querySelector<HTMLInputElement>('[data-credential-value]'); if (input) { input.value = ''; } };
	if (frame) { store.add(addDisposableListener(dialog, 'close', close)); }
	else { outlet!.lifetime.add(toDisposable(close)); }
	store.add(toDisposable(() => {
		clearValue();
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
	let busy = false, page = 0;
	let returnTo: CredentialManagerSlot | undefined;
	const control = (label: string, glyph: string, run: () => void, className = 'studio-credentials-button') => button(label, glyph, run, className);
	const request = async (action: CredentialManagerAction, failure?: () => void) => {
		if (busy || store.isDisposed) { return; }
		busy = true;
		panel.setAttribute('inert', '');
		status.replaceChildren(loadingStatus(action.action === 'list' ? t('Loading credentials…', '正在加载凭据…') : t('Updating credentials…', '正在更新凭据…')));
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
	const showRowMenu = (row: CredentialManagerSlot, trigger: HTMLButtonElement, point?: MouseEvent) => {
		activeMenu.clear();
		const scope = new DisposableStore(); activeMenu.value = scope;
		const popup = element('div', 'studio-credentials-menu'); popup.popover = 'auto'; dialog.append(popup);
		trigger.setAttribute('aria-expanded', 'true');
		scope.add(toDisposable(() => { popup.remove(); trigger.setAttribute('aria-expanded', 'false'); }));
		const dismiss = () => { activeMenu.clear(); trigger.focus({ preventScroll: true }); };
		const select = (next: (slot: CredentialManagerSlot) => void) => { dismiss(); returnTo = row; void prepare(row, next); };
		const menu = scope.add(new Menu(popup, [
			toAction({ id: 'edit', label: t('Edit credential', '编辑凭据'), run: () => select(edit) }),
			toAction({ id: 'delete', label: t('Delete credential', '删除凭据'), run: () => select(confirmRemove) }),
		], { ariaLabel: row.name }, defaultMenuStyles));
		scope.add(menu.onDidCancel(dismiss));
		scope.add(addDisposableListener(popup, 'toggle', () => { if (!popup.matches(':popover-open')) { activeMenu.clear(); } }));
		popup.showPopover();
		const rect = trigger.getBoundingClientRect(), win = getWindow(trigger);
		popup.style.left = `${Math.max(4, Math.min(point?.clientX ?? rect.left, win.innerWidth - popup.offsetWidth - 4))}px`;
		popup.style.top = `${Math.max(4, Math.min(point?.clientY ?? rect.bottom, win.innerHeight - popup.offsetHeight - 4))}px`;
		menu.focus(true);
	};
	const list = (focus = false) => {
		clearValue(); activeMenu.clear(); setPage();
		const add = control(t('Add credential', '添加凭据'), 'add', () => { returnTo = undefined; edit(); }, 'studio-credentials-button primary');
		const toolbar = element('div', 'studio-credentials-toolbar');
		const refresh = control('', 'refresh', () => void request({ action: 'list' }), 'studio-credentials-icon');
		refresh.title = t('Refresh', '刷新'); refresh.setAttribute('aria-label', refresh.title);
		toolbar.append(element('h3', '', t('Saved credentials', '已保存的凭据')), refresh, add);
		const entries = element('ul', 'studio-credentials-list');
		const pages = Math.max(1, Math.ceil(rows.length / pageSize)); page = Math.min(page, pages - 1);
		let focusTarget = add;
		for (const row of rows.slice(page * pageSize, (page + 1) * pageSize)) {
			const item = element('li');
			const open = control('', '', () => { returnTo = row; void prepare(row, edit); }, 'studio-credentials-row');
			open.append(element('strong', '', row.name), element('small', '', labels[row.kind]));
			const more = control('', 'more', () => showRowMenu(row, more), 'studio-credentials-icon');
			more.title = t(`Actions for ${row.name}`, `${row.name} 的操作`); more.setAttribute('aria-label', more.title); more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false');
			item.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation(); showRowMenu(row, more, event.button === 2 ? event : undefined); });
			item.addEventListener('keydown', event => {
				if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'ContextMenu' && !event.shiftKey || event.shiftKey && event.key === 'F10')) { event.preventDefault(); event.stopPropagation(); showRowMenu(row, more); }
			});
			item.append(open, more); entries.append(item);
			if (row.name === returnTo?.name && row.kind === returnTo.kind) { focusTarget = open; }
		}
		const results = rows.length ? entries : element('p', 'studio-credentials-empty', t('No saved credentials.', '暂无已保存的凭据。'));
		panel.replaceChildren(toolbar, results);
		if (pages > 1) {
			const pager = element('nav', 'studio-credentials-footer'); pager.setAttribute('aria-label', t('Credential pages', '凭据分页'));
			const move = (delta: number) => { page += delta; list(); (panel.querySelector<HTMLButtonElement>(`[data-step="${delta}"]:enabled`) ?? panel.querySelector<HTMLButtonElement>('[data-step]:enabled'))?.focus(); };
			for (const [delta, label, glyph] of [[-1, t('Previous page', '上一页'), 'chevron-left'], [1, t('Next page', '下一页'), 'chevron-right']] as const) {
				if (delta === 1) { pager.append(element('span', '', t(`Page ${page + 1} of ${pages}`, `第 ${page + 1} / ${pages} 页`))); }
				const step = control('', glyph, () => move(delta), 'studio-credentials-icon'); step.title = label; step.setAttribute('aria-label', label);
				step.dataset.step = String(delta); step.disabled = page + delta < 0 || page + delta >= pages; pager.append(step);
			}
			panel.append(pager);
		}
		if (focus) { focusTarget.focus({ preventScroll: true }); }
	};
	const prepare = async (row: CredentialManagerSlot, next: (row: CredentialManagerSlot) => void) => {
		if (busy || store.isDisposed) { return; }
		if (!options.prepare) { next(row); return; }
		busy = true; panel.setAttribute('inert', '');
		status.replaceChildren(loadingStatus(t('Checking credential…', '正在检查凭据…')));
		let ready = false;
		try {
			ready = await options.prepare(row);
			if (!ready && !store.isDisposed) { status.textContent = t('Credential unavailable. Refresh the list.', '凭据不可用，请刷新列表。'); }
		} catch { if (!store.isDisposed) { status.textContent = t('Credential storage is unavailable.', '凭据存储不可用。'); } }
		finally { busy = false; panel.removeAttribute('inert'); }
		if (ready && !store.isDisposed) { status.textContent = ''; next(row); }
	};
	const cancel = () => { if (busy) { return; } if (capture) { close(); } else { status.textContent = ''; list(true); } };
	const confirmRemove = (row: CredentialManagerSlot) => {
		const label = t('Delete credential', '删除凭据'); setPage(label, cancel);
		const cancelButton = control(t('Cancel', '取消'), '', cancel);
		const remove = control(t('Delete credential', '删除凭据'), 'trash', () => void request({ action: 'delete', name: row.name, kind: row.kind }, () => cancelButton.focus()));
		remove.classList.add('danger');
		const actions = element('footer', 'studio-credentials-footer'); actions.append(cancelButton, remove);
		panel.replaceChildren(element('p', 'studio-credentials-question', t(`Delete the saved credential “${row.name}”?`, `删除已保存的凭据「${row.name}」？`)), actions);
		cancelButton.focus({ preventScroll: true });
	};
	const edit = (row?: CredentialManagerSlot) => {
		status.textContent = '';
		setPage(capture ? title : row ? t('Edit credential', '编辑凭据') : t('Add credential', '添加凭据'), capture ? undefined : cancel);
		const form = element('form'), fields = element('div', 'studio-credentials-fields');
		const alias = element('input'); alias.required = true; alias.pattern = '[a-z0-9][a-z0-9._\\-]{0,63}'; alias.maxLength = 64;
		alias.placeholder = t('e.g. model-dev', '例如 model-dev'); alias.value = row?.name ?? ''; alias.readOnly = !!row; alias.spellcheck = false; alias.autocomplete = 'off';
		const kind = element('select');
		const choices = row ? [[row.kind, labels[row.kind]]] : Object.entries(labels).filter(([key]) => key !== 'access-key-pair');
		for (const [value, label] of choices) { const option = element('option', '', label); option.value = value; kind.append(option); }
		kind.disabled = !!row;
		const valueField = element('div', 'studio-credentials-value');
		const valueLabel = element('label'); valueLabel.htmlFor = `${dialog.getAttribute('aria-labelledby')}-value`;
		let valueInput: HTMLInputElement;
		const renderValue = () => {
			clearValue();
			const keyFile = kind.value === 'ssh-private-key';
			valueInput = element('input'); valueInput.type = keyFile ? 'file' : 'password';
			valueInput.id = valueLabel.htmlFor; valueInput.dataset.credentialValue = ''; valueInput.required = true; valueInput.autocomplete = 'new-password';
			valueLabel.textContent = keyFile ? t('SSH private key file', 'SSH 私钥文件') : t('Credential value', '凭据值');
			const inputRow = element('div', 'studio-credentials-input'); inputRow.append(valueInput);
			if (!keyFile) {
				valueInput.placeholder = kind.value === 'structured' ? JSON.stringify(Object.fromEntries((capture?.fields ?? ['field']).map(field => [field, ''])))
					: t('Enter a new credential value', '输入新的凭据值');
				const reveal = control('', 'eye', () => {
					const visible = valueInput.type === 'password'; valueInput.type = visible ? 'text' : 'password';
					reveal.setAttribute('aria-pressed', String(visible)); reveal.replaceChildren(icon(visible ? 'eye-closed' : 'eye'));
				}, 'studio-credentials-icon');
				reveal.title = t('Show credential value', '显示凭据值'); reveal.setAttribute('aria-label', reveal.title); reveal.setAttribute('aria-pressed', 'false'); inputRow.append(reveal);
			}
			const help = element('small', 'studio-credentials-hint'); help.append(icon('lock'), t('Only the alias and type appear in the list.', '列表中只显示别名和类型。'));
			valueField.replaceChildren(valueLabel, inputRow, help);
		};
		kind.addEventListener('change', renderValue); renderValue();
		const aliasLabel = element('label', '', t('Alias', '别名')); aliasLabel.append(alias);
		const typeLabel = element('label', '', t('Type', '类型')); typeLabel.append(kind);
		const save = control(t('Save credential', '保存凭据'), '', () => { }, 'studio-credentials-button primary'); save.type = 'submit';
		const actions = element('footer', 'studio-credentials-footer'); actions.append(control(t('Cancel', '取消'), '', cancel), save);
		fields.append(aliasLabel, typeLabel, valueField); form.append(fields, actions);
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
