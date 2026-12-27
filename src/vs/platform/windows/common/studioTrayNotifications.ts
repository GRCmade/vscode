/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const studioTrayIcons = ['library', 'store', 'collaboration', 'system', 'security', 'billing', 'models', 'chat', 'download', 'update', 'success', 'failure', 'attention'] as const;
export type StudioTrayIcon = typeof studioTrayIcons[number];

export interface IStudioTrayNotification {
	readonly id: string;
	readonly title: string;
	readonly detail?: string;
	readonly icon: StudioTrayIcon;
	readonly time?: number;
	readonly chatCount?: number;
}

export interface IStudioTrayNotifications {
	readonly count: number;
	readonly canMarkRead: boolean;
	readonly items: readonly IStudioTrayNotification[];
}

export const studioTrayPreviewLimit = 12;

export const emptyStudioTrayNotifications: IStudioTrayNotifications = { count: 0, canMarkRead: false, items: [] };

export type StudioTrayNotificationAction = 'markAllRead' | 'clearRead' | 'openCenter' | { readonly open: string };

export interface IStudioTrayPreview extends IStudioTrayNotifications {
	readonly language: string;
	readonly platform: 'mac' | 'win' | 'linux';
	readonly layout: {
		readonly header: number;
		readonly row: number;
		readonly footer: number;
		readonly inset: number;
		readonly padding: number;
	};
	readonly labels: {
		readonly title: string;
		readonly center: string;
		readonly chatOnly: string;
		readonly now: string;
		readonly yesterday: string;
		readonly readAll: string;
		readonly reading: string;
		readonly noPreview: string;
		readonly openFailed: string;
		readonly failed: string;
	};
}
