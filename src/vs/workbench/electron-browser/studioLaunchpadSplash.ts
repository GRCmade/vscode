/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { STEAMHARNESS_ICON_DATA_URI, STUDIO_LAUNCHPAD_BAR_HEIGHT } from '../common/studioBranding.js';

const splashId = 'studio-launchpad-splash';

// Inline styles and the embedded logo are available before the workbench bundle loads.
const splashStyles = `
	body:has(> #${splashId}) .monaco-workbench.studio-launchpad-window { visibility: hidden; }
	#${splashId} {
		--studio-splash-chrome: color-mix(in srgb, var(--studio-splash-background) 97%, currentColor);
		position: fixed;
		inset: 0;
		z-index: 2;
		isolation: isolate;
		display: grid;
		place-items: safe center;
		box-sizing: border-box;
		padding: var(--studio-splash-top,${STUDIO_LAUNCHPAD_BAR_HEIGHT}px) 0 0 var(--studio-splash-side,296px);
		overflow: auto;
		scrollbar-color: transparent transparent;
		background: var(--studio-splash-background);
		color: var(--studio-splash-foreground);
		font: 13px/1.5 system-ui, sans-serif;
		user-select: text;
	}
	#${splashId}:hover { scrollbar-color: currentColor transparent; }
	#${splashId} .studio-splash-drag {
		position: absolute;
		inset: 0 0 auto;
		height: var(--studio-splash-top,${STUDIO_LAUNCHPAD_BAR_HEIGHT}px);
		background: var(--studio-splash-chrome);
		-webkit-app-region: drag;
	}
	#${splashId}::before {
		content: '';
		position: absolute;
		inset: 0 auto 0 0;
		width: var(--studio-splash-side,296px);
		background: var(--studio-splash-chrome);
		pointer-events: none;
	}
	@media (max-width: 820px) { #${splashId} { --studio-splash-side: 0px !important; } }
	#${splashId} .studio-splash-identity {
		display: grid;
		justify-items: center;
		min-width: 0;
		padding-bottom: min(6vh,48px);
		line-height: 1.45;
		text-align: center;
	}
	#${splashId} h1 {
		margin: 16px 0 6px;
		font-size: 16px;
		font-weight: 550;
		overflow-wrap: anywhere;
	}
	#${splashId} p { margin: 0; }
	#${splashId}:not(.high-contrast) p {
		color: color-mix(in srgb, currentColor 78%, var(--studio-splash-background));
	}
	#${splashId} .studio-splash-progress {
		width: 160px;
		height: 3px;
		margin-top: 20px;
		border-radius: 2px;
		overflow: hidden;
		background: color-mix(in srgb, currentColor 18%, transparent);
	}
	#${splashId} .studio-splash-progress::after {
		content: '';
		display: block;
		width: 42%;
		height: 100%;
		transform: translateX(69%);
		border-radius: inherit;
		background: #007acc;
		forced-color-adjust: none;
	}
	#${splashId}:not(.reduce-motion) .studio-splash-progress::after {
		animation: studio-splash-progress .95s ease-in-out infinite alternate;
	}
	#${splashId} [hidden] { display: none; }
	#${splashId} button {
		margin-top: 16px;
		padding: 4px 12px;
		border: 1px solid currentColor;
		border-radius: 4px;
		background: transparent;
		color: inherit;
		font: inherit;
		cursor: pointer;
	}
	#${splashId} button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
	#${splashId} button:focus:not(:focus-visible) { outline: none; }
	@media (forced-colors: active) {
		#${splashId}::before { display: none; }
		#${splashId} .studio-splash-progress::after { background: CanvasText; }
	}
	@keyframes studio-splash-progress {
		from { transform: translateX(0); }
		to { transform: translateX(138%); }
	}
`;

export function showStudioLaunchpadSplash(targetDocument: Document, options: {
	baseTheme?: string;
	background?: string;
	foreground?: string;
	language?: string;
	reduceMotion?: boolean;
	retry: () => void;
}): { readonly logoReady: Promise<void>; showError(slow: boolean): void } {
	const splash = targetDocument.createElement('div');
	splash.id = splashId;
	// Reloads can paint the indicator in its final position before profile storage is available.
	try {
		const storage = targetDocument.defaultView?.sessionStorage;
		const side = Number(storage?.getItem('studio.launchpad.splashSide') ?? 296);
		const top = Number(storage?.getItem('studio.launchpad.splashTop') ?? STUDIO_LAUNCHPAD_BAR_HEIGHT);
		if (side === 0 || side >= 252 && side <= 420) { splash.style.setProperty('--studio-splash-side', side + 'px'); }
		if (top >= 20 && top <= 100) { splash.style.setProperty('--studio-splash-top', top + 'px'); }
	} catch { /* Storage may be unavailable during early bootstrap. */ }
	const light = options.baseTheme === 'vs' || options.baseTheme === 'hc-light';
	const highContrast = options.baseTheme === 'hc-light' || options.baseTheme === 'hc-black';
	splash.classList.toggle('high-contrast', highContrast);
	splash.classList.toggle('reduce-motion', options.reduceMotion ?? targetDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches ?? false);
	splash.style.setProperty('--studio-splash-background', options.background ?? (light ? '#ffffff' : '#181818'));
	splash.style.setProperty('--studio-splash-foreground', options.foreground ?? (light ? '#202020' : '#eeeeee'));

	const style = targetDocument.createElement('style');
	style.textContent = splashStyles;
	const drag = targetDocument.createElement('div');
	drag.className = 'studio-splash-drag';
	drag.setAttribute('aria-hidden', 'true');
	const identity = targetDocument.createElement('div');
	identity.className = 'studio-splash-identity';
	const logo = targetDocument.createElement('img');
	logo.alt = '';
	logo.width = logo.height = 48;
	logo.src = STEAMHARNESS_ICON_DATA_URI;
	const name = targetDocument.createElement('h1');
	name.textContent = 'SteamHarness Studio';
	const chinese = options.language?.toLowerCase() === 'zh-cn';
	const status = targetDocument.createElement('p');
	status.setAttribute('role', 'status');
	status.textContent = chinese ? '正在打开启动台…' : 'Opening Launchpad…';
	const progress = targetDocument.createElement('div');
	progress.className = 'studio-splash-progress';
	progress.setAttribute('aria-hidden', 'true');
	const retry = targetDocument.createElement('button');
	retry.type = 'button';
	retry.textContent = chinese ? '重试' : 'Retry';
	retry.hidden = true;
	retry.addEventListener('click', options.retry, { once: true });
	identity.append(logo, name, status, progress, retry);
	splash.append(style, drag, identity);
	targetDocument.body.append(splash);
	return {
		logoReady: logo.decode().catch(() => undefined),
		showError(slow) {
			if (!splash.isConnected) {
				return;
			}
			retry.hidden = false;
			if (slow) {
				// Startup is still running. Enter must not restart it while the user waits.
				status.textContent = chinese ? '启动台仍在加载，请稍候…' : 'Launchpad is still loading. Please wait…';
				return;
			}
			status.setAttribute('role', 'alert');
			status.textContent = chinese ? '无法打开启动台' : 'Could not open Launchpad';
			progress.hidden = true;
			// A failed workbench may already have mounted interactive controls behind the splash.
			// eslint-disable-next-line eslint-js/no-restricted-syntax
			const workbench = targetDocument.querySelector<HTMLElement>('.monaco-workbench.studio-launchpad-window');
			if (workbench) {
				workbench.inert = true;
			}
			retry.focus({ preventScroll: true });
		},
	};
}

export function removeStudioLaunchpadSplash(targetDocument: Document): void {
	// Bootstrap and workbench load independently, so hand off via the splash's DOM ID.
	// eslint-disable-next-line eslint-js/no-restricted-syntax
	targetDocument.getElementById(splashId)?.remove();
}
