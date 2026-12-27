/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// This sandboxed preload uses the DOM without exposing any IPC bridge to the page.
(() => {
	type IStudioTrayPreview = import('../common/studioTrayNotifications.js').IStudioTrayPreview;
	const { ipcRenderer } = require('electron') as typeof import('electron');
	const doc = globalThis.document;
	doc.addEventListener('DOMContentLoaded', () => {
		const header = doc.createElement('header');
		const heading = doc.createElement('h1');
		heading.id = 'heading';
		const list = doc.createElement('ul');
		list.id = 'notices';
		list.tabIndex = 0;
		list.setAttribute('aria-labelledby', heading.id);
		const button = doc.createElement('button');
		button.id = 'read-all';
		button.type = 'button';
		button.disabled = true;
		const status = doc.createElement('p');
		status.id = 'status';
		status.setAttribute('role', 'alert');
		status.hidden = true;
		header.append(heading, button);
		doc.body.replaceChildren(header, list, status);
		let preview: IStudioTrayPreview | undefined;
		let pending: 'read' | 'open' | undefined;
		let failed: 'read' | 'open' | undefined;
		let actions: HTMLButtonElement[] = [];
		const renderActions = () => {
			if (!preview) { return; }
			button.disabled = !!pending || !preview.canMarkRead;
			for (const action of actions) { action.disabled = !!pending; }
			button.textContent = pending === 'read' ? preview.labels.reading : preview.labels.readAll;
			status.hidden = !failed;
			status.textContent = failed === 'open' ? preview.labels.openFailed : failed ? preview.labels.failed : '';
		};
		const submit = async (id?: string) => {
			if (pending || !preview || (!id && !preview.canMarkRead)) { return; }
			const operation = id ? 'open' : 'read';
			pending = operation;
			failed = undefined;
			renderActions();
			try {
				const done = id ? await ipcRenderer.invoke('vscode:studioTray:open', id) : await ipcRenderer.invoke('vscode:studioTray:readAll');
				if (!done) { failed = operation; }
			} catch { failed = operation; }
			finally { pending = undefined; renderActions(); }
		};
		ipcRenderer.on('vscode:studioTray:preview', (_event, state: IStudioTrayPreview) => {
			doc.documentElement.lang = state.language;
			heading.textContent = state.labels.title;
			// Keep the current selection and scroll position if only the badge changed.
			if (!preview || JSON.stringify(preview.items) !== JSON.stringify(state.items)) {
				actions = [];
				const rows = (state.items.length ? state.items : [{ id: '', title: state.labels.noPreview, detail: undefined }]).map(item => {
					const row = doc.createElement('li');
					const target = item.id ? doc.createElement('button') : undefined;
					if (target) {
						target.type = 'button';
						target.addEventListener('click', () => void submit(item.id));
						actions.push(target);
						row.append(target);
					}
					const title = doc.createElement('strong');
					title.textContent = item.title;
					(target ?? row).append(title);
					if (item.detail) {
						const detail = doc.createElement('span');
						detail.textContent = item.detail;
						(target ?? row).append(detail);
					}
					return row;
				});
				list.replaceChildren(...rows);
			}
			preview = state;
			renderActions();
		});
		button.addEventListener('click', () => void submit());
	});
})();
