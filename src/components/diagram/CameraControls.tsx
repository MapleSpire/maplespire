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

import { Cable, ChevronDown, Lightbulb, LightbulbOff, MoveRight, Pause, Play, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import type { CanvasCameraPreset } from '../../stores/uiStore'
import { useScenePlayback, useScenePreferences } from './scenePreferences'

/**
 * Shared 3D toolbar. Each host owns its camera and optional actions.
 * Display preferences remain available even on read-only diagrams.
 */
export function CameraControls({
  preset,
  onPresetChange,
  onReset,
  className,
  children,
}: {
  preset: CanvasCameraPreset
  onPresetChange: (preset: CanvasCameraPreset) => void
  onReset: () => void
  className?: string
  children?: React.ReactNode
}) {
  const { t } = useTranslation()
  const { cables, setCables, setMotion, lights, setLights } = useScenePreferences()
  const { playing, reduced } = useScenePlayback()
  const motionTitle = reduced
    ? t('canvasViewChrome.camera.reduced')
    : playing ? t('canvasViewChrome.camera.pause') : t('canvasViewChrome.camera.play')
  const LightIcon = lights ? Lightbulb : LightbulbOff
  const LinkIcon = cables ? Cable : MoveRight
  const MotionIcon = playing ? Pause : Play
  const presets: { id: CanvasCameraPreset; label: string }[] = [
    { id: 'tilt', label: t('canvasViewChrome.camera.preset.tilt') },
    { id: 'iso', label: t('canvasViewChrome.camera.preset.iso') },
  ]
  return (
    <div
      data-testid="camera-controls"
      className={cn(
        'flex flex-wrap items-center justify-end gap-0.5 rounded-[12px] border border-line bg-surface-100/95 p-1 shadow-lg backdrop-blur-sm select-none',
        className
      )}
    >
      <span className="px-1.5 font-mono text-[9.5px] font-semibold uppercase tracking-[0.12em] text-fg-subtle max-xl:sr-only">
        {t('canvasViewChrome.camera.label')}
      </span>
      {presets.map(({ id, label }) => (
        <button
          key={id}
          data-testid={`camera-preset-${id}`}
          onClick={() => onPresetChange(id)}
          title={t('canvasViewChrome.camera.presetTitle', { name: label })}
          className={cn(
            'flex h-8 items-center justify-center rounded-lg px-2.5 text-[11px] font-semibold transition-colors max-xl:px-1.5',
            preset === id ? 'bg-inverse text-on-inverse' : 'text-fg-secondary hover:bg-surface-50'
          )}
        >
          {label}
        </button>
      ))}
      <div className="mx-0.5 h-5 w-px bg-line" />
      <button
        data-testid="camera-reset"
        onClick={onReset}
        title={t('canvasViewChrome.camera.reset')}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-fg-secondary hover:bg-surface-50"
      >
        <RotateCcw className="h-4 w-4" />
      </button>
      <div className="mx-0.5 h-5 w-px bg-line max-lg:hidden" />
      <div className="flex items-center gap-0.5">
        <div className="relative flex items-center text-fg-secondary">
          <LinkIcon aria-hidden="true" className="pointer-events-none absolute left-2 h-3.5 w-3.5" />
          <select
            data-testid="camera-connections"
            aria-label={t('canvasViewChrome.camera.connections')}
            title={t('canvasViewChrome.camera.connections')}
            value={cables ? '3d' : '2d'}
            onChange={(event) => setCables(event.currentTarget.value === '3d')}
            onKeyDown={(event) => event.stopPropagation()}
            className="h-8 cursor-pointer appearance-none rounded-lg bg-transparent pr-6 pl-7 text-[11px] font-semibold transition-colors hover:bg-surface-50"
          >
            <option className="bg-surface-100" value="3d">{t('canvasViewChrome.camera.cables')}</option>
            <option className="bg-surface-100" value="2d">{t('canvasViewChrome.camera.lines')}</option>
          </select>
          <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 h-3 w-3" />
        </div>
        <button
          type="button"
          data-testid="camera-motion"
          title={motionTitle}
          aria-label={reduced ? motionTitle : t('canvasViewChrome.camera.motion')}
          aria-pressed={playing}
          disabled={reduced}
          onClick={() => setMotion(!playing)}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-fg-secondary transition-colors enabled:hover:bg-surface-50 disabled:text-fg-subtle"
        >
          <MotionIcon aria-hidden="true" className="h-3.5 w-3.5 fill-current" />
        </button>
        <button
          type="button"
          data-testid="camera-lights"
          title={t(lights ? 'canvasViewChrome.camera.lightsOff' : 'canvasViewChrome.camera.lightsOn')}
          aria-label={t('canvasViewChrome.camera.lights')}
          aria-pressed={lights}
          onClick={() => setLights(!lights)}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-fg-secondary transition-colors hover:bg-surface-50"
        >
          <LightIcon aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      {children}
    </div>
  )
}
