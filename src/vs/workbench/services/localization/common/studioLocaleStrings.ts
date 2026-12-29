/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { language } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';

const defaults = {
	filesCommands: localize('studio.filesCommands', "Files and Commands"),
	sidebar: localize('studio.sidebar', "Toggle Side Bar"),
	files: localize('studio.files', "Files"),
	search: localize('studio.search', "Search"),
	changes: localize('studio.changes', "Changes"),
	run: localize('studio.run', "Run"),
	extensions: localize('studio.extensions', "Extensions"),
	project: localize('studio.project', "Project"),
	projectDetails: localize('studio.projectDetails', "Project Details"),
	projectAssistant: localize('studio.projectAssistant', "steamharness assistant"),
	runProject: localize('studio.runProject', "Run Project"),
	runSteam: localize('studio.runSteam', "Run in Steam Mode"),
	hideSecondary: localize('studio.hideSecondary', "Hide Secondary Side Bar"),
	signIn: localize('studio.signIn', "Sign In"),
	loadingProject: localize('studio.release.loading', "Loading project..."),
	remoteExecution: localize('studio.project.remoteExecution', "Runs remotely"),
	showTools: localize('studio.release.showTools', "Show Tools"),
	hideTools: localize('studio.release.hideTools', "Hide Tools"),
	writeFailed: localize('studio.locale.writeFailed', "Unable to save display language."),
	unsupported: localize('studio.locale.unsupported', "Unsupported display language."),
	unavailable: localize('studio.locale.unavailable', "The selected language pack is unavailable. Please try again."),
	system: localize('studio.locale.system', "System Language"),
	restart: localize('studio.locale.restart', "&&Restart"),
	restartMessage: localize('studio.locale.restartMessage', "Restart {0} to switch to {1}?"),
	restartDetail: localize('studio.locale.restartDetail', "To change the display language to {0}, {1} needs to restart."),
};

// Studio-specific messages are not included in upstream language packs.
const chinese: typeof defaults = {
	filesCommands: '文件与命令',
	sidebar: '切换侧栏',
	files: '文件',
	search: '搜索',
	changes: '变更',
	run: '运行',
	extensions: '扩展',
	project: '项目',
	projectDetails: '项目详情',
	projectAssistant: 'steamharness 助手',
	runProject: '运行项目',
	runSteam: '以 Steam 运行',
	hideSecondary: '隐藏辅助侧栏',
	signIn: '登录',
	loadingProject: "正在加载项目…",
	remoteExecution: '远程执行',
	showTools: "显示工具区",
	hideTools: "隐藏工具区",
	writeFailed: "无法保存显示语言。",
	unsupported: "不支持此显示语言。",
	unavailable: "所选语言包暂不可用，请重试。",
	system: "系统语言",
	restart: "重启(&&R)",
	restartMessage: "是否重启 {0} 以切换为{1}？",
	restartDetail: "需要重启 {1} 才能将显示语言切换为{0}。",
};

export const studioLocaleStrings = language === 'zh-cn' ? chinese : defaults;
