/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** Only a library identity may cross the window boundary. The destination requests its own preview. */
export interface IStudioRemoteProject {
	readonly owner: string;
	readonly id: string;
	readonly name: string;
	readonly type?: 'bot' | 'workflow' | 'kanban';
}

export function studioRemoteProject(value: unknown): IStudioRemoteProject | undefined {
	if (!value || typeof value !== 'object') { return undefined; }
	const { owner, id, name, type } = value as Partial<IStudioRemoteProject>;
	if (typeof owner !== 'string' || !/^[a-f\d]{64}$/.test(owner)
		|| typeof id !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(id)
		|| typeof name !== 'string' || !name.trim() || name.length > 120
		|| type !== undefined && type !== 'bot' && type !== 'workflow' && type !== 'kanban') {
		return undefined;
	}
	return { owner, id, name: name.trim(), type };
}
