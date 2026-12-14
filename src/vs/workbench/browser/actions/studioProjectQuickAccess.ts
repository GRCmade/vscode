/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../base/common/codicons.js';
import { getNLSLanguage } from '../../../nls.js';
import { Action2, IMenuService, MenuId, MenuItemAction, registerAction2 } from '../../../platform/actions/common/actions.js';
import { ContextKeyExpr, IContextKeyService } from '../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../../platform/quickinput/common/quickInput.js';

export const studioProjectActionsCommand = 'studio.showProjectActions';
export const studioProjectActionsContext = ContextKeyExpr.has('studio.projectAvailable');
export const studioProjectActionsMenuGroup = '0_studio';

export function studioProjectActionsLabel(): string {
	return getNLSLanguage()?.startsWith('zh') ? '项目操作' : 'Project Actions';
}

registerAction2(class StudioProjectQuickAccess extends Action2 {
	constructor() {
		super({
			id: studioProjectActionsCommand,
			title: studioProjectActionsLabel(),
			icon: Codicon.search,
			precondition: studioProjectActionsContext,
			menu: { id: MenuId.CommandCenterCenter, order: 100, when: studioProjectActionsContext },
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const menuService = accessor.get(IMenuService);
		const contextKeys = accessor.get(IContextKeyService);
		const quickInput = accessor.get(IQuickInputService);
		const availableActions = () => {
			if (!contextKeys.contextMatchesRules(studioProjectActionsContext)) { return []; }
			const actions = [MenuId.MenubarStudioRunMenu, MenuId.TitleBarAdjacentCenter].flatMap(menu =>
				menuService.getMenuActions(menu, contextKeys).find(([group]) => group === studioProjectActionsMenuGroup)?.[1] ?? []);
			return actions.filter((action): action is MenuItemAction => action instanceof MenuItemAction && action.enabled);
		};
		const items = availableActions().map(action => ({ id: action.id, label: action.label, iconClass: action.class }));
		if (!items.length) { return; }
		const selected = await quickInput.pick(items, {
			placeHolder: getNLSLanguage()?.startsWith('zh') ? '搜索项目操作' : 'Search project actions',
			sortByLabel: false,
		});
		if (selected) { await availableActions().find(action => action.id === selected.id)?.run(); }
	}
});
