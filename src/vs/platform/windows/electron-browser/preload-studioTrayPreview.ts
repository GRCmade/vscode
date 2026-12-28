/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Standalone sandbox preload. No bridge, remote artwork or notification HTML reaches the page.
(() => {
	type Preview = import('../common/studioTrayNotifications.js').IStudioTrayPreview;
	type Icon = import('../common/studioTrayNotifications.js').StudioTrayIcon;
	const { ipcRenderer } = require('electron') as typeof import('electron');
	const doc = globalThis.document;
	const create = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
		const node = doc.createElement(tag);
		node.className = className;
		node.textContent = text;
		return node;
	};
	const paths: Record<Icon | 'read' | 'next', string> = {
		read: 'M2 12l5 5L17 7m-5 9 2 2 9-10',
		next: 'm9 6 6 6-6 6',
		library: 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
		store: 'M4 7h16l1 13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1L4 7ZM8 10V6a4 4 0 0 1 8 0v4',
		collaboration: 'M15 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM18.5 8v7M15 11.5h7',
		system: 'M5 10a7 7 0 0 1 14 0c0 4 2 5 2 7H3c0-2 2-3 2-7Zm4.5 10a3 3 0 0 0 5 0',
		security: 'M12 2 4 5v6c0 5 4 9 8 11 4-2 8-6 8-11V5zM8.5 11.5l2.5 2.5 4.5-5',
		billing: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 9h18M7 15h4',
		models: 'M10 4c1.3 6.5 2.5 7.7 9 9-6.5 1.3-7.7 2.5-9 9-1.3-6.5-2.5-7.7-9-9 6.5-1.3 7.7-2.5 9-9ZM19 2v6m-3-3h6',
		chat: 'M7 4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4h-7l-6 4v-5a4 4 0 0 1-1-3V8a4 4 0 0 1 4-4ZM7.5 9h9m-9 4h5',
		download: 'M12 3v12m-5-5 5 5 5-5M3 15v3a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3',
		update: 'M21 4v6h-6M3 20v-6h6M4 9a8.5 8.5 0 0 1 14-3l3 4M20 15a8.5 8.5 0 0 1-14 3l-3-4',
		success: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM7.5 12l3 3 6-6',
		failure: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM9 9l6 6m0-6-6 6',
		stopped: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM9 9h6v6H9z',
		attention: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 7v6m0 3.5v.1',
	};
	const glyph = (name: keyof typeof paths) => {
		const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
		const path = doc.createElementNS(svg.namespaceURI, 'path');
		path.setAttribute('d', paths[name]);
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.append(path);
		return svg;
	};
	const badge = (count: number) => count > 99 ? '99+' : String(count);

	doc.addEventListener('DOMContentLoaded', () => {
		const main = create('main');
		const header = create('header');
		const heading = create('h1');
		heading.id = 'heading';
		const total = create('span', 'badge');
		const list = create('ul');
		list.id = 'notices';
		list.setAttribute('aria-labelledby', heading.id);
		const read = create('button');
		read.id = 'read-all';
		read.type = 'button';
		const readLabel = create('span');
		read.append(glyph('read'), readLabel);
		const status = create('p');
		status.id = 'status';
		status.setAttribute('role', 'alert');
		status.hidden = true;
		const footer = create('footer');
		const center = create('button');
		center.id = 'open-center';
		center.type = 'button';
		const centerLabel = create('span');
		center.append(centerLabel, glyph('next'));
		read.disabled = center.disabled = true;
		header.append(heading, read);
		footer.append(center);
		main.append(header, list, status, footer);
		doc.body.replaceChildren(main);

		let preview: Preview | undefined;
		let pending: HTMLButtonElement | undefined;
		let failure: 'read' | 'open' | undefined;
		const actions = new Map<string, HTMLButtonElement>();
		const dates = new Map<HTMLTimeElement, Date>();

		const updateDates = () => {
			if (!preview || !dates.size) { return; }
			const now = new Date();
			const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
			const locale = preview.language;
			const clock = (date: Date) => [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
			for (const [node, date] of dates) {
				const age = now.getTime() - date.getTime();
				const text = age >= 0 && age < 60_000 ? preview.labels.now
					: date.toDateString() === now.toDateString() ? clock(date)
						: date.toDateString() === yesterday.toDateString() ? preview.labels.yesterday : date.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
				if (node.textContent !== text) { node.textContent = text; }
			}
		};
		globalThis.setInterval(updateDates, 30_000);

		const renderActions = () => {
			if (!preview) { return; }
			for (const button of [read, center, ...actions.values()]) {
				button.disabled = !!pending || (button === read && !preview.canMarkRead);
				if (pending === button) { button.setAttribute('aria-busy', 'true'); }
				else { button.removeAttribute('aria-busy'); }
			}
			readLabel.textContent = pending === read ? preview.labels.reading : preview.labels.readAll;
			read.title = preview.canMarkRead ? '' : preview.labels.chatOnly;
			status.hidden = !failure;
			status.textContent = failure === 'open' ? preview.labels.openFailed : failure ? preview.labels.failed : '';
		};
		const submit = async (button: HTMLButtonElement, id?: string, details = false) => {
			if (pending || !preview || button.disabled) { return; }
			const restore = doc.activeElement === button;
			pending = button;
			failure = undefined;
			renderActions();
			try {
				const done = button === read ? await ipcRenderer.invoke('vscode:studioTray:readAll')
					: button === center ? await ipcRenderer.invoke('vscode:studioTray:center')
						: await ipcRenderer.invoke('vscode:studioTray:open', id, ...(details ? [true] : []));
				if (!done) { failure = button === read ? 'read' : 'open'; }
			} catch { failure = button === read ? 'read' : 'open'; }
			finally {
				pending = undefined;
				renderActions();
				if (restore && doc.activeElement === doc.body) {
					(button.isConnected && !button.disabled ? button : center).focus({ preventScroll: true });
				}
			}
		};
		const renderRows = (state: Preview) => {
			const scroll = list.scrollTop;
			const focus = [...actions].find(([, button]) => doc.activeElement === button)?.[0];
			actions.clear();
			dates.clear();
			const rows = state.items.map(item => {
				const row = create('li');
				const button = create('button', 'item');
				button.type = 'button';
				button.title = [item.title, item.detail].filter(Boolean).join('\n');
				button.addEventListener('click', event => {
					if (event.detail && !doc.getSelection()?.isCollapsed) { return; }
					void submit(button, item.id);
				});
				button.addEventListener('contextmenu', event => {
					event.preventDefault();
					void submit(button, item.id, true);
				});
				actions.set(item.id, button);
				const symbol = create('span', 'glyph');
				symbol.dataset.icon = item.icon;
				symbol.setAttribute('aria-hidden', 'true');
				if (item.avatar?.startsWith('data:image/png;base64,')) {
					const img = create('img');
					img.alt = '';
					img.draggable = false;
					img.onerror = () => img.remove();
					img.src = item.avatar;
					symbol.append(img);
				}
				symbol.append(glyph(item.icon));
				const copy = create('span', 'copy');
				const first = create('span', 'line');
				first.append(create('strong', '', item.title));
				if (item.time) {
					const time = create('time');
					const date = new Date(item.time);
					time.dateTime = date.toISOString();
					time.title = date.toLocaleString(state.language);
					dates.set(time, date);
					first.append(time);
				}
				copy.append(first);
				if (item.detail || item.chatCount) {
					const second = create('span', 'line');
					second.append(create('span', 'detail', item.detail));
					if (item.chatCount) { second.append(create('span', 'badge', badge(item.chatCount))); }
					copy.append(second);
				}
				button.append(symbol, copy);
				row.append(button);
				return row;
			});
			list.replaceChildren(...(rows.length ? rows : [create('li', 'empty', state.labels.noPreview)]));
			list.scrollTop = scroll;
			if (focus && !pending) { (actions.get(focus) ?? actions.values().next().value ?? center).focus({ preventScroll: true }); }
		};

		list.addEventListener('keydown', event => {
			if (pending || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) { return; }
			const rows = [...actions.values()];
			const index = rows.findIndex(row => row === doc.activeElement);
			if (index < 0) { return; }
			const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
				: event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : undefined;
			if (next !== undefined) { event.preventDefault(); rows[next]?.focus(); }
		});
		ipcRenderer.on('vscode:studioTray:preview', (_event, state: Preview) => {
			const root = doc.documentElement;
			if (!preview) {
				root.lang = state.language;
				root.dataset.platform = state.platform;
				for (const [key, value] of Object.entries(state.layout)) { root.style.setProperty(`--${key}`, `${value}px`); }
				heading.append(state.labels.title, total);
				centerLabel.textContent = state.labels.center;
			}
			total.textContent = badge(state.count);
			total.title = String(state.count);
			// Preserve focus, selection and scroll for count-only updates.
			if (!preview || JSON.stringify(preview.items) !== JSON.stringify(state.items)) {
				renderRows(state);
				failure = undefined;
			}
			preview = state;
			updateDates();
			renderActions();
		});
		read.addEventListener('click', () => void submit(read));
		center.addEventListener('click', () => void submit(center));
	});
})();
