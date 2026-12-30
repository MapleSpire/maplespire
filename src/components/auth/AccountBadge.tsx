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

import { useEffect, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import {
  User, LogOut, ShieldCheck, Building2, Settings, Settings2, Plus, ChevronsUpDown, FileText, LockKeyhole, Languages, Search, SunMoon,
} from 'lucide-react'
import { useAuthStore } from '../../stores/authStore'
import { useThemeStore, type ThemeMode } from '../../stores/themeStore'
import { useLanguageStore } from '../../stores/languageStore'
import { languageName } from '../../lib/i18n'
import * as api from '../../lib/auth/api'
import { LanguageOptions } from '../i18n/LanguageMenu'
import { PopSurface } from '../ui/pop-surface'
import { SegmentedTabs } from '../ui/SegmentedTabs'
import { MenuOption, SubMenu, isInSubMenu } from '../ui/submenu'
import { AccountSettingsModal } from './AccountSettingsModal'
import { NewOrgDialog } from './NewOrgDialog'
import { legalDocumentUrls } from '../../lib/legal'

/** Initials on a coral-tinted circle — the design system's Avatar for a person. */
function InitialsAvatar({ name, email }: { name: string; email: string }) {
  const initials = name.trim()
    ? name.trim().split(/\s+/).slice(0, 2).map((s) => s[0]).join('')
    : email[0] || '?'
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-subtle text-[11px] font-semibold uppercase text-accent">
      {initials.toUpperCase()}
    </span>
  )
}

const THEME_MODES: ThemeMode[] = ['light', 'dark', 'system']
/** Beyond this many, an organization is quicker to type than to spot. */
const SEARCHABLE_ORGANIZATIONS = 8

/** Three fixed choices, all worth seeing at once: the segmented control fits. */
function AppearanceChoice() {
  const mode = useThemeStore((s) => s.mode)
  const setMode = useThemeStore((s) => s.setMode)
  const { t } = useTranslation()
  return (
    <div className="px-2.5 pb-1.5 pt-1">
      <div className="flex h-7 items-center gap-2 text-[12.5px] text-fg-secondary">
        <SunMoon className="h-3.5 w-3.5 shrink-0" />
        {t('appearance.label')}
      </div>
      <SegmentedTabs
        size="sm"
        semantics="choice"
        aria-label={t('appearance.label')}
        data-testid="account-appearance"
        tabs={THEME_MODES.map((m) => ({ id: m, label: t(`appearance.${m}`), testid: `account-appearance-${m}` }))}
        value={mode}
        onChange={setMode}
      />
    </div>
  )
}

/** The organizations the user belongs to; picking one reloads the app into it. */
function OrganizationList({ orgs, currentId, switching, onSwitch, onCreate }: {
  orgs: api.OrgMembership[]
  currentId: string | null
  switching: string | null
  onSwitch: (id: string) => void
  onCreate: () => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const search = query.trim().toLowerCase()
  const shown = search ? orgs.filter((o) => o.name.toLowerCase().includes(search)) : orgs
  return (
    <>
      {orgs.length > SEARCHABLE_ORGANIZATIONS && (
        <div className="relative mb-1 shrink-0">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('account.searchOrganizations')}
            aria-label={t('account.searchOrganizations')}
            className="h-8 w-full rounded-md border border-line bg-surface-50 pl-8 pr-2.5 text-[12.5px] text-fg outline-none transition-colors placeholder:text-fg-subtle focus:border-accent"
          />
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {shown.map((o) => (
          <MenuOption
            key={o.id}
            selected={o.id === currentId}
            data-testid={`account-org-${o.id}`}
            title={o.name}
            onClick={() => onSwitch(o.id)}
            disabled={o.status === 'suspended'}
            leading={<Building2 className="h-3.5 w-3.5 shrink-0" />}
          >
            {switching === o.id ? t('account.switching') : o.status === 'suspended' ? `${o.name} · ${t('account.suspended')}` : o.name}
          </MenuOption>
        ))}
        {shown.length === 0 && <p role="status" className="px-2.5 py-3 text-[12px] text-fg-muted">{t('account.noOrganizationMatch')}</p>}
      </div>
      <span className="my-1.5 block h-px shrink-0 bg-line" />
      <button type="button" role="menuitem" data-testid="account-new-org" onClick={onCreate} className={`${item} shrink-0`}>
        <Plus className="h-3.5 w-3.5 shrink-0" />
        {t('account.newOrg')}
      </button>
    </>
  )
}

const item = 'flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] text-fg-secondary transition-colors hover:bg-surface-hover hover:text-fg'

/**
 * The signed-in user's account control. Two shapes:
 * - `icon` (default) — a compact avatar button for the editor's floating utility
 *   pill; the menu drops down-right.
 * - `row` — the design system's `mo-user` row (avatar + name + email +
 *   chevron) for the workspace sidebar bottom; the menu opens upward.
 *
 * Renders NOTHING while config hasn't loaded or auth is off — stage 'off' must be
 * byte-identical to the pre-auth app.
 */
export function AccountBadge({ variant = 'icon' }: { variant?: 'icon' | 'row' }) {
  const config = useAuthStore((s) => s.config)
  const user = useAuthStore((s) => s.user)
  // Populated by authStore.load() from the session claims (and by dev-login).
  const orgId = useAuthStore((s) => s.orgId)
  const runLogout = useAuthStore((s) => s.logout)
  const navigate = useNavigate()
  const { t } = useTranslation()
  const language = useLanguageStore((s) => s.language)
  const legalUrls = legalDocumentUrls(language)

  const [open, setOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [newOrgOpen, setNewOrgOpen] = useState(false)
  const [submenu, setSubmenu] = useState<'language' | 'organization' | null>(null)
  const [orgs, setOrgs] = useState<api.OrgMembership[] | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const close = () => {
    setSubmenu(null)
    setOpen(false)
  }
  const toggle = () => {
    setSubmenu(null)
    setOpen((v) => !v)
  }

  useEffect(() => {
    if (!open) return
    const dismiss = () => {
      setSubmenu(null)
      setOpen(false)
    }
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !isInSubMenu(e.target)) dismiss()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      dismiss()
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // Load the org list lazily each time the menu opens (small + fresh).
  useEffect(() => {
    if (!open || !user) return
    let cancelled = false
    api
      .myOrgs()
      .then((list) => {
        if (!cancelled) setOrgs(list)
      })
      .catch(() => {
        // Offline / error: without a list there is nothing to switch to, so the
        // row leaves the menu. A list read earlier stays usable.
        if (!cancelled) setOrgs((known) => known ?? [])
      })
    return () => {
      cancelled = true
    }
  }, [open, user])

  const handleSwitchOrg = async (targetOrgId: string) => {
    if (switching || targetOrgId === orgId) return
    setSwitching(targetOrgId)
    try {
      await api.switchOrg(targetOrgId)
      // Full reload on purpose: the Automerge WS claims are bound at upgrade
      // time — see api.switchOrg. bootRef lands on the new org's default
      // landscape after the reload.
      window.location.assign('/app')
    } catch {
      setSwitching(null)
    }
  }

  if (config === null || config.stage === 'off') return null

  const ghost = 'flex h-[34px] w-8 items-center justify-center rounded-[10px] text-fg-secondary transition-colors hover:bg-surface-hover'

  // ── Not signed in ───────────────────────────────────────────────────────────
  if (!user) {
    if (variant === 'row') {
      return (
        <div className="border-t border-line p-2">
          <button
            data-testid="account-badge"
            onClick={() => navigate({ to: '/login' })}
            className="flex w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition-colors hover:bg-surface-hover"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-200 text-fg-subtle">
              <User className="h-4 w-4" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col leading-tight">
              <span className="truncate text-[12.5px] font-semibold text-fg">{t('account.signIn')}</span>
              <span className="truncate text-[10.5px] text-fg-subtle">{t('account.signInSubtitle')}</span>
            </span>
          </button>
        </div>
      )
    }
    return (
      <button
        data-testid="account-badge"
        onClick={() => navigate({ to: '/login' })}
        title={t('account.signInTooltip')}
        className={ghost}
      >
        <User className="h-4 w-4" />
      </button>
    )
  }

  // ── Signed in ────────────────────────────────────────────────────────────────
  const handleSignOut = async () => {
    if (signingOut) return
    setSigningOut(true)
    setSignOutError(false)
    try {
      await runLogout() // hard-loads /login on success
    } catch {
      // The server did not end the session: say so instead of looking done.
      setSigningOut(false)
      setSignOutError(true)
    }
  }
  const displayName =
    [user.givenName, user.familyName].filter(Boolean).join(' ') || user.name || user.email.split('@')[0]

  const sep = <span className="my-1.5 block h-px bg-line" />

  const menu = (
    <>
      {/* The sidebar row right below already says who is signed in. */}
      {(variant === 'icon' || user.isPlatformAdmin) && (
        <>
          <div className="px-2.5 py-1.5">
            {variant === 'icon' && (
              <>
                <p className="truncate text-[12.5px] font-medium text-fg">{displayName}</p>
                <p className="truncate text-[12px] text-fg-secondary">{user.email}</p>
              </>
            )}
            {user.isPlatformAdmin && (
              <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-accent-subtle px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                <ShieldCheck className="h-2.5 w-2.5" />
                {t('account.platformAdminBadge')}
              </span>
            )}
          </div>
          {sep}
        </>
      )}
      <AppearanceChoice />
      <SubMenu
        label={t('language.label')}
        value={languageName(language)}
        icon={<Languages />}
        open={submenu === 'language'}
        onOpenChange={(next) => setSubmenu(next ? 'language' : null)}
        data-testid="account-language"
      >
        <div className="min-h-0 overflow-y-auto">
          <LanguageOptions testidPrefix="account-language-" onDone={() => setSubmenu(null)} />
        </div>
      </SubMenu>
      {orgId && (orgs === null || orgs.length > 0) && (
        <SubMenu
          label={t('account.organization')}
          value={orgs?.find((o) => o.id === orgId)?.name}
          icon={<Building2 />}
          open={submenu === 'organization' && orgs !== null}
          onOpenChange={(next) => setSubmenu(next ? 'organization' : null)}
          disabled={orgs === null}
          data-testid="account-organization"
        >
          <OrganizationList
            orgs={orgs ?? []}
            currentId={orgId}
            switching={switching}
            onSwitch={(id) => void handleSwitchOrg(id)}
            onCreate={() => {
              close()
              setNewOrgOpen(true)
            }}
          />
        </SubMenu>
      )}
      {sep}
      <button
        type="button"
        role="menuitem"
        data-testid="account-settings"
        onClick={() => {
          close()
          setSettingsOpen(true)
        }}
        className={item}
      >
        <Settings className="h-3.5 w-3.5 shrink-0" />
        {t('account.settings')}
      </button>
      {orgId && (
        <button
          type="button"
          role="menuitem"
          data-testid="account-org-admin"
          onClick={() => {
            close()
            navigate({ to: '/org/$orgId/admin', params: { orgId } })
          }}
          className={item}
        >
          <Settings2 className="h-3.5 w-3.5 shrink-0" />
          {t('account.orgAdmin')}
        </button>
      )}
      {user.isPlatformAdmin && (
        <button
          type="button"
          role="menuitem"
          data-testid="account-platform-admin"
          onClick={() => {
            close()
            navigate({ to: '/platform' })
          }}
          className={item}
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          {t('account.platformAdmin')}
        </button>
      )}
      {sep}
      <a role="menuitem" data-testid="account-terms" href={legalUrls.terms} target="_blank" rel="noreferrer" className={item}>
        <FileText className="h-3.5 w-3.5 shrink-0" />
        {t('account.terms')}
      </a>
      <a role="menuitem" data-testid="account-privacy" href={legalUrls.privacy} target="_blank" rel="noreferrer" className={item}>
        <LockKeyhole className="h-3.5 w-3.5 shrink-0" />
        {t('account.privacy')}
      </a>
      {sep}
      <button type="button" role="menuitem" data-testid="account-signout" onClick={handleSignOut} disabled={signingOut} className={item}>
        <LogOut className="h-3.5 w-3.5 shrink-0" />
        {t('account.signOut')}
      </button>
      {signOutError && (
        <p data-testid="account-signout-error" role="alert" className="px-2.5 py-1 text-[11.5px] text-error-text">
          {t('account.signOutFailed')}
        </p>
      )}
    </>
  )

  const modals = (
    <>
      {settingsOpen && <AccountSettingsModal onClose={() => setSettingsOpen(false)} />}
      {newOrgOpen && <NewOrgDialog onClose={() => setNewOrgOpen(false)} />}
    </>
  )

  // ── Row (design system mo-user, sidebar bottom) ──────────────────────────────
  if (variant === 'row') {
    return (
      <div className="relative border-t border-line p-2" ref={ref}>
        <button
          ref={triggerRef}
          data-testid="account-badge"
          onClick={toggle}
          aria-haspopup="menu"
          aria-expanded={open}
          className="flex w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition-colors hover:bg-surface-hover"
        >
          <InitialsAvatar name={displayName} email={user.email} />
          <span className="flex min-w-0 flex-1 flex-col leading-tight">
            <span className="truncate text-[12.5px] font-semibold text-fg">{displayName}</span>
            <span className="truncate text-[10.5px] text-fg-subtle">{user.email}</span>
          </span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-fg-subtle" />
        </button>
        {open && (
          <PopSurface
            side="above"
            role="menu"
            aria-label={t('account.menu')}
            className="absolute bottom-[calc(100%+6px)] left-2 right-2 z-40 max-h-[calc(100vh-160px)] overflow-y-auto overflow-x-hidden rounded-lg border border-line bg-surface-100 p-1.5 shadow-xl"
          >
            {menu}
          </PopSurface>
        )}
        {modals}
      </div>
    )
  }

  // ── Icon (editor utility pill) ───────────────────────────────────────────────
  return (
    <div className="relative" ref={ref}>
      <button
        ref={triggerRef}
        data-testid="account-badge"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        title={user.email}
        className={ghost}
      >
        <User className="h-4 w-4" />
      </button>
      {open && (
        <PopSurface
          role="menu"
          aria-label={t('account.menu')}
          className="absolute end-0 top-[calc(100%+6px)] z-40 w-72 rounded-lg border border-line bg-surface-100 p-1.5 shadow-xl"
        >
          {menu}
        </PopSurface>
      )}
      {modals}
    </div>
  )
}
