/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { join } from '../common/path.js';
import { promises } from 'fs';
import { createHash } from 'crypto';
import { mark } from '../common/performance.js';
import { ILanguagePacks, INLSConfiguration } from '../../nls.js';
import { Promises } from './pfs.js';
import type { IBuiltInExtension } from '../common/product.js';

export interface IResolveNLSConfigurationContext {

	/**
	 * Location where `nls.messages.json` and `nls.keys.json` are stored.
	 */
	readonly nlsMetadataPath: string;

	/**
	 * Precomputed identity of the commit and NLS tables, supplied by packaged products.
	 */
	readonly nlsMetadataHash?: string;

	/** System extensions declared by the distribution, available before the user profile is loaded. */
	readonly builtInExtensions?: readonly IBuiltInExtension[];

	/**
	 * Path to the user data directory. Used as a cache for
	 * language packs converted to the format we need.
	 */
	readonly userDataPath: string;

	/**
	 * Commit of the running application. Can be `undefined`
	 * when not built.
	 */
	readonly commit: string | undefined;

	/**
	 * Locale as defined in `argv.json` or `app.getLocale()`.
	 */
	readonly userLocale: string;

	/**
	 * Locale as defined by the OS (e.g. `app.getPreferredSystemLanguages()`).
	 */
	readonly osLocale: string;
}

export async function resolveNLSConfiguration({ userLocale, osLocale, userDataPath, commit, nlsMetadataPath, nlsMetadataHash, builtInExtensions }: IResolveNLSConfigurationContext): Promise<INLSConfiguration> {
	mark('code/willGenerateNls');
	const sourceBuild = !!process.env['VSCODE_DEV'];

	if (
		userLocale === 'pseudo' ||
		userLocale.startsWith('en') ||
		(!sourceBuild && !commit) ||
		!userDataPath
	) {
		return defaultNLSConfiguration(userLocale, osLocale, nlsMetadataPath);
	}

	try {
		const [installedLanguagePacks, bundledLanguagePacks] = await Promise.all([
			getLanguagePackConfigurations(userDataPath),
			readBundledLanguagePacks(nlsMetadataPath, builtInExtensions),
		]);
		const languagePacks = { ...installedLanguagePacks, ...bundledLanguagePacks };

		const locale = userLocale.toLowerCase().replace(/^zh-hans(?:-|$).*/, 'zh-cn');
		const resolvedLanguage = resolveLanguagePackLanguage(languagePacks, locale)
			?? (locale.split('-')[0] === 'zh' && bundledLanguagePacks['zh-cn'] ? 'zh-cn' : undefined);
		if (!resolvedLanguage) {
			return defaultNLSConfiguration(userLocale, osLocale, nlsMetadataPath);
		}

		const languagePack = languagePacks[resolvedLanguage];
		const mainLanguagePackPath = languagePack?.translations?.['vscode'];
		if (
			!languagePack ||
			typeof languagePack.hash !== 'string' ||
			!languagePack.translations ||
			typeof mainLanguagePackPath !== 'string' ||
			!(await Promises.exists(mainLanguagePackPath))
		) {
			return defaultNLSConfiguration(userLocale, osLocale, nlsMetadataPath);
		}

		const languagePackId = `${languagePack.hash}.${resolvedLanguage}`;
		const globalLanguagePackCachePath = join(userDataPath, 'clp', languagePackId);
		// Source identifiers don't depend on build order or the current commit.
		const commitLanguagePackCachePath = join(globalLanguagePackCachePath, sourceBuild ? 'source' : (nlsMetadataHash ?? commit!));
		const languagePackMessagesFile = join(commitLanguagePackCachePath, 'nls.messages.json');
		const translationsConfigFile = join(globalLanguagePackCachePath, 'tcf.json');
		const languagePackCorruptMarkerFile = join(globalLanguagePackCachePath, 'corrupted.info');

		if (await Promises.exists(languagePackCorruptMarkerFile)) {
			await promises.rm(globalLanguagePackCachePath, { recursive: true, force: true, maxRetries: 3 }); // delete corrupted cache folder
		}

		const result: INLSConfiguration = {
			userLocale,
			osLocale,
			resolvedLanguage,
			defaultMessagesFile: join(nlsMetadataPath, 'nls.messages.json'),
			languagePack: {
				translationsConfigFile,
				messagesFile: languagePackMessagesFile,
				corruptMarkerFile: languagePackCorruptMarkerFile
			},

			// NLS: below properties are a relic from old times only used by vscode-nls and deprecated
			locale: userLocale,
			availableLanguages: { '*': resolvedLanguage },
			_languagePackId: languagePackId,
			_languagePackSupport: true,
			_translationsConfigFile: translationsConfigFile,
			_cacheRoot: globalLanguagePackCachePath,
			_resolvedLanguagePackCoreLocation: commitLanguagePackCachePath,
			_corruptedFile: languagePackCorruptMarkerFile
		};

		if (await Promises.exists(languagePackMessagesFile)) {
			touch(commitLanguagePackCachePath).catch(() => { }); // We don't wait for this. No big harm if we can't touch
			mark('code/didGenerateNls');
			return result;
		}

		if (sourceBuild) {
			const pack: { contents: Record<string, Record<string, string>> } = JSON.parse(await promises.readFile(mainLanguagePackPath, 'utf-8'));
			const messages: Record<string, string> = Object.create(null);
			for (const [moduleId, translations] of Object.entries(pack.contents)) {
				for (const [key, translation] of Object.entries(translations)) {
					if (typeof translation === 'string' && translation.length > 0) {
						messages[`${moduleId}#${key}`] = translation;
					}
				}
			}
			await promises.mkdir(commitLanguagePackCachePath, { recursive: true });
			await Promise.all([
				promises.writeFile(languagePackMessagesFile, JSON.stringify(messages), 'utf-8'),
				promises.writeFile(translationsConfigFile, JSON.stringify(languagePack.translations), 'utf-8')
			]);
			mark('code/didGenerateNls');
			return result;
		}

		const [
			nlsDefaultKeys,
			nlsDefaultMessages,
			nlsPackdata
		]:
			[Array<[string, string[]]>, string[], { contents: Record<string, Record<string, string>> }]
			//      ^moduleId ^nlsKeys                               ^moduleId      ^nlsKey ^nlsValue
			= await Promise.all([
				promises.readFile(join(nlsMetadataPath, 'nls.keys.json'), 'utf-8').then(content => JSON.parse(content)),
				promises.readFile(join(nlsMetadataPath, 'nls.messages.json'), 'utf-8').then(content => JSON.parse(content)),
				promises.readFile(mainLanguagePackPath, 'utf-8').then(content => JSON.parse(content)),
			]);

		const nlsResult: string[] = [];

		// We expect NLS messages to be in a flat array in sorted order as they
		// where produced during build time. We use `nls.keys.json` to know the
		// right order and then lookup the related message from the translation.
		// If a translation does not exist, we fallback to the default message.

		let nlsIndex = 0;
		for (const [moduleId, nlsKeys] of nlsDefaultKeys) {
			const moduleTranslations = nlsPackdata.contents[moduleId];
			for (const nlsKey of nlsKeys) {
				nlsResult.push(moduleTranslations?.[nlsKey] || nlsDefaultMessages[nlsIndex]);
				nlsIndex++;
			}
		}

		await promises.mkdir(commitLanguagePackCachePath, { recursive: true });

		await Promise.all([
			promises.writeFile(languagePackMessagesFile, JSON.stringify(nlsResult), 'utf-8'),
			promises.writeFile(translationsConfigFile, JSON.stringify(languagePack.translations), 'utf-8')
		]);

		mark('code/didGenerateNls');

		return result;
	} catch (error) {
		console.error('Generating translation files failed.', error);
	}

	return defaultNLSConfiguration(userLocale, osLocale, nlsMetadataPath);
}

/** Read product language packs from the application, independently of the user extension registry. */
export async function readBundledLanguagePacks(nlsMetadataPath: string, builtInExtensions: readonly IBuiltInExtension[] | undefined): Promise<ILanguagePacks> {
	const extensionsPath = process.env['VSCODE_DEV']
		? join(nlsMetadataPath, '..', '.build', 'builtInExtensions')
		: join(nlsMetadataPath, '..', 'extensions');
	const packs: ILanguagePacks = Object.create(null);
	for (const extension of builtInExtensions ?? []) {
		const language = extension.languagePack;
		if (!language || !extension.sha256) {
			continue;
		}
		const extensionPath = join(extensionsPath, extension.name);
		try {
			const manifest: { contributes?: { localizations?: { languageId: string; translations: { id: string; path: string }[] }[] } } =
				JSON.parse(await promises.readFile(join(extensionPath, 'package.json'), 'utf8'));
			const localization = manifest.contributes?.localizations?.find(item => item.languageId === language.id);
			const translations = Object.fromEntries(localization?.translations.map(({ id, path }) => [id, join(extensionPath, path)]) ?? []);
			if (!translations.vscode || !await Promises.exists(translations.vscode)) {
				continue;
			}
			packs[language.id] = {
				// Extension translations are cached as absolute paths. Include the install location so moves and Web deployments cannot reuse stale paths.
				hash: createHash('sha256').update(extension.sha256).update(extensionPath).digest('hex'),
				label: language.label,
				extensions: [{ extensionIdentifier: { id: extension.name.toLowerCase() }, version: extension.version }],
				translations,
			};
		} catch {
			// A damaged application payload must still be able to start with English or a separately installed pack.
		}
	}
	return packs;
}

/**
 * The `languagepacks.json` file is a JSON file that contains all metadata
 * about installed language extensions per language. Specifically, for
 * core (`vscode`) and all extensions it supports, it points to the related
 * translation files.
 *
 * The file is updated whenever a new language pack is installed or removed.
 */
async function getLanguagePackConfigurations(userDataPath: string): Promise<ILanguagePacks | undefined> {
	const configFile = join(userDataPath, 'languagepacks.json');
	try {
		return JSON.parse(await promises.readFile(configFile, 'utf-8'));
	} catch (err) {
		return undefined; // Do nothing. If we can't read the file we have no language pack config.
	}
}

function resolveLanguagePackLanguage(languagePacks: ILanguagePacks, locale: string | undefined): string | undefined {
	try {
		while (locale) {
			if (languagePacks[locale]) {
				return locale;
			}

			const index = locale.lastIndexOf('-');
			if (index > 0) {
				locale = locale.substring(0, index);
			} else {
				return undefined;
			}
		}
	} catch (error) {
		console.error('Resolving language pack configuration failed.', error);
	}

	return undefined;
}

function defaultNLSConfiguration(userLocale: string, osLocale: string, nlsMetadataPath: string): INLSConfiguration {
	mark('code/didGenerateNls');

	return {
		userLocale,
		osLocale,
		resolvedLanguage: 'en',
		defaultMessagesFile: join(nlsMetadataPath, 'nls.messages.json'),

		// NLS: below 2 are a relic from old times only used by vscode-nls and deprecated
		locale: userLocale,
		availableLanguages: {}
	};
}

//#region fs helpers

function touch(path: string): Promise<void> {
	const date = new Date();

	return promises.utimes(path, date, date);
}

//#endregion
