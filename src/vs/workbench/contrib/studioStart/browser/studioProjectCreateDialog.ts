/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { IButton } from '../../../../base/browser/ui/button/button.js';
import { Dialog } from '../../../../base/browser/ui/dialog/dialog.js';
import { InputBox } from '../../../../base/browser/ui/inputbox/inputBox.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILayoutService } from '../../../../platform/layout/browser/layoutService.js';
import { defaultInputBoxStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { createWorkbenchDialogOptions } from '../../../browser/parts/dialogs/dialog.js';
import { loadingStatus, setActionLoading } from '../../../browser/studioLoading.js';
import { studioProjectCardIcon } from '../../../common/studioProjectIcons.js';
import { IHostService } from '../../../services/host/browser/host.js';
import './media/studioProjectCreateDialog.css';

type ProjectCreationInput = { templateId: string; name: string; parentDirectory: string; dependencyMode: 'studio' | 'fixed' | 'npm' };
export type ProjectNameIssue = 'empty' | 'leading-dot' | 'trailing-dot' | 'invalid-chars' | 'reserved' | 'too-long';
export interface ProjectCreationDialogRequest {
	templates: { id: string; projectType: string; kind: string; name: string; description: string }[];
	labels: Record<string, string>;
	parentDirectory: string;
	templateId?: string;
	projectType?: string;
}

const INVALID_NAME_CHARS = /[<>:"/\\|?*\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const UTF8_ENCODER = new TextEncoder();
const VALIDATION_DEBOUNCE_MS = 150;
const VALIDATING_INDICATOR_DELAY_MS = 180;

export function validateProjectNameLocally(rawValue: string): ProjectNameIssue | undefined {
	const name = rawValue.trim();
	if (!name) { return 'empty'; }
	if (INVALID_NAME_CHARS.test(name)) { return 'invalid-chars'; }
	if (name.startsWith('.')) { return 'leading-dot'; }
	if (name.endsWith('.')) { return 'trailing-dot'; }
	if (WINDOWS_RESERVED_NAME.test(name)) { return 'reserved'; }
	if (name.length > 120 || UTF8_ENCODER.encode(name).length > 240) { return 'too-long'; }
	return undefined;
}

export function joinProjectDestination(parentDirectory: string, name: string): string {
	const sep = parentDirectory.includes('\\') && !parentDirectory.includes('/') ? '\\' : '/';
	if (parentDirectory === '/' || parentDirectory === '\\') { return `${parentDirectory}${name}`; }
	const base = parentDirectory.replace(/[\\/]+$/, '');
	return `${base}${sep}${name}`;
}

/** Native form used by project creation commands. */
export class StudioProjectCreateDialog extends Disposable {
	private readonly dialog: Dialog;
	private readonly choices = this._register(new DisposableStore());
	private form!: HTMLElement;
	private nameField!: HTMLElement;
	private parentField!: HTMLElement;
	private name!: InputBox;
	private parent!: InputBox;
	private modeHint!: HTMLElement;
	private error!: HTMLElement;
	private preview!: HTMLElement;
	private createButton: IButton | undefined;
	private templateId: string;
	private projectType: string;
	private dependencyMode: ProjectCreationInput['dependencyMode'] = 'studio';
	private revision = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private loadingTimer: ReturnType<typeof setTimeout> | undefined;
	private lastValidated: { key: string; error?: string; code?: string } | undefined;
	private nameDirty = false;
	private parentDirty = false;
	private composing = false;
	private closed = false;
	private browsing = false;

	constructor(
		private readonly request: ProjectCreationDialogRequest,
		@ICommandService private readonly commands: ICommandService,
		@IKeybindingService keybindings: IKeybindingService,
		@ILayoutService layout: ILayoutService,
		@IHostService host: IHostService,
	) {
		super();
		const initial = request.templates.find(template => template.id === request.templateId)
			?? request.templates.find(template => template.projectType === request.projectType)
			?? request.templates[0];
		this.projectType = initial?.projectType ?? 'workflow';
		this.templateId = initial?.id ?? '';
		this.dialog = this._register(new Dialog(layout.activeContainer, this.text('create'), [this.text('confirmCreate'), this.text('cancel')],
			createWorkbenchDialogOptions({
				type: 'none', cancelId: 1, extraClasses: ['studio-create-dialog'],
				renderBody: container => this.render(container),
				focusableElements: () => Array.from(this.form.querySelectorAll<HTMLElement>('input,button')).filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && !element.closest('[hidden]')),
				isExternalFocusAllowed: element => this.browsing && !!element.closest('.quick-input-widget'),
				buttonOptions: [{ styleButton: button => { this.createButton = button; button.label = this.text('confirmCreate'); button.enabled = false; } }],
			}, keybindings, layout, host)));
	}

	private label(key: string): string | undefined { return this.request.labels[key]; }
	private text(key: string): string { return this.request.labels[key] ?? key; }

	private input(parent: HTMLElement, key: string, options: { value?: string; placeholder?: string; onInput: () => void }): { field: HTMLElement; control: InputBox } {
		const field = append(parent, $('.studio-create-field'));
		const id = generateUuid();
		append(field, $('label', { for: id }, this.text(key)));
		const control = this._register(new InputBox(field, undefined, {
			ariaLabel: this.text(key),
			placeholder: options.placeholder,
			inputBoxStyles: defaultInputBoxStyles,
		}));
		control.inputElement.id = id;
		control.inputElement.dataset.field = key;
		control.value = options.value ?? '';
		this._register(addDisposableListener(control.inputElement, 'compositionstart', () => { this.composing = true; }));
		this._register(addDisposableListener(control.inputElement, 'compositionend', () => {
			this.composing = false;
			options.onInput();
		}));
		this._register(control.onDidChange(() => {
			if (this.composing) { return; }
			options.onInput();
		}));
		return { field, control };
	}

	private render(container: HTMLElement): void {
		this.form = append(container, $('.studio-create-form'));
		const types = append(this.form, $('fieldset.studio-create-types'));
		append(types, $('legend', undefined, this.text('projectType')));
		const typeTrack = append(types, $('.studio-create-segmented'));
		const fields = append(this.form, $('.studio-create-local'));
		const templates = append(fields, $('fieldset.studio-create-templates'));
		append(templates, $('legend', undefined, this.text('template')));
		const options = append(templates, $('.studio-create-options'));
		for (const type of ['workflow', 'bot', 'kanban']) {
			const label = append(typeTrack, $('label.studio-create-type'));
			const radio = append(label, $<HTMLInputElement>('input', { type: 'radio', name: 'projectType', value: type }));
			radio.checked = this.projectType === type;
			radio.tabIndex = radio.checked ? 0 : -1;
			append(label, $('img.studio-create-type-icon', { alt: '', src: studioProjectCardIcon(type)! })).setAttribute('aria-hidden', 'true');
			append(label, $('span', undefined, this.text(`type.${type}`)));
			this._register(addDisposableListener(radio, 'change', () => {
				if (!radio.checked) { return; }
				this.projectType = type;
				for (const input of types.querySelectorAll<HTMLInputElement>('input')) { input.tabIndex = input.checked ? 0 : -1; }
				this.renderTemplates(options);
				this.validate();
			}));
		}
		this.renderTemplates(options);
		const modes = append(fields, $('fieldset.studio-create-types.studio-create-modes'));
		append(modes, $('legend', undefined, this.text('dependencyMode')));
		const modeTrack = append(modes, $('.studio-create-segmented'));
		for (const mode of ['studio', 'fixed', 'npm'] as const) {
			const hint = this.label(`dependencyHint.${mode}`);
			const label = append(modeTrack, $('label.studio-create-type', hint ? { title: hint } : undefined));
			const radio = append(label, $<HTMLInputElement>('input', { type: 'radio', name: 'dependencyMode', value: mode }));
			radio.checked = this.dependencyMode === mode;
			radio.tabIndex = radio.checked ? 0 : -1;
			append(label, $('span', undefined, this.text(`dependency.${mode}`)));
			this._register(addDisposableListener(radio, 'change', () => {
				if (!radio.checked) { return; }
				this.dependencyMode = mode;
				for (const input of modes.querySelectorAll<HTMLInputElement>('input')) { input.tabIndex = input.checked ? 0 : -1; }
				this.updateModeHint();
				this.validate();
			}));
		}
		this.modeHint = append(modes, $('p.studio-create-mode-hint'));
		this.updateModeHint();

		const nameEntry = this.input(fields, 'projectName', {
			placeholder: this.label('projectNamePlaceholder'),
			onInput: () => {
				this.nameDirty = true;
				this.validate();
			},
		});
		this.nameField = nameEntry.field;
		this.name = nameEntry.control;

		const directory = append(fields, $('.studio-create-directory'));
		const parentEntry = this.input(directory, 'parentDirectory', {
			value: this.request.parentDirectory,
			placeholder: this.label('parentDirectoryPlaceholder'),
			onInput: () => {
				this.parentDirty = true;
				this.validate();
			},
		});
		this.parentField = parentEntry.field;
		this.parent = parentEntry.control;

		const browse = append(directory, $<HTMLButtonElement>('button.studio-create-browse', { type: 'button', title: this.text('browse'), 'aria-label': this.text('browse') }));
		append(browse, $('span.codicon.codicon-folder-opened')).setAttribute('aria-hidden', 'true');
		this._register(addDisposableListener(browse, 'click', async () => {
			if (this.browsing) { return; }
			this.browsing = true;
			browse.disabled = true;
			setActionLoading(browse, true);
			try {
				const selected = await this.commands.executeCommand<string | undefined>('studio.internalChooseProjectParent', this.parent.value);
				if (!this.closed && selected) {
					this.parentDirty = true;
					this.parent.value = selected;
					this.validate({ immediate: true });
				}
			} catch (error) {
				if (!this.closed) { this.setFeedback({ error: String(error), invalidField: 'parent' }); }
			} finally {
				this.browsing = false;
				browse.disabled = false;
				setActionLoading(browse, false);
				if (!this.closed) { this.parent.focus(); }
			}
		}));

		const feedback = append(this.form, $('.studio-create-feedback'));
		this.error = append(feedback, $('p.studio-create-error', { role: 'status', 'aria-live': 'polite' }));
		this.preview = append(feedback, $('p.studio-create-preview'));
		this.preview.hidden = true;

		this._register(addDisposableListener(this.form, 'keydown', event => {
			if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing && !this.composing
				&& (event.target === this.name.inputElement || event.target === this.parent.inputElement)) {
				event.preventDefault();
				event.stopPropagation();
				this.handleEnterSubmit();
			}
		}));
	}

	private updateModeHint(): void {
		const hint = this.label(`dependencyHint.${this.dependencyMode}`) ?? '';
		this.modeHint.textContent = hint;
		this.modeHint.hidden = !hint;
	}

	private renderTemplates(container: HTMLElement): void {
		this.choices.clear(); clearNode(container);
		const templates = this.request.templates.filter(template => template.projectType === this.projectType);
		if (!templates.some(template => template.id === this.templateId)) { this.templateId = templates[0]?.id ?? ''; }
		for (const template of templates) {
			const label = append(container, $('label.studio-create-template'));
			const radio = append(label, $<HTMLInputElement>('input', { type: 'radio', name: 'templateId', value: template.id }));
			radio.checked = template.id === this.templateId;
			radio.tabIndex = radio.checked ? 0 : -1;
			append(label, $('span.studio-create-template-radio')).setAttribute('aria-hidden', 'true');
			const details = append(label, $('span.studio-create-template-details'));
			append(details, $('span.studio-create-template-name', undefined, template.name));
			append(details, $('span.studio-create-template-kind', undefined, this.text(template.kind === 'starter' ? 'starter' : 'examples')));
			append(details, $('span.studio-create-template-description', undefined, template.description));
			this.choices.add(addDisposableListener(radio, 'change', () => {
				if (radio.checked) {
					this.templateId = template.id;
					for (const input of container.querySelectorAll<HTMLInputElement>('input')) { input.tabIndex = input.checked ? 0 : -1; }
					this.validate();
				}
			}));
		}
	}

	private inputValue(): ProjectCreationInput {
		return { templateId: this.templateId, name: this.name.value.trim(), parentDirectory: this.parent.value.trim(), dependencyMode: this.dependencyMode };
	}

	private validationKey(input: ProjectCreationInput): string {
		return `${input.parentDirectory}\0${input.name}`;
	}

	private localNameErrorMessage(issue: ProjectNameIssue): string {
		switch (issue) {
			case 'empty': return this.text('requiredName');
			case 'leading-dot': return this.label('nameLeadingDot') ?? this.label('invalidName') ?? 'Project name cannot start with a dot (.).';
			case 'trailing-dot': return this.label('nameTrailingDot') ?? this.label('invalidName') ?? 'Project name cannot end with a dot (.).';
			case 'invalid-chars': return this.label('nameInvalidChars') ?? this.label('invalidName') ?? 'Project name cannot contain path separators or reserved characters (<>:"/\\|?*).';
			case 'reserved': return this.label('nameReserved') ?? this.label('invalidName') ?? 'Project name cannot use a reserved system name.';
			case 'too-long': return this.label('nameTooLong') ?? this.label('invalidName') ?? 'Project name is too long (maximum 120 characters).';
		}
	}

	private setFeedback(state: { error?: string; validating?: boolean; invalidField?: 'name' | 'parent'; previewPath?: string }): void {
		this.nameField.classList.toggle('is-invalid', state.invalidField === 'name');
		this.parentField.classList.toggle('is-invalid', state.invalidField === 'parent');
		this.name.inputElement.setAttribute('aria-invalid', String(state.invalidField === 'name'));
		this.parent.inputElement.setAttribute('aria-invalid', String(state.invalidField === 'parent'));
		this.error.classList.toggle('is-validating', state.validating === true);
		if (state.validating) {
			this.error.replaceChildren(loadingStatus(this.text('validating')));
			this.preview.textContent = '';
			this.preview.hidden = true;
			return;
		}
		this.error.textContent = state.error ?? '';
		if (!state.error && state.previewPath) {
			const template = this.label('createLocation');
			this.preview.textContent = template ? template.replace('{0}', state.previewPath) : state.previewPath;
			this.preview.title = state.previewPath;
			this.preview.hidden = false;
		} else {
			this.preview.textContent = '';
			this.preview.removeAttribute('title');
			this.preview.hidden = true;
		}
	}

	private handleEnterSubmit(): void {
		if (this.createButton?.enabled) {
			this.createButton.element.click();
			return;
		}
		const input = this.inputValue();
		if (!input.name) {
			this.nameDirty = true;
			this.validate();
			this.name.focus();
			return;
		}
		if (!input.parentDirectory) {
			this.parentDirty = true;
			this.validate();
			this.parent.focus();
			return;
		}
		if (validateProjectNameLocally(input.name)) {
			this.nameDirty = true;
			this.validate();
			this.name.focus();
			return;
		}
		if (this.lastValidated?.key === this.validationKey(input)) {
			if (!this.lastValidated.error && input.templateId && this.createButton) {
				this.createButton.enabled = true;
				this.createButton.element.click();
			}
			return;
		}
		this.validate({ immediate: true, submitOnSuccess: true });
	}

	private validate(options?: { immediate?: boolean; submitOnSuccess?: boolean }): void {
		clearTimeout(this.timer);
		clearTimeout(this.loadingTimer);
		const revision = ++this.revision;
		const input = this.inputValue();
		const nameIssue = validateProjectNameLocally(input.name);
		if (nameIssue === 'empty') {
			if (this.createButton) { this.createButton.enabled = false; }
			if (this.nameDirty) {
				this.setFeedback({ error: this.localNameErrorMessage('empty'), invalidField: 'name' });
			} else if (!input.parentDirectory && this.parentDirty) {
				this.setFeedback({ error: this.text('requiredParent'), invalidField: 'parent' });
			} else {
				this.setFeedback({});
			}
			return;
		}
		if (nameIssue) {
			if (this.createButton) { this.createButton.enabled = false; }
			this.setFeedback({ error: this.localNameErrorMessage(nameIssue), invalidField: 'name' });
			return;
		}
		if (!input.parentDirectory) {
			if (this.createButton) { this.createButton.enabled = false; }
			this.setFeedback({ error: this.text('requiredParent'), invalidField: 'parent' });
			return;
		}
		if (!input.templateId) {
			if (this.createButton) { this.createButton.enabled = false; }
			this.setFeedback({});
			return;
		}
		const key = this.validationKey(input);
		const previewPath = joinProjectDestination(input.parentDirectory, input.name);
		if (!options?.immediate && this.lastValidated?.key === key) {
			const cached = this.lastValidated;
			this.setFeedback(cached.error
				? { error: cached.error, invalidField: cached.code === 'invalid-parent' ? 'parent' : 'name' }
				: { previewPath });
			if (this.createButton) { this.createButton.enabled = !cached.error; }
			if (options?.submitOnSuccess && !cached.error && this.createButton?.enabled) {
				this.createButton.element.click();
			}
			return;
		}

		if (this.createButton) { this.createButton.enabled = false; }
		this.setFeedback({ previewPath });

		const run = async () => {
			this.loadingTimer = setTimeout(() => {
				if (!this.closed && revision === this.revision) {
					this.setFeedback({ validating: true });
				}
			}, VALIDATING_INDICATOR_DELAY_MS);
			let error: string | undefined;
			let code: string | undefined;
			try {
				const result = await this.commands.executeCommand<{ error?: string; code?: string }>('studio.internalValidateProjectCreation', input);
				error = result?.error;
				code = result?.code;
			} catch (reason) {
				error = String(reason);
			} finally {
				clearTimeout(this.loadingTimer);
			}
			if (this.closed || revision !== this.revision) { return; }
			this.lastValidated = { key, error, code };
			this.setFeedback(error
				? { error, invalidField: code === 'invalid-parent' ? 'parent' : 'name' }
				: { previewPath });
			if (this.createButton) { this.createButton.enabled = !error; }
			if (options?.submitOnSuccess && !error && this.createButton?.enabled) {
				this.createButton.element.click();
			}
		};

		if (options?.immediate) {
			void run();
		} else {
			this.timer = setTimeout(() => { void run(); }, VALIDATION_DEBOUNCE_MS);
		}
	}

	async show(): Promise<ProjectCreationInput | undefined> {
		const result = this.dialog.show();
		this.name.focus();
		const { button } = await result;
		return button === 0 ? this.inputValue() : undefined;
	}

	override dispose(): void {
		this.closed = true; ++this.revision; clearTimeout(this.timer); clearTimeout(this.loadingTimer);
		super.dispose();
	}
}
