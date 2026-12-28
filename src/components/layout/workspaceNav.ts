// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

import type { ElementType } from 'react'
import type { TFunction } from 'i18next'
import { ArrowLeftRight, Box, ClipboardList, GitBranch, LayoutGrid, Route } from 'lucide-react'
import type { AppView } from '../../stores/uiStore'
import { ViewerGlyph } from '../model-viewer/ViewerGlyph'

export type WorkspaceNavKey = Exclude<AppView, 'diagram'>

export interface WorkspaceNavItem {
  key: WorkspaceNavKey
  label: string
  /** What the page is for, in a few words: the mega menu has room for it. */
  hint: string
  Icon: ElementType
}

/**
 * The workspace pages, once: the sidebar of these pages and the mega menu read
 * the same list, so a page keeps one name, one icon and one place in both.
 */
export function workspaceNavItems(t: TFunction): WorkspaceNavItem[] {
  return [
    { key: 'diagrams', label: t('layoutNav.shell.nav.diagrams'), hint: t('layoutNav.shell.navHint.diagrams'), Icon: LayoutGrid },
    { key: 'model-viewer', label: t('layoutNav.shell.nav.modelViewer'), hint: t('layoutNav.shell.navHint.modelViewer'), Icon: ViewerGlyph },
    { key: 'model-objects', label: t('layoutNav.shell.nav.modelObjects'), hint: t('layoutNav.shell.navHint.modelObjects'), Icon: Box },
    { key: 'connections', label: t('layoutNav.shell.nav.connections'), hint: t('layoutNav.shell.navHint.connections'), Icon: ArrowLeftRight },
    { key: 'dependencies', label: t('layoutNav.shell.nav.dependencies'), hint: t('layoutNav.shell.navHint.dependencies'), Icon: Route },
    { key: 'drafts', label: t('layoutNav.shell.nav.drafts'), hint: t('layoutNav.shell.navHint.drafts'), Icon: GitBranch },
    { key: 'decision-records', label: t('layoutNav.shell.nav.decisionRecords'), hint: t('layoutNav.shell.navHint.decisionRecords'), Icon: ClipboardList },
  ]
}
