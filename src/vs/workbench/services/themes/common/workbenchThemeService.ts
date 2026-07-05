/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { refineServiceDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { Event } from '../../../../base/common/event.js';
import { Color } from '../../../../base/common/color.js';
import { IColorTheme, IThemeService, IFileIconTheme, IProductIconTheme } from '../../../../platform/theme/common/themeService.js';
import { ConfigurationTarget } from '../../../../platform/configuration/common/configuration.js';
import { isBoolean, isString } from '../../../../base/common/types.js';
import { IconContribution, IconDefinition } from '../../../../platform/theme/common/iconRegistry.js';
import { ColorScheme, ThemeTypeSelector } from '../../../../platform/theme/common/theme.js';

export const IWorkbenchThemeService = refineServiceDecorator<IThemeService, IWorkbenchThemeService>(IThemeService);

export const THEME_SCOPE_OPEN_PAREN = '[';
export const THEME_SCOPE_CLOSE_PAREN = ']';
export const THEME_SCOPE_WILDCARD = '*';

export const themeScopeRegex = /\[(.+?)\]/g;

export enum ThemeSettings {
	COLOR_THEME = 'workbench.colorTheme',
	FILE_ICON_THEME = 'workbench.iconTheme',
	PRODUCT_ICON_THEME = 'workbench.productIconTheme',
	COLOR_CUSTOMIZATIONS = 'workbench.colorCustomizations',
	TOKEN_COLOR_CUSTOMIZATIONS = 'editor.tokenColorCustomizations',
	SEMANTIC_TOKEN_COLOR_CUSTOMIZATIONS = 'editor.semanticTokenColorCustomizations',

	PREFERRED_DARK_THEME = 'workbench.preferredDarkColorTheme',
	PREFERRED_LIGHT_THEME = 'workbench.preferredLightColorTheme',
	PREFERRED_HC_DARK_THEME = 'workbench.preferredHighContrastColorTheme', /* id kept for compatibility reasons */
	PREFERRED_HC_LIGHT_THEME = 'workbench.preferredHighContrastLightColorTheme',
	DETECT_COLOR_SCHEME = 'window.autoDetectColorScheme',
	DETECT_HC = 'window.autoDetectHighContrast',

	SYSTEM_COLOR_THEME = 'window.systemColorTheme'
}

export namespace ThemeSettingDefaults {
	// NEXUS PATCH
	export const COLOR_THEME_DARK = 'Nexus Dark';
	export const COLOR_THEME_LIGHT = 'Nexus Light';
	export const COLOR_THEME_HC_DARK = 'Default High Contrast';
	export const COLOR_THEME_HC_LIGHT = 'Default High Contrast Light';

	export const FILE_ICON_THEME = 'vs-seti';
	export const PRODUCT_ICON_THEME = 'Default';
}

/**
 * Migrates legacy theme settings IDs to their current equivalents.
 * Theme IDs were simplified: "Default" prefix was removed from built-in themes,
 * and "Experimental" prefix was replaced when VS Code themes became GA.
 */
export function migrateThemeSettingsId(settingsId: string): string {
	switch (settingsId) {
		case 'Default Dark Modern': return 'Dark Modern';
		case 'Default Light Modern': return 'Light Modern';
		case 'Default Dark+': return 'Dark+';
		case 'Default Light+': return 'Light+';
		case 'Experimental Dark':
		case 'VS Code Dark':
			return ThemeSettingDefaults.COLOR_THEME_DARK;
		case 'Experimental Light':
		case 'VS Code Light':
			return ThemeSettingDefaults.COLOR_THEME_LIGHT;
	}
	return settingsId;
}

export const COLOR_THEME_DARK_INITIAL_COLORS = {
	'actionBar.toggledBackground': '#262626',
	'activityBar.activeBorder': '#e5e5e5',
	'activityBar.background': '#171717',
	'activityBar.border': '#ffffff1a',
	'activityBar.foreground': '#fafafa',
	'activityBar.inactiveForeground': '#737373',
	'activityBarBadge.background': '#e5e5e5',
	'activityBarBadge.foreground': '#171717',
	'badge.background': '#262626',
	'badge.foreground': '#fafafa',
	'button.background': '#e5e5e5',
	'button.border': '#00000000',
	'button.foreground': '#171717',
	'button.hoverBackground': '#ffffff',
	'button.secondaryBackground': '#262626',
	'button.secondaryForeground': '#fafafa',
	'button.secondaryHoverBackground': '#333333',
	'chat.slashCommandBackground': '#26477866',
	'chat.slashCommandForeground': '#85B6FF',
	'chat.editedFileForeground': '#E2C08D',
	'checkbox.background': '#262626',
	'checkbox.border': '#ffffff26',
	'debugToolBar.background': '#171717',
	'descriptionForeground': '#a1a1a1',
	'dropdown.background': '#262626',
	'dropdown.border': '#ffffff26',
	'dropdown.foreground': '#fafafa',
	'dropdown.listBackground': '#171717',
	'editor.background': '#0a0a0a',
	'editor.findMatchBackground': '#9E6A03',
	'editor.foreground': '#d4d4d4',
	'editor.inactiveSelectionBackground': '#ffffff14',
	'editor.selectionHighlightBackground': '#ADD6FF26',
	'editorGroup.border': '#ffffff1a',
	'editorGroupHeader.tabsBackground': '#171717',
	'editorGroupHeader.tabsBorder': '#ffffff1a',
	'editorGutter.addedBackground': '#2EA043',
	'editorGutter.deletedBackground': '#F85149',
	'editorGutter.modifiedBackground': '#0078D4',
	'editorIndentGuide.activeBackground1': '#ffffff33',
	'editorIndentGuide.background1': '#ffffff14',
	'editorLineNumber.activeForeground': '#a1a1a1',
	'editorLineNumber.foreground': '#525252',
	'editorOverviewRuler.border': '#00000000',
	'editorWidget.background': '#171717',
	'errorForeground': '#ff6467',
	'focusBorder': '#737373',
	'foreground': '#fafafa',
	'icon.foreground': '#a1a1a1',
	'input.background': '#262626',
	'input.border': '#ffffff26',
	'input.foreground': '#fafafa',
	'input.placeholderForeground': '#737373',
	'inputOption.activeBackground': '#404040',
	'inputOption.activeBorder': '#737373',
	'keybindingLabel.foreground': '#fafafa',
	'list.activeSelectionIconForeground': '#FFF',
	'list.dropBackground': '#26262699',
	'menu.background': '#171717',
	'menu.border': '#ffffff1a',
	'menu.foreground': '#fafafa',
	'menu.selectionBackground': '#262626',
	'menu.separatorBackground': '#ffffff1a',
	'notificationCenterHeader.background': '#171717',
	'notificationCenterHeader.foreground': '#fafafa',
	'notifications.background': '#171717',
	'notifications.border': '#ffffff1a',
	'notifications.foreground': '#fafafa',
	'panel.background': '#0a0a0a',
	'panel.border': '#ffffff1a',
	'panelInput.border': '#ffffff26',
	'panelTitle.activeBorder': '#e5e5e5',
	'panelTitle.activeForeground': '#fafafa',
	'panelTitle.inactiveForeground': '#737373',
	'peekViewEditor.background': '#171717',
	'peekViewEditor.matchHighlightBackground': '#BB800966',
	'peekViewResult.background': '#171717',
	'peekViewResult.matchHighlightBackground': '#BB800966',
	'pickerGroup.border': '#ffffff1a',
	'ports.iconRunningProcessForeground': '#369432',
	'progressBar.background': '#e5e5e5',
	'quickInput.background': '#171717',
	'quickInput.foreground': '#fafafa',
	'settings.dropdownBackground': '#262626',
	'settings.dropdownBorder': '#ffffff26',
	'settings.headerForeground': '#fafafa',
	'settings.modifiedItemIndicator': '#e5e5e5',
	'sideBar.background': '#171717',
	'sideBar.border': '#ffffff1a',
	'sideBar.foreground': '#d4d4d4',
	'sideBarSectionHeader.background': '#171717',
	'sideBarSectionHeader.border': '#ffffff1a',
	'sideBarSectionHeader.foreground': '#a1a1a1',
	'sideBarTitle.foreground': '#fafafa',
	'statusBar.background': '#171717',
	'statusBar.border': '#ffffff1a',
	'statusBar.debuggingBackground': '#1447e6',
	'statusBar.debuggingForeground': '#fafafa',
	'statusBar.focusBorder': '#737373',
	'statusBar.foreground': '#a1a1a1',
	'statusBar.noFolderBackground': '#171717',
	'statusBarItem.focusBorder': '#737373',
	'statusBarItem.prominentBackground': '#262626',
	'statusBarItem.remoteBackground': '#262626',
	'statusBarItem.remoteForeground': '#fafafa',
	'tab.activeBackground': '#0a0a0a',
	'tab.activeBorder': '#00000000',
	'tab.activeBorderTop': '#e5e5e5',
	'tab.activeForeground': '#fafafa',
	'tab.border': '#ffffff1a',
	'tab.hoverBackground': '#1f1f1f',
	'tab.inactiveBackground': '#171717',
	'tab.inactiveForeground': '#737373',
	'tab.lastPinnedBorder': '#ccc3',
	'tab.selectedBackground': '#0a0a0a',
	'tab.selectedBorderTop': '#e5e5e5',
	'tab.selectedForeground': '#fafafa',
	'tab.unfocusedActiveBorder': '#00000000',
	'tab.unfocusedActiveBorderTop': '#404040',
	'tab.unfocusedHoverBackground': '#1f1f1f',
	'terminal.foreground': '#d4d4d4',
	'terminal.inactiveSelectionBackground': '#3A3D41',
	'terminal.tab.activeBorder': '#e5e5e5',
	'textBlockQuote.background': '#171717',
	'textBlockQuote.border': '#ffffff1a',
	'textCodeBlock.background': '#262626',
	'textLink.activeForeground': '#ffffff',
	'textLink.foreground': '#e5e5e5',
	'textPreformat.background': '#262626',
	'textPreformat.foreground': '#e5e5e5',
	'textSeparator.foreground': '#ffffff1a',
	'titleBar.activeBackground': '#171717',
	'titleBar.activeForeground': '#fafafa',
	'titleBar.border': '#ffffff1a',
	'titleBar.inactiveBackground': '#171717',
	'titleBar.inactiveForeground': '#737373',
	'welcomePage.progress.foreground': '#e5e5e5',
	'welcomePage.tileBackground': '#171717',
	'widget.border': '#ffffff1a'
};

export const COLOR_THEME_LIGHT_INITIAL_COLORS = {
	'actionBar.toggledBackground': '#e5e5e5',
	'activityBar.activeBorder': '#171717',
	'activityBar.background': '#fafafa',
	'activityBar.border': '#e5e5e5',
	'activityBar.foreground': '#171717',
	'activityBar.inactiveForeground': '#a1a1a1',
	'activityBarBadge.background': '#171717',
	'activityBarBadge.foreground': '#fafafa',
	'badge.background': '#f5f5f5',
	'badge.foreground': '#171717',
	'button.background': '#171717',
	'button.border': '#00000000',
	'button.foreground': '#fafafa',
	'button.hoverBackground': '#2e2e2e',
	'button.secondaryBackground': '#f5f5f5',
	'button.secondaryForeground': '#171717',
	'button.secondaryHoverBackground': '#e5e5e5',
	'chat.slashCommandBackground': '#ADCEFF7A',
	'chat.slashCommandForeground': '#26569E',
	'chat.editedFileForeground': '#895503',
	'checkbox.background': '#ffffff',
	'checkbox.border': '#e5e5e5',
	'descriptionForeground': '#737373',
	'diffEditor.unchangedRegionBackground': '#f8f8f8',
	'dropdown.background': '#ffffff',
	'dropdown.border': '#e5e5e5',
	'dropdown.foreground': '#0a0a0a',
	'dropdown.listBackground': '#ffffff',
	'editor.background': '#ffffff',
	'editor.foreground': '#262626',
	'editor.inactiveSelectionBackground': '#0000000a',
	'editor.selectionHighlightBackground': '#ADD6FF80',
	'editorGroup.border': '#e5e5e5',
	'editorGroupHeader.tabsBackground': '#fafafa',
	'editorGroupHeader.tabsBorder': '#e5e5e5',
	'editorGutter.addedBackground': '#2EA043',
	'editorGutter.deletedBackground': '#F85149',
	'editorGutter.modifiedBackground': '#005FB8',
	'editorIndentGuide.activeBackground1': '#00000026',
	'editorIndentGuide.background1': '#0000000d',
	'editorLineNumber.activeForeground': '#525252',
	'editorLineNumber.foreground': '#a1a1a1',
	'editorOverviewRuler.border': '#00000000',
	'editorSuggestWidget.background': '#F8F8F8',
	'editorWidget.background': '#ffffff',
	'errorForeground': '#e7000b',
	'focusBorder': '#a1a1a1',
	'foreground': '#0a0a0a',
	'icon.foreground': '#737373',
	'input.background': '#ffffff',
	'input.border': '#e5e5e5',
	'input.foreground': '#0a0a0a',
	'input.placeholderForeground': '#a1a1a1',
	'inputOption.activeBackground': '#e5e5e5',
	'inputOption.activeBorder': '#a1a1a1',
	'inputOption.activeForeground': '#0a0a0a',
	'keybindingLabel.foreground': '#171717',
	'list.activeSelectionBackground': '#f5f5f5',
	'list.activeSelectionForeground': '#0a0a0a',
	'list.activeSelectionIconForeground': '#000000',
	'list.focusAndSelectionOutline': '#005FB8',
	'list.hoverBackground': '#0000000a',
	'menu.border': '#e5e5e5',
	'menu.selectionBackground': '#f5f5f5',
	'menu.selectionForeground': '#0a0a0a',
	'notebook.cellBorderColor': '#E5E5E5',
	'notebook.selectedCellBackground': '#C8DDF150',
	'notificationCenterHeader.background': '#ffffff',
	'notificationCenterHeader.foreground': '#0a0a0a',
	'notifications.background': '#ffffff',
	'notifications.border': '#e5e5e5',
	'notifications.foreground': '#0a0a0a',
	'panel.background': '#ffffff',
	'panel.border': '#e5e5e5',
	'panelInput.border': '#e5e5e5',
	'panelTitle.activeBorder': '#171717',
	'panelTitle.activeForeground': '#0a0a0a',
	'panelTitle.inactiveForeground': '#a1a1a1',
	'peekViewEditor.matchHighlightBackground': '#BB800966',
	'peekViewResult.background': '#fafafa',
	'peekViewResult.matchHighlightBackground': '#BB800966',
	'pickerGroup.border': '#e5e5e5',
	'pickerGroup.foreground': '#737373',
	'ports.iconRunningProcessForeground': '#369432',
	'progressBar.background': '#171717',
	'quickInput.background': '#ffffff',
	'quickInput.foreground': '#0a0a0a',
	'searchEditor.textInputBorder': '#CECECE',
	'settings.dropdownBackground': '#ffffff',
	'settings.dropdownBorder': '#e5e5e5',
	'settings.headerForeground': '#0a0a0a',
	'settings.modifiedItemIndicator': '#171717',
	'settings.numberInputBorder': '#CECECE',
	'settings.textInputBorder': '#CECECE',
	'sideBar.background': '#fafafa',
	'sideBar.border': '#e5e5e5',
	'sideBar.foreground': '#404040',
	'sideBarSectionHeader.background': '#fafafa',
	'sideBarSectionHeader.border': '#e5e5e5',
	'sideBarSectionHeader.foreground': '#737373',
	'sideBarTitle.foreground': '#0a0a0a',
	'statusBar.background': '#fafafa',
	'statusBar.border': '#e5e5e5',
	'statusBar.debuggingBackground': '#1447e6',
	'statusBar.debuggingForeground': '#fafafa',
	'statusBar.focusBorder': '#a1a1a1',
	'statusBar.foreground': '#737373',
	'statusBar.noFolderBackground': '#fafafa',
	'statusBarItem.compactHoverBackground': '#CCCCCC',
	'statusBarItem.errorBackground': '#C72E0F',
	'statusBarItem.focusBorder': '#a1a1a1',
	'statusBarItem.hoverBackground': '#0000000a',
	'statusBarItem.prominentBackground': '#f5f5f5',
	'statusBarItem.remoteBackground': '#f5f5f5',
	'statusBarItem.remoteForeground': '#171717',
	'tab.activeBackground': '#ffffff',
	'tab.activeBorder': '#00000000',
	'tab.activeBorderTop': '#171717',
	'tab.activeForeground': '#0a0a0a',
	'tab.border': '#e5e5e5',
	'tab.hoverBackground': '#f5f5f5',
	'tab.inactiveBackground': '#fafafa',
	'tab.inactiveForeground': '#737373',
	'tab.lastPinnedBorder': '#D4D4D4',
	'tab.selectedBackground': '#ffffff',
	'tab.selectedBorderTop': '#171717',
	'tab.selectedForeground': '#0a0a0a',
	'tab.unfocusedActiveBorder': '#00000000',
	'tab.unfocusedActiveBorderTop': '#d4d4d4',
	'tab.unfocusedHoverBackground': '#f5f5f5',
	'terminal.foreground': '#262626',
	'terminal.inactiveSelectionBackground': '#E5EBF1',
	'terminal.tab.activeBorder': '#171717',
	'terminalCursor.foreground': '#005FB8',
	'textBlockQuote.background': '#fafafa',
	'textBlockQuote.border': '#e5e5e5',
	'textCodeBlock.background': '#f5f5f5',
	'textLink.activeForeground': '#000000',
	'textLink.foreground': '#171717',
	'textPreformat.background': '#f5f5f5',
	'textPreformat.foreground': '#171717',
	'textSeparator.foreground': '#e5e5e5',
	'titleBar.activeBackground': '#fafafa',
	'titleBar.activeForeground': '#0a0a0a',
	'titleBar.border': '#e5e5e5',
	'titleBar.inactiveBackground': '#fafafa',
	'titleBar.inactiveForeground': '#a1a1a1',
	'welcomePage.tileBackground': '#fafafa',
	'widget.border': '#e5e5e5'
};

export interface IWorkbenchTheme {
	readonly id: string;
	readonly label: string;
	readonly extensionData?: ExtensionData;
	readonly description?: string;
	readonly settingsId: string | null;
}

export interface IWorkbenchColorTheme extends IWorkbenchTheme, IColorTheme {
	readonly settingsId: string;
	readonly tokenColors: ITextMateThemingRule[];
}

export interface IColorMap {
	[id: string]: Color;
}

export interface IWorkbenchFileIconTheme extends IWorkbenchTheme, IFileIconTheme {
}

export interface IWorkbenchProductIconTheme extends IWorkbenchTheme, IProductIconTheme {
	readonly settingsId: string;

	getIcon(icon: IconContribution): IconDefinition | undefined;
}

export type ThemeSettingTarget = ConfigurationTarget | undefined | 'auto' | 'preview';


export interface IWorkbenchThemeService extends IThemeService {
	readonly _serviceBrand: undefined;
	setColorTheme(themeId: string | undefined | IWorkbenchColorTheme, settingsTarget: ThemeSettingTarget): Promise<IWorkbenchColorTheme | null>;
	getColorTheme(): IWorkbenchColorTheme;
	getColorThemes(): Promise<IWorkbenchColorTheme[]>;
	getMarketplaceColorThemes(publisher: string, name: string, version: string): Promise<IWorkbenchColorTheme[]>;
	readonly onDidColorThemeChange: Event<IWorkbenchColorTheme>;

	getPreferredColorScheme(): ColorScheme | undefined;

	setFileIconTheme(iconThemeId: string | undefined | IWorkbenchFileIconTheme, settingsTarget: ThemeSettingTarget): Promise<IWorkbenchFileIconTheme>;
	getFileIconTheme(): IWorkbenchFileIconTheme;
	getFileIconThemes(): Promise<IWorkbenchFileIconTheme[]>;
	getMarketplaceFileIconThemes(publisher: string, name: string, version: string): Promise<IWorkbenchFileIconTheme[]>;
	readonly onDidFileIconThemeChange: Event<IWorkbenchFileIconTheme>;

	setProductIconTheme(iconThemeId: string | undefined | IWorkbenchProductIconTheme, settingsTarget: ThemeSettingTarget): Promise<IWorkbenchProductIconTheme>;
	getProductIconTheme(): IWorkbenchProductIconTheme;
	getProductIconThemes(): Promise<IWorkbenchProductIconTheme[]>;
	getMarketplaceProductIconThemes(publisher: string, name: string, version: string): Promise<IWorkbenchProductIconTheme[]>;
	readonly onDidProductIconThemeChange: Event<IWorkbenchProductIconTheme>;
}

export interface IThemeScopedColorCustomizations {
	[colorId: string]: string;
}

export interface IColorCustomizations {
	[colorIdOrThemeScope: string]: IThemeScopedColorCustomizations | string;
}

export interface IThemeScopedTokenColorCustomizations {
	[groupId: string]: ITextMateThemingRule[] | ITokenColorizationSetting | boolean | string | undefined;
	comments?: string | ITokenColorizationSetting;
	strings?: string | ITokenColorizationSetting;
	numbers?: string | ITokenColorizationSetting;
	keywords?: string | ITokenColorizationSetting;
	types?: string | ITokenColorizationSetting;
	functions?: string | ITokenColorizationSetting;
	variables?: string | ITokenColorizationSetting;
	textMateRules?: ITextMateThemingRule[];
	semanticHighlighting?: boolean; // deprecated, use ISemanticTokenColorCustomizations.enabled instead
}

export interface ITokenColorCustomizations {
	[groupIdOrThemeScope: string]: IThemeScopedTokenColorCustomizations | ITextMateThemingRule[] | ITokenColorizationSetting | boolean | string | undefined;
	comments?: string | ITokenColorizationSetting;
	strings?: string | ITokenColorizationSetting;
	numbers?: string | ITokenColorizationSetting;
	keywords?: string | ITokenColorizationSetting;
	types?: string | ITokenColorizationSetting;
	functions?: string | ITokenColorizationSetting;
	variables?: string | ITokenColorizationSetting;
	textMateRules?: ITextMateThemingRule[];
	semanticHighlighting?: boolean; // deprecated, use ISemanticTokenColorCustomizations.enabled instead
}

export interface IThemeScopedSemanticTokenColorCustomizations {
	[styleRule: string]: ISemanticTokenRules | boolean | undefined;
	enabled?: boolean;
	rules?: ISemanticTokenRules;
}

export interface ISemanticTokenColorCustomizations {
	[styleRuleOrThemeScope: string]: IThemeScopedSemanticTokenColorCustomizations | ISemanticTokenRules | boolean | undefined;
	enabled?: boolean;
	rules?: ISemanticTokenRules;
}

export interface IThemeScopedExperimentalSemanticTokenColorCustomizations {
	[themeScope: string]: ISemanticTokenRules | undefined;
}

export interface IExperimentalSemanticTokenColorCustomizations {
	[styleRuleOrThemeScope: string]: IThemeScopedExperimentalSemanticTokenColorCustomizations | ISemanticTokenRules | undefined;
}

export type IThemeScopedCustomizations =
	IThemeScopedColorCustomizations
	| IThemeScopedTokenColorCustomizations
	| IThemeScopedExperimentalSemanticTokenColorCustomizations
	| IThemeScopedSemanticTokenColorCustomizations;

export type IThemeScopableCustomizations =
	IColorCustomizations
	| ITokenColorCustomizations
	| IExperimentalSemanticTokenColorCustomizations
	| ISemanticTokenColorCustomizations;

export interface ISemanticTokenRules {
	[selector: string]: string | ISemanticTokenColorizationSetting | undefined;
}

export interface ITextMateThemingRule {
	name?: string;
	scope?: string | string[];
	settings: ITokenColorizationSetting;
}

export interface ITokenColorizationSetting {
	foreground?: string;
	background?: string;
	fontStyle?: string; /* [italic|bold|underline|strikethrough] */
	fontFamily?: string;
	fontSize?: number;
	lineHeight?: number;
}

export interface ISemanticTokenColorizationSetting {
	foreground?: string;
	fontStyle?: string; /* [italic|bold|underline|strikethrough] */
	bold?: boolean;
	underline?: boolean;
	strikethrough?: boolean;
	italic?: boolean;
}

export interface ExtensionData {
	extensionId: string;
	extensionPublisher: string;
	extensionName: string;
	extensionIsBuiltin: boolean;
}

export namespace ExtensionData {
	export function toJSONObject(d: ExtensionData | undefined): any {
		return d && { _extensionId: d.extensionId, _extensionIsBuiltin: d.extensionIsBuiltin, _extensionName: d.extensionName, _extensionPublisher: d.extensionPublisher };
	}
	export function fromJSONObject(o: any): ExtensionData | undefined {
		if (o && isString(o._extensionId) && isBoolean(o._extensionIsBuiltin) && isString(o._extensionName) && isString(o._extensionPublisher)) {
			return { extensionId: o._extensionId, extensionIsBuiltin: o._extensionIsBuiltin, extensionName: o._extensionName, extensionPublisher: o._extensionPublisher };
		}
		return undefined;
	}
	export function fromName(publisher: string, name: string, isBuiltin = false): ExtensionData {
		return { extensionPublisher: publisher, extensionId: `${publisher}.${name}`, extensionName: name, extensionIsBuiltin: isBuiltin };
	}
}

export interface IThemeExtensionPoint {
	id: string;
	label?: string;
	description?: string;
	path: string;
	uiTheme?: ThemeTypeSelector;
	_watch: boolean; // unsupported options to watch location
}
