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

/**
 * Scene3D — the native WebGL "blueprint board" (design: ui_kits/editor-3d).
 *
 * Everything is REAL scene content: extruded rounded card slabs whose walls are
 * shaded by a normal-mix shader (the kit's front/right wall colors), database
 * drums with the kit's cos-law face shading baked as vertex colors, raised
 * group platforms, a floating floor slab with a procedural dot-grid shader,
 * signal cables or flat ribbons, and GPU SDF text (Inter / JetBrains Mono).
 * Lit themes add architectural facades or instrument housings.
 *
 * World frame: X = 2D world x, Z = 2D world y, Y = lift. Unlit materials with
 * kit-exact color mixes (sRGB output, no tone mapping) — a token hex renders as
 * that hex.
 *
 * Imperative engine like CanvasEngine: the host owns the canvas + data flow and
 * wires callbacks; rendering is on-demand (rAF only while something animates).
 */

import * as THREE from 'three'
import type { Text } from 'troika-three-text'
import type { C4Object, Connection, ConnectionHighlightStyle, Group, Position, Tag } from '../types'
import { deepEqual } from '../lib/deepEqual'
import type { SkinConfig } from '../skins/types'
import { signalPalette, signalPhase } from '../themes/connectionMotion'
import { buildSceneryMotion } from './sceneryMotion'
import { resolveConnectionAnimation, type ResolvedConnectionAnimation } from '../skins/connectionAnimation'
import {
  resolveGroupBottomBarColors,
  resolveObjectBottomBarColors,
  resolveFacetColor,
  resolveTagColor,
  type BottomBarTab,
} from '../canvas/bottomBarColors'
import {
  resolveConnectionPerspectiveTag,
  resolveHiddenTagState,
  resolvePinnedTagPresentation,
  resolveTagFocusMembership,
} from '../canvas/tagPerspective'
import {
  facetValues,
  objectFacetValues,
  resolveConnectionPerspectiveFacet,
  resolveFacetFocusMembership,
  resolveHiddenFacetState,
  resolvePinnedFacetPresentation,
  type ManagedPerspective,
} from '../canvas/facetPerspective'
import {
  CAMERA_PRESETS,
  CAMERA_TWEEN_MS,
  CONNECTION_LIFT,
  SELECTED_LIFT,
  type CameraPresetId,
} from './presets'
import { cableProfileFor, cableYAt, type CableProfile } from './cableProfile'
import { buildCable, sameCable, type CableOptions, type SkyWire } from './cable'
import { blueprintBoundary, finishLabelPlate, finishStudioLip } from './lit/cardFinish'
import { buildArchitecture } from './lit/architecture'
import { finishTray } from './lit/trayFinish'
import { avenue, deskHardware, draftingTools, drumHousing, trayHardware } from './lit/miniatures'
import { fnv1a } from './decor/decorSpec'
import {
  buildInkGeometry,
  createInkUniforms,
  inkHeadOnDisc,
  inkRouteToHead,
  inkStartOnDisc,
  inkSetFor,
  inkStyle,
  INK_DASHED,
  INK_DOTTED,
  INK_HEAD_HALF_W,
  INK_HEAD_LEN,
  INK_PACKET,
  INK_SETS,
  inkBeadUniform,
  type InkPacket,
  inkPacketFade,
  patchInkMaterial,
  type InkDisc,
  type InkHead,
  type InkSetId,
  type InkStyle,
} from './inkLine'
import {
  buildHandleGeometry,
  createHandleMaterial,
  createHandleUniforms,
  discTriangleGap,
  easeOut,
  editHandleVisibility,
  handleHitRadius,
  handleStyle,
  HANDLE_D_HOT,
  HANDLE_HOVER_MS,
  setHandleAnchor,
  setHandleAppearance,
  type EditHandleKind,
} from './editHandle'
import { createGradientBackdrop, disposeGradientBackdrop, setBackdropTexture, type GradientBackdrop } from './backdrop'
import { ShadowDepthWarmer } from './lit/shadowWarm'
import type {
  Scene3dArrowhead,
  Scene3dCityMount,
  Scene3dConnLayer,
  Scene3dDecorInfo,
  Scene3dDisposeResidue,
  Scene3dPose,
  Scene3dProbe,
  Scene3dSceneStats,
  Scene3dSlowFrame,
} from './scene3dProbe'
import {
  applyPose,
  CameraRig,
  designEase,
  poseFor2dViewport,
  viewportForPose,
  type CameraPose,
  type CameraViewportInsets,
} from './camera'
import {
  cameraSide,
  hoverLabel,
  litLabelPlacement,
  resolveScreenLabels,
  wireAnchor,
  type Box,
  type LabelShow,
  type Occluder,
  type ScreenLabel,
  type ScreenLabelShow,
} from './connLabelPlacement'
import {
  colorAlpha,
  drumFaceColor,
  ensureContrast,
  LIT_SMALL_INK_CONTRAST,
  mixColors,
  nodeWallColors,
  readableOn,
  resolve3dPalette,
  techColor,
  withAlpha,
  type Palette3d,
} from './palette'
import { disposeIconTextures, iconTexture, techIconTexture } from './icons'
import { personContentTop, personGeometry, personTextBox } from '../canvas/personShape'
import { orderedTechnologyUsages } from '../lib/technologyUsage'
import { objectShortDescription } from '../lib/objectDescription'
import { objectTypeBadgeLabel } from '../lib/objectTypeBadge'
import i18n from '../lib/i18n'
import {
  DESCRIPTION_TO_TYPE_BADGE_GAP,
  fitObjectDescription,
  objectContentLayout,
} from '../canvas/objectContentLayout'
import {
  calculateSmartGuides,
  type GuideRect,
  type SmartGuide,
} from '../lib/layout/alignmentGuides'
import { makeText, preloadFonts } from './text'
import { boardCaption, drumRadius, lidTitle, fitTitle, inkWidth, prepareTitleFont, titleTransform, TITLE_SIZE as NAME_SIZE, TITLE_STEP, type TitleSpace } from './boardType'
import { BoardTooltip } from './boardTooltip'
import { connectionProtocol, lineDetail, objectDetail, type DiagramDetail } from '../lib/diagrams/diagramDetails'
import { SkyWorld } from './sky/world'
import { SkyBackdrop } from './sky/backdrop'
import { BOARD_DEPTH } from './sky/district'
import { createHorizon, fadeToHorizon } from './sky/horizon'
import type { SkyStage } from './sky/stage'
import {
  boardFor, CARD_FLOORS, CARD_HEIGHT, PERSON_HEIGHT, SKY_BARS, SKY_VIEW, skyHeadroom, UNIT as SKY_UNIT, type Board as SkyBoard, type SkyNode,
} from './sky/layout'
import { hubOf } from '../lib/diagramHub'
import { layOnRoof, lidDetails, ROOF_STAGES, roofLook, roofStage, type RoofLook, type RoofSpot } from './sky/roof'
import { labelPaint, roofPaint, skyPalette, skyThemeKey } from './sky/paints'
import { CableSignals, type SignalRoute } from './cableSignals'
import { SkyTag } from './sky/tag'
import { INTER_CAP_EM, legibleScale, scaleAbout } from './labelLegibility'
import { convexHull, plaqueInFront, screenShadowOnFloor, slideClear } from './screenClearance'
import {
  ANCHOR_COUNT,
  anchorPoint,
  connectionPath,
  cablePath,
  endpointDragPreview,
  nearestAnchorIndex,
  nearestSegmentIndex,
  nearestTOnPath,
  pathPoint,
  pathTangent,
  samplePath,
  type PathGeometry,
  type Rect,
} from './connectionPath'
import type { Environment3D, FloorSpec3D, Lighting3D, NodeSpec3D, Theme3dSource } from './specs'
import { EMPTY_BOARD, type SceneDecor3D } from './decor/decorSpec'
import { CITY_HOLE_APRON, placeDecor, type PlacementInput, type ShowcaseView } from './decor/placement'
import { sceneArchetypes, getDecorPack } from './decor/registry'
import { inkDirectionFinder, setInkDirection } from './inkDirection'
import { Tabletop, type TableLayout } from './decor/tabletop'
import { buildDecorMeshes, disposeDecorBuild, disposeDecorGeometries, type DecorBuildResult } from './decor/build'
import { arcadeTown } from './decor/arcade'
import { neonDistrict, neonGround } from './decor/neonDistrict'
import { penFinish, penLabel } from './lit/sketch'
import { applyCityShade, CITY_SUN, cityLighting } from './decor/cityShade'
import { boardStyle, type BoardStyle3D } from './boardStyle'
import { assetsForProps, decorAsset, loadDecorAssets, pendingDecorAsset, releaseDecorAssetGpu } from './decor/glbAssets'
import {
  acquireRoomEnvironmentAsync,
  disposeRoomEnvironment,
  disposeLightRig,
  fitShadowCamera,
  mountLightRig,
  releaseRoomEnvironment,
  type LightRig,
} from './lit/lighting'
import { litSurface } from './lit/materials'
import type { PostStack, QualityTier } from './lit/post'
import { compileAndWait } from './lit/compileSafe'
import { paperBoardTextures } from './lit/paper'
import { TRAY_BASE_CSS, trayTexturesFor, type TrayVariant } from './lit/boards'
import {
  CITY_DESK_BASE,
  CITY_DESK_CONTRAST,
  CITY_DESK_RELIEF,
  WOOD_DESK_RELIEF,
  deskBoardsGeometry,
  deskVignetteTexture,
  disposeWorkbenchTextures,
  workbenchTextures,
} from './lit/wood'
import { CUT_MAT_LIFT, cuttingMatGeometry, cuttingMatTextures, disposeCuttingMatTextures } from './lit/cuttingMat'
import {
  assembleCityBackground,
  buildCityGeometrySliced,
  buildCityPodium,
  buildDeskLamp,
  buildStudioBackground,
  cityMaterial,
  CITY_PODIUM_H,
  DESK_LAMP_FOOT_R,
  DESK_LAMP_SHADE_R,
  DESK_LAMP_SHADE_REACH,
  disposeCityGeometry,
  type CityGeometry,
  type CityGeometryOpts,
  type MakeMat,
} from './decor/backgrounds'
import { disposeCanopyTexture, foliageOf } from './decor/foliage'
import { disposeCityFacadeTextures } from './decor/cityFacade'
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { disposeThemeAssets, getLoadedAsset, loadThemeAsset } from './assets'
import { getActiveScene3D, setActiveScene3D } from './activeScene'
import { placementPreview } from './placementPreview'
import { groupDragMoves, groupPlatformRect, startGroupDrag, type GroupDragStart } from './groupPlatform'
import { floorMaterial, shadowMaterial, srgbUniform, unlit, wallMaterial } from './boardMaterials'
import { boardContentProbe } from './boardContentProbe'
import { BoardShapes, personRing, personShape } from './boardShapes'
import { buildFlowEffect, type FlowUnit } from './connectionEffects'
import { buildRibbon, pathLength } from './connectionRibbon'
import { inkHeadAt, inkHeadHulls, inkLineAt, type ConnectionArrow, type InkView } from './inkProjection'
import { arrowheadProbe } from './arrowheadProbe'
import {
  CONN_LABEL_SIZE_LIT,
  CONN_LABEL_LINE_HEIGHT,
  LABEL_SCREEN_GAP_PX,
  connLabelPlate,
  layoutConnectionLabels,
  type LabelPlacement,
  type LabelPosition,
  type NodeSolid,
} from './connLabelLayout'

// ── DS card anatomy (design-system C4 node card / editor-3d kit) ─────────────
const CARD_RADIUS = 14
const CARD_CAP_HEIGHT = 8
const BUILDING_HEIGHT = CARD_CAP_HEIGHT + 28 // Two storeys, independent of the camera preset.
const CARD_PAD_X = 15
const CARD_PAD_Y = 13
const SUB_SIZE = 10.5
const PILL_SIZE = 10
const DESCRIPTION_SIZE = 11
const PILL_H = 16
const PILL_RADIUS = 6
// standee drum (kit CylStandee)
const DRUM_H = 64
/** Connections of the sky world run half-way up the facades, as on the site:
 * 0.64 of its units. Lower where a shape has a single floor. */
const SKY_PIPE_Y = 0.64 * SKY_UNIT
const SKY_PIPE_LOW = 0.34 * SKY_UNIT
const SKY_SHAPE_MARGIN = 0.3 * SKY_UNIT
/** The rig every skin wears under the sky. Colours and powers come from the
 * hour (sky/moods.ts) on each frame; only the shadow settings stay. */
const SKY_LIGHTING: Lighting3D = { preset: 'studio' }
/** Lit connection label plates draw in the transparent pass after every card
 * and tag decal/text (renderOrder 0), and under the flow packets (40+); their
 * text is +1. */
const CONN_LABEL_PLATE_ORDER = 30
/** Lit ink lines (inkLine.ts) draw in the transparent pass between the card
 * decals (0) and the label plates: each connection's casing, then its core,
 * in [INK_ORDER_BASE, INK_ORDER_BASE + INK_ORDER_SPAN) — a later line's halo
 * cuts a clean gap through an earlier line's ink where they cross. What the
 * connection layer draws OVER the lines (flow effects, edit chrome) is lifted
 * to INK_ORDER_OVER. */
const INK_ORDER_BASE = 1
const INK_ORDER_SPAN = 20
const INK_ORDER_OVER = 22
const padRadius = (o: C4Object) => drumRadius(o.size) + 13

/** Kit text-width heuristic (Editor3DApp uses `len * 6.2 + 14` at 10.5px). */
const approxTextWidth = (text: string, fontSize: number) => text.length * fontSize * 0.59

/** The floor tag in front of a drum (buildStandee, kit ed3c3__tag): the
 * datastore NAME, Inter 600 at SUB_SIZE — the base design (edfc9c6f7).
 * Quality loop 4 moved the name onto the drum's face in big bold text and
 * left the tag the technology; the user rejected that on 2026-10-10 ("sur
 * les shapes je vois des régressions sur la police et la taille de la police
 * et l'icône par rapport à avant") and the base typography is restored. */
/** Where a mark or a text of a roof goes at each stage (sky/roof.ts); null
 * when that stage leaves it out. */
type RoofSpots = readonly (RoofSpot | null)[]

/** Both flat and round roofs precompute the places once at build time.
 * Plates use a corner origin, while text and icons use the centre. */
function roofPlacer(looks: RoofLook[] | null, centerX: number, centerZ = 0) {
  return (child: THREE.Object3D, at: (look: RoofLook) => { z: number; sx: number; sy?: number } | null, corner?: { w: number; h: number }) => {
    if (!looks) return
    child.userData.roofSpots = looks.map((look) => {
      const spot = at(look)
      if (!spot) return null
      const { z, sx, sy = sx } = spot
      return { x: centerX - ((corner?.w ?? 0) * sx) / 2, z: centerZ + z - ((corner?.h ?? 0) * sy) / 2, sx, sy }
    })
  }
}

function storeTagText(o: C4Object): string {
  return o.name
}

/** The floor tag's width (text + 18, kit — drawn even for an empty name,
 * as the base did). */
function storeTagW(o: C4Object): number {
  return Math.max(inkWidth(storeTagText(o), SUB_SIZE) * 1.16, inkWidth(objectTypeBadgeLabel(o.type), PILL_SIZE)) + 18
}

/** The floor tag's height (kit). */
const STORE_TAG_H = 32

/**
 * The floor tag's board rect (top-left + size), or null without a tag.
 *
 * Quality pass "labels" round 2 (tp2-final-dpr1/workbench-labels.png x
 * 415-500 y 700-760 and x 690-760 y 880-940): the tag sat at a fixed +z
 * (cz + 49 .. 67) whatever the camera azimuth — at the iso preset (rz 45)
 * that is BESIDE the drum, its inner end on the pad ring under the drum's
 * foot ('PostgreSQL') and its outer end run off under the bottom chrome
 * ('Elasticsearch'). It now stands on the CAMERA side — its centre on the
 * board ray from the drum centre toward the preset camera — with every
 * corner past the drum's front tangent line by STORE_TAG_GAP: a plaque in
 * front of the exhibit, no part of it beside or behind the drum (a flat point
 * in front of a standing cylinder is never hidden by it). Every consumer
 * (the standee, the fit box, the label occluders and obstacles, the decor
 * footprint, the probe's solids) reads this one rect.
 */
const STORE_TAG_GAP = 6
function storeTagRect(o: C4Object, r: Rect, azimuthDeg: number, drumR: number): Box | null {
  const w = storeTagW(o)
  if (!(w > 0)) return null
  return plaqueInFront(r.x + r.w / 2, r.y + r.h / 2, w, STORE_TAG_H, azimuthDeg, drumR, STORE_TAG_GAP)
}

// ── Projected-size LOD (plan §0/§3 — the draw-call/text mitigation at scale) ──
// Names and types stay visible. The projected width only controls
// optional decorations and descriptions, independently of picking.
const LOD_SECONDARY = 1
const LOD_PRIMARY = 2
// (No far-title tier and no badge growth/hiding: view3d quality loop 3 r2
// swapped every card's face for a big Inter 700 title at wide framings and
// hid the tech badges under a readable size; the user rejected both on
// 2026-10-10 — the card and drum faces are the base design at every
// framing, and only this projected-size LOD hides them, as in edfc9c6f7.)
/** The desk lamp's bearing on the workbench (plan unit vector from its foot,
 * world x/z) and how far along it the light lands (world px): the shade
 * hangs BEHIND the foot, away from the slab, and pours back down onto the
 * desk around the lamp's own base — toward the camera, so the pool and the
 * lit inside of the dome both face the default iso view.
 *
 * Measured with .probes/lamp (each aim a live probe, 2026-10-10): any shade
 * hung over the slab lit the board (the critic's disc and hot spot); a shade
 * over the desk looking straight down hid its own pool from the iso camera
 * (the dome covers ~80 units of desk behind it, the raised board ~36 in
 * front of its edge) — at −x 85 / −z 20 the visible pool was a 35 × 16 px
 * sliver, Δ ≤ 11 luminance; at −x 140 / −z 50 the back of the dome faced
 * the camera like a dish. Up-screen is about (−0.58, −0.81) here. */
const LAMP_BEARING: readonly [number, number] = [-0.6, -0.8]
const LAMP_AIM_DIST = 40
/** On-screen width of the roofs under which the cables lose their names: any
 * smaller, and these would outshine the names of the shapes. */
const SKY_CABLE_NAME_PX = 64
/** Where the label pass puts what the camera has behind it: off the view. */
const BEHIND = { x: -1e6, y: -1e6 }
/** A sliced label placement pass runs at most about this long per task
 * (runLabelJob) — far under the 50-ms long-task line, so input and frames
 * run between slices. */
const LABEL_SLICE_MS = 8
/** …and the first slice of a FULL rebuild's pass (runLabelJob `inline`):
 * room for a small board's whole pass (25-29 ms on the 9-node test board,
 * me-tp4 labelPerf) so its decor is built around the placed plates. */
const LABEL_INLINE_MS = 60
const LOD_SECONDARY_PX = 140 // card projected width (css px) below which tier-1 hides
const LOD_PRIMARY_PX = 84 // below this width, omit optional icons on flat cards

// Showcase mode (viewer/embeds): slow presentation auto-orbit — a full
// turn every 60s — pausing on any interaction and resuming after a beat.
const SHOWCASE_DEG_PER_S = 6
const SHOWCASE_RESUME_MS = 2500
/** Longest the render loop waits on an async shader compile (scheduleCompile). */
const COMPILE_GATE_MAX_MS = 4000
/** Longest the decor layer waits for its Blender GLBs before building the procedural fallback. */
const DECOR_ASSET_WAIT_MS = 1500

/** Bound first paint without cancelling a shared load. Always release the
 * timer, including when a cached asset is ready on the next microtask. */
function waitForModels(loading: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>
  const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, DECOR_ASSET_WAIT_MS) })
  return Promise.race([loading, budget]).finally(() => clearTimeout(timer))
}
/** Governor: frame-pacing EMA above this (ms) counts as a slow frame (~38 fps)… */
const GOVERNOR_SLOW_MS = 26
/** …and this many consecutive slow frames steps quality down once. */
const GOVERNOR_SLOW_FRAMES = 60

export interface Scene3DCallbacks {
  onDetail?: (detail: DiagramDetail | null) => void
  onObjectSelect: (id: string | null, multi: boolean) => void
  onGroupSelect: (id: string | null) => void
  onConnectionSelect: (id: string | null) => void
  onPlacementsCommit?: (updates: {
    objects: { id: string; position: Position }[]
    groups: { id: string; position: Position }[]
  }) => void
  /** Connection editing (2D-engine parity). The host wires these to the same
   * store actions as the 2D canvas — in 3D view mode the store lands routing
   * fields on the *3d twins, so 2D routing is never touched from here. */
  onConnectionAnchorMove?: (connId: string, end: 'source' | 'target', targetId: string, anchorIndex: number) => void
  onConnectionWaypointsChange?: (connId: string, waypoints: Position[]) => void
  onConnectionLabelMove?: (connId: string, position: number, offset: number) => void
  /** Fired once when a drag gesture ends (hosts checkpoint undo/sync here). */
  onDragEnd?: () => void
  /** Double-click on an object. When provided it REPLACES the default
   * zoom-toward-the-node tween — the Model Viewer drives its drill-down
   * choreography (flyTo → data swap → arriveFrom) from this. */
  onObjectOpen?: (id: string) => void
}

interface SceneData {
  detailsOnHover: boolean
  objects: C4Object[]
  connections: Connection[]
  groups: Group[]
  /** Tag registry — bottom-bar "color by tags" resolution. */
  tags: Tag[]
}

type PickTarget =
  | { kind: 'object'; id: string }
  | { kind: 'group'; id: string }
  | { kind: 'connection'; id: string }
  | { kind: 'connEndpoint'; id: string; end: 'source' | 'target' }
  | { kind: 'connWaypoint'; id: string; index: number }
  | { kind: 'connLabel'; id: string }
  | { kind: 'expand'; id: string }
  | { kind: 'voxel'; id: string }
  | { kind: 'decor'; id: string }

interface VoxelFragment {
  id: string
  index: number
  size: number
  dimensions: THREE.Vector3
  home: THREE.Vector3
  position: THREE.Vector3
  rotationY: number
  outward: THREE.Vector2
}

interface VoxelAnimation {
  from: THREE.Vector3
  to: THREE.Vector3
  fromRotation: number
  toRotation: number
  hop: number
  start: number
  duration: number
}

interface RenderedLabel extends LabelPlacement {
  plate: THREE.Mesh
  text: Text
  kFree: number
  cableR: number
  leader?: THREE.Mesh
  shown: LabelShow
  /** The plate geometry of the whole label (w wide); an abbreviated plate
   * wears a narrower one centred in it until the label shows whole again. */
  fullGeo: THREE.BufferGeometry
  plateR: number
  /** Home, then on-wire spots, then short callouts for crowded cables.
   * The settle pass takes the first one with room on screen. */
  spots: LabelPosition[]
  /** Its own placement inputs (text, preferred spot, wire, cable radius):
   * a rebuild that leaves them alone keeps showing what the label showed
   * until the new placement pass commits (runLabelJob). */
  sig: string
}

/** Kinds a dragged connection endpoint may be dropped on. */
const CONN_DROP_KINDS: ReadonlySet<PickTarget['kind']> = new Set(['object', 'group'])
const CONN_PICK_KINDS: ReadonlySet<PickTarget['kind']> = new Set([
  'connection',
  'connEndpoint',
  'connWaypoint',
  'connLabel',
])

/** Semantic material roles for the profile-aware `surface()` seam (PBR
 * migration). One role per visual duty — the lit family maps each to its
 * physical recipe; the unlit family ignores it. */
type SurfaceRole =
  | 'cardCap'
  | 'cardFill'
  | 'chrome'
  | 'glow'
  | 'floorRing'
  | 'platform'
  | 'platformRing'
  | 'pad'
  | 'padRing'
  | 'drum'
  | 'drumBand'
  | 'drumLid'
  | 'tagPlate'
  | 'ribbon'
  | 'connInk'
  | 'connLabel'
  | 'handle'
  | 'selectionRing'
  | 'accentBar'

export class Scene3D {
  private renderer: THREE.WebGLRenderer
  private scene = new THREE.Scene()
  private rig: CameraRig
  private root = new THREE.Group()
  private connLayer = new THREE.Group()
  private smartGuideLayer = new THREE.Group()
  private raycaster = new THREE.Raycaster()

  private data: SceneData = { objects: [], connections: [], groups: [], tags: [], detailsOnHover: false }
  private detailKey: string | null = null
  /** The object ids of `data.objects`, rebuilt when that array is replaced (groupRect). */
  private objectIdsOf: { objects: SceneData['objects']; ids: Set<string> } | null = null
  private skin: SkinConfig | null = null
  private resolvedTheme: 'light' | 'dark' = 'light'
  private palette: Palette3d | null = null
  private preset: CameraPresetId = 'iso'
  private selectedIds = new Set<string>()
  private readonly_ = false
  /** Objects that get the corner expand glyph (Model Viewer drill affordance);
   * supplied per setData by the viewer host — the editor never sets any. */
  private expandableIds = new Set<string>()
  /** Projected-size LOD cut-offs (css px). Hosts may lower them — the Model
   * Viewer keeps names readable further out than the editor's defaults. */
  private lodPrimaryPx = LOD_PRIMARY_PX
  private lodSecondaryPx = LOD_SECONDARY_PX
  /** Focus-animation style + master toggle — per-diagram settings, same values
   * the 2D engine receives (CanvasView/ViewerCanvas push both to both views). */
  private highlightStyle: ConnectionHighlightStyle = 'traveling-dot'
  private connAnimationsEnabled = true
  private cableMode = true
  private sceneMotion = true
  private readonly tabletop = new Tabletop()
  private readonly decorPower = { value: 1 }
  private readonly backgroundMaterials = new Map<THREE.MeshStandardMaterial, { color: THREE.Color; intensity: number }>()
  private deckDrag: { pointer: number; x: number; y: number; plane: number; startX: number; startZ: number; layout: TableLayout } | null = null
  private readonly sceneTime = { value: 0 }
  private advanceTraffic?: (seconds: number) => void
  private readonly signalTime = { value: 0 }
  /** Clock of the spark the cables of the older worlds carry in their shader:
   * it is their 'Point mobile', and stops for any other style. */
  private readonly sparkTime = { value: 0 }
  private lastMotionTick = 0
  private cables = new Map<string, NonNullable<ReturnType<typeof buildCable>>>()
  /** BottomBar "color by" tab (uiStore.bottomTab) — drives the accent bar. */
  private bottomTab: BottomBarTab = null
  private activeTagGroupId: string | null = null
  private hoveredTagId: string | null = null
  private pinnedTagIds: string[] = []
  private focusedTagId: string | null = null
  private hiddenTagIds = new Set<string>()
  private managedPerspectiveInteractions: Record<ManagedPerspective, {
    hoveredId: string | null
    pinnedIds: string[]
    focusedId: string | null
    hiddenIds: Set<string>
  }> = {
    technology: { hoveredId: null, pinnedIds: [], focusedId: null, hiddenIds: new Set() },
    status: { hoveredId: null, pinnedIds: [], focusedId: null, hiddenIds: new Set() },
    teams: { hoveredId: null, pinnedIds: [], focusedId: null, hiddenIds: new Set() },
  }
  private tagFocusResolved = true
  private tagFocusObjectIds = new Set<string>()
  private tagConnectedObjectIds = new Set<string>()
  /** The 2D canvas's grid toggle (uiStore.showGrid) — visual only, snapping
   * stays active, exactly like the flat engine. */
  private showGrid = true
  /** Live handle on the floor shader's dot color so the toggle needs no
   * rebuild: on = the resolved grid color, off = the floor bg (dots vanish). */
  private floorGridToggle: { uniform: THREE.IUniform<THREE.Color>; on: THREE.Color; off: THREE.Color } | null = null
  /** Lit-profile grid toggle: the paper board swaps textures instead of a
   * shader uniform (on/off variants share the palette-keyed cache). */
  /** The lit cap's map-only grid toggle: `on` at rest, `drag` (the full
   * pitch, minors included — trays only; paper has one look) while a card
   * or a group is dragged, `off` when the grid is hidden. */
  private litFloorGrid: { mat: THREE.MeshPhysicalMaterial | THREE.MeshBasicMaterial; printedGrid: THREE.IUniform<number>; on: THREE.Texture; off: THREE.Texture; drag: THREE.Texture } | null = null
  /** A card or a group is being dragged (litFloorGrid shows the minors). */
  private gridDragging = false
  /** Live focus animations, one per highlighted connection (rebuilt with the
   * connections; empty whenever nothing is selected → idle rAF stays 0). */
  private flowUnits: FlowUnit[] = []
  private sceneryMotion?: ReturnType<typeof buildSceneryMotion>

  private nodeGroups = new Map<string, THREE.Group>()
  private groupPlates = new Map<string, THREE.Group>()
  private pickables: THREE.Object3D[] = []
  private buildSignature = ''
  private texts: Text[] = []
  /** Connection labels rebuild on every routing refresh (drags) — own bucket
   * so their SDF resources are disposed per refresh, not per full rebuild. */
  private connTexts: Text[] = []
  private smartGuideTexts: Text[] = []
  private smartGuideCandidates: GuideRect[] = []
  private smartGuides: SmartGuide[] = []
  private smartGuideSnap = { x: false, y: false }
  /** Per-axis snap decision of the LAST drop: a guide-captured axis keeps the
   * guide-aligned coordinate, the free axis clips to the half-grid. Stamped at
   * pointerup (smartGuideSnap itself is cleared right after the dispatch), so
   * the dev probe can assert the drop contract honestly. */
  private lastDropGuideSnap = { x: false, y: false }
  /** Routing geometry from the last buildConnections — edit-gesture math reads it. */
  private connGeoms = new Map<string, PathGeometry>()
  /** Arc position + normal offset each lit label was actually drawn at (it
   * may have slid along its wire, or nudged across it) — the label-slide
   * gesture starts from it, so grabbing a label does not snap it back to its
   * stored spot. */
  private connLabelOffsets = new Map<string, { t: number; offset: number }>()
  /** Board boxes of the lit label plates from the last buildConnections —
   * decor placement keeps its props off them. */
  private connLabelBoxes: Box[] = []
  /** Debug/perf: how the last buildConnections grew its labels (probe). */
  private connLabelGrowth: { kWant: number; labels: { connId: string; kFree: number; moved: boolean }[] } = { kWant: 1, labels: [] }
  /** The desk lamp's plan footprint on the workbench (world x/z + radius):
   * one circle over its foot, the desk under its shade and its pool — desk
   * props keep off it and the greenery zone gathers beside it (placement.ts
   * `lamp`). Null without a lamp. */
  private lampFoot: { x: number; z: number; r: number } | null = null
  private workbenchTools: THREE.Mesh | null = null
  /** The last built slab (world x/z of its top-left corner, size, top and
   * desk heights) — dev probe only (boardInfo). */
  private boardBox: { x: number; z: number; w: number; h: number; topY: number; deskY: number } | null = null
  private focusBox: { x: number; z: number; w: number; h: number } | null = null
  private refreshFloor = false
  private skyLayoutDirty = false
  /** The last `placeDecor` input, archetypes as ids — dev probe only
   * (decorPlacementInput): the quality harness replays the live desk layout
   * through the pure function offline. */
  private lastDecorInput: (Omit<PlacementInput, 'archetypes'> & { archetypes: string[] }) | null = null
  /** The label boxes the current decor was placed around (labelBoxesSig). */
  private decorAvoidSig = ''
  /** Lit connection labels that grow at far framings (labelLegibility.ts):
   * the plate + text, the label's box at its own size (centre + extent), the
   * point it grows away from, the room it has (kFree) and its current k. */
  private connLabelScalers: RenderedLabel[] = []
  /** The running lit-label placement pass (connLabelLayout), sliced off the
   * build that started it; null when none is pending. */
  private labelJob: {
    gen: Generator<void, void, void>
    t0: number
    cpuMs: number
    slices: number
    maxSliceMs: number
  } | null = null
  /** True from the start of a placement pass until it commits: the label
   * meshes show the previous framing's result (or where the build put them)
   * and the settle-time scale / resolve leave them alone. */
  private labelHold = false
  /** The slice scheduler of the placement pass (a MessageChannel task: no
   * 4-ms timer clamp between slices, and input still runs between them). */
  private labelChannel: MessageChannel | null = null
  private labelSliceFn: (() => void) | null = null
  /** The uniforms every lit ink material shares (inkLine.ts): the canvas
   * height in css px and the world px per css px at the orbit target —
   * refreshed before each frame (updateInkUniforms). */
  private inkUniforms = createInkUniforms()
  /** The lit edit handles of the single selected connection (editHandle.ts):
   * one billboard geometry (front + x-ray meshes share it), the handles in
   * its vertex order — the target knob is re-placed every frame
   * (updateEditHandles), since its world spot depends on the camera. */
  private editChrome: {
    connId: string
    geo: THREE.BufferGeometry
    items: {
      role: 'source' | 'knob' | 'bend' | 'drag' | 'anchor'
      kind: EditHandleKind
      id: number
      x: number
      y: number
      z: number
      visible: boolean
      pick: PickTarget | null
    }[]
    /** The knob's spot is behind its own target shape (it hides). */
    knobOccluded?: boolean
  } | null = null
  private handleUniforms = createHandleUniforms()
  /** The selected line's halo material and its resting opacity (a hovered
   * head / knob brightens it). */
  private selectHalo: { mat: THREE.Material; base: number } | null = null
  /** The hovered handle (its glow + growth run HANDLE_HOVER_MS from `start`). */
  private handleHover: { id: number; start: number } | null = null
  /** Cost of the lit label passes (probe connLabelPerf, TASK 2): the last
   * build's placement pass (growth, screen pass, spot lists) and the
   * settle-time resolve (last, worst, count). */
  private connLabelPerf = {
    buildMs: 0,
    resolveMs: 0,
    resolveMaxMs: 0,
    resolves: 0,
    connBuildMs: 0,
    connBuildMaxMs: 0,
    connBuilds: 0,
    jobSlices: 0,
    jobMaxSliceMs: 0,
    jobWallMs: 0,
    jobsCancelled: 0,
  }
  /** The connection the pointer rests on (its label shows whole). */
  private connLabelHoverId: string | null = null
  private readonly boardTooltip = new BoardTooltip()
  /** Text-bearing features on each card's top face (the type chip, the
   * title), CARD-LOCAL — recorded by buildCard, translated by the card's
   * position in buildConnections, where lit label plates keep off them. */
  private cardTextRects = new Map<string, Box[]>()
  /** Host-measured overlay insets (css px) for fit-to-screen — see
   * setSafeAreaProvider. */
  private safeAreaProvider: (() => CameraViewportInsets) | null = null
  private landscapeInsets: CameraViewportInsets = {}
  /** The insets the last fit-to-screen framed inside (see frame()). */
  private lastFitInsets: { left: number; right: number; top: number; bottom: number } | null = null
  /** batch(): nesting depth, and whether a rebuild was requested inside it. */
  private batchDepth = 0
  private batchDirty = false
  /** Each connection's centreline as built (the ribbon's samples,
   * layer-local x / height / z) — the connLabelWireInfo probe measures every
   * label plate against its OWN wire with it, the arrow probe samples the
   * line's contrast along it. */
  private connLines = new Map<string, { x: number; y: number; z: number }[]>()
  /** Every connection's flat arrowhead as the last connection build drew it
   * (arrowheadInfo probe; the label passes keep off the lit ones): its tip
   * and axis (layer-local), the target's rect, the 2D stroke and — lit — the
   * ink style it wears (inkLine.ts). Unlit ribbons keep Clean's 14 × ±5
   * triangle (`ink` null). */
  private arrowDebug: ConnectionArrow[] = []

  /** The floor dressing (slab, grid, border, ground shadow) fades with the
   * 2D↔3D morph: 0 = the flat 2D reading, 1 = the dressed board. The
   * material list is (re)registered by buildFloor on every rebuild; base*
   * capture the material's resting blend/depth state so applyFloorAlpha can
   * restore it once the fade lands (see the layering invariant there). */
  private floorFade: {
    mat: THREE.Material
    base: number
    uniform?: THREE.IUniform<number>
    baseTransparent: boolean
    baseDepthWrite: boolean
  }[] = []
  private floorAlpha = 1
  private floorTween: { from: number; to: number; start: number; duration: number } | null = null
  /** The pose the last enter morph started from (dev probe: e2e asserts the
   * framing identity deterministically instead of racing the tween). */
  private lastEnterStart: ReturnType<CameraRig['getPose']> | null = null

  /** Theme 3D surface: sanitized spec builders + environment +
   * pixel-snap, resolved OUTSIDE the chunk (plugins/theme3d.ts). */
  private theme3d: Theme3dSource | null = null
  private shapes = new BoardShapes()
  private env3d: Environment3D | null = null
  /** Micro-animation registry (spec spin/bob) — transform-only ticking, no
   * rebuilds. Empty for the default theme, so the idle-rAF-0 bar holds. */
  private motionUnits: {
    obj: THREE.Object3D
    bob?: { amp: number; speed: number; phase: number }
    spinObj?: THREE.Object3D
    spinSpeed?: number
  }[] = []
  /** Camera-facing theme-asset planes (NodeSpec3D geometry 'billboard') —
   * re-oriented before every render, so orbiting keeps them front-on. */
  private billboards: THREE.Mesh[] = []
  /** Whether the current floor carries a theme floorTexture (probe). */
  private floorTextured = false
  /** Raw-sRGB clone of the theme floorTexture (the custom floor shader needs
   * authored values back from the sampler, not a hardware sRGB decode). */
  private floorMapClone: { src: THREE.Texture; clone: THREE.Texture } | null = null
  /** Eight-bit breakaway blocks stay in one InstancedMesh. Their offsets live
   * only in this Scene3D instance, so rebuilds preserve play while reloads reset. */
  private voxelScatter: {
    mesh: THREE.InstancedMesh
    floor: THREE.Group
    fragments: Map<string, VoxelFragment>
    interactive: boolean
  } | null = null
  private voxelTransient = new Map<string, { dx: number; dz: number; rotationY: number }>()
  private voxelAnimations = new Map<string, VoxelAnimation>()
  private hoveredVoxelId: string | null = null
  private readonly voxelMatrix = new THREE.Matrix4()
  private readonly voxelQuaternion = new THREE.Quaternion()
  private readonly voxelScale = new THREE.Vector3()
  private readonly voxelUp = new THREE.Vector3(0, 1, 0)

  /** In-flight connection-edit gesture (single selected connection): endpoint
   * re-anchor, bend insert/move, label slide — the 2D engine's gestures. */
  private connGrabY = 0
  private connEdit:
    | { mode: 'endpoint'; connId: string; end: 'source' | 'target'; preview: Position | null; hoverShapeId: string | null; snap?: number }
    | { mode: 'waypoint'; connId: string; index: number; working: Position[] }
    | { mode: 'pending'; connId: string; index: number; start: Position }
    | { mode: 'label'; connId: string; t: number; offset: number }
    | null = null

  private raf = 0
  private needsRender = false
  /** A shadow caster may have changed since the shadow map was last drawn. */
  private shadowsDirty = true
  private disposed = false
  private devProbeIdentity: unknown = null
  /** GL context resilience: render loop pauses while the context is
   * lost; the restore handler forces a full cache-backed rebuild so every
   * geometry/texture/SDF re-uploads into the fresh context. `contextRestores`
   * counts recoveries (dev probe — the e2e drill asserts the handler ran). */
  private contextLost = false
  private contextRestores = 0
  /** Showcase auto-orbit: drifts azimuth while nothing else claims the
   * camera; any gesture holds it (hold window pushed forward each held frame)
   * and a one-shot timer re-kicks the loop once the hold expires — so a
   * paused showcase costs zero rAF, same as idle. */
  private showcase = false
  private showcaseHoldUntil = 0
  private showcaseResumeTimer: number | null = null
  private showcaseLastNow = 0
  // Projected-size LOD: recomputed when the camera settles (tracked here) or
  // after builds/resizes; `_lodSize` is a reused scratch for renderer.getSize.
  private wasAnimating = false
  private _lodSize = new THREE.Vector2()

  // pointer state
  private pointer: {
    mode: 'idle' | 'orbit' | 'pan' | 'dragNode' | 'dragGroup' | 'dragVoxel' | 'dragDecor' | 'connEdit'
    id: string | null
    lastX: number
    lastY: number
    grabDX: number
    grabDZ: number
    moved: boolean
    button: number
    /** Last world position a node/group drag dispatched (drop-snap input). */
    lastPos: { x: number; y: number } | null
    /** Group-drag capture (2D parity: members ride along by the drag delta). */
    groupDrag: GroupDragStart | null
  } = { mode: 'idle', id: null, lastX: 0, lastY: 0, grabDX: 0, grabDZ: 0, moved: false, button: 0, lastPos: null, groupDrag: null }

  private detachFns: (() => void)[] = []

  // ── render-profile surface (PBR theme-by-theme migration) ──────────────────
  // 'unlit' is the historical pipeline: MeshBasicMaterial + raw-sRGB shaders,
  // no GPU lights, NoToneMapping. Themes migrate individually by declaring an
  // `environment.lighting` block; until a lit theme is active these hold their
  // unlit values, and `sceneStats()` is the e2e contract for that (the pinned
  // unlit suites assert profile 'unlit' / 0 lights / no shadow map / no IBL).
  private renderProfile: 'unlit' | 'lit' = 'unlit'
  /** Post/quality tier — 'high' until the lit post stack lands and a theme
   * (or the auto-degrade governor) moves it. */
  private qualityTier: 'high' | 'medium' | 'low' = 'high'
  /** Active composer pass count (0 = composer-less direct render). */
  private composerPassCount = 0
  /** The lit profile's fixed light rig (null while unlit). */
  private litRig: LightRig | null = null
  /** Whether this scene holds a ref on the shared PMREM room environment. */
  private litEnvHeld = false
  /** The IBL build in flight, if any — the compile gate waits on it. */
  private envPending: Promise<void> | null = null
  /** Bumped on every release, so a build that lands late is dropped. */
  private envSeq = 0
  /** The lit post stack (own lazy chunk; null = composer-less render). */
  private post: PostStack | null = null
  private warmingPost: PostStack | null = null
  private postLoading = false
  /** Auto-degrade bookkeeping (lit frames only): EMA of renderFrame cost. */
  private frameCostEma = 0
  private slowFrames = 0
  /** rAF timestamp of the last rendered frame (0 = the loop went idle). */
  private lastRenderAt = 0
  /** performance.now() when the last rendered tick finished its work… */
  private lastTickEnd = 0
  /** …and when the rAF that runs the NEXT tick was requested (governor). */
  private rafRequestedAt = 0

  // ── scene decoration (per-diagram shared setting — decor track) ────────────
  private sceneDecor: SceneDecor3D | null = null
  /** Background world actually built by the last buildFloor (probe/e2e). */
  private bgWorldBuilt: 'sky' | 'workbench' | 'city' | 'studio' | 'void' | null = null
  private decorBuild: DecorBuildResult | null = null
  private decorWarming: Promise<void> | null = null
  /** Blender decor meshes in flight / arrived (see buildDecor). */
  private decorAssetsPending: Promise<void> | null = null
  private decorAssetsKey = ''
  private decorInset = 0
  /** City background geometry, cached per (board footprint, seed): every
   * full rebuild re-dresses it with fresh materials instead of re-running
   * the 59-78 ms builder (view3d-quality 2026-10-08, `floorMs` on city). */
  private cityGeom: { key: string; geom: CityGeometry } | null = null
  /** The in-flight time-sliced city build (null once settled or cancelled). */
  private cityJob: { key: string; promise: Promise<CityGeometry | null> } | null = null
  /** Resolves once the current floor's city is attached — the compile gate
   * waits on it, so the previous frame stays on screen meanwhile. */
  private cityPending: Promise<void> | null = null
  /** The current floor's city mount point (cleared by clearRoot). */
  private cityHolder: THREE.Group | null = null
  /** Lit slab geometries (bevel + creased normals) by dimensions. The cards,
   * plinths and board slab of a rebuild mostly repeat the same few sizes,
   * and `toCreasedNormals` was ~24 ms of every full rebuild (profile of the
   * city decor pick, 2026-10-08). Entries no rebuild used are released at
   * the end of the next full rebuild. */
  private slabGeoCache = new Map<string, THREE.BufferGeometry>()
  private slabGeoUsed = new Set<string>()
  /** Debug/perf: wall-clock cost of the last FULL rebuild (perfInfo probe). */
  private buildTimings = {
    totalMs: 0,
    floorMs: 0,
    decorMs: 0,
    builds: 0,
    firstFrameMs: 0,
    compileMs: 0,
    postFirstMs: 0,
    postFirstShadowMs: 0,
    /** `builds` when the first-frame probe last fired (-1: not yet this build). */
    postFirstBuild: -1,
    postFirstComposed: false,
  }
  /** First-frame probe, armed by every full rebuild AND by the post-stack
   * mount: the next presented frame (plus the shadow pass split ahead of it,
   * see `primeShadowPass`) reports its own wall time and the programs it
   * still had to link. Re-armed per build so a rebuild never reports the
   * previous build's frame (loop1-r2 carried enter-3D's 170.300000011 ms
   * into the city pick, bit-identical). */
  private postFirstRenderPending = false
  /** Whether the camera was framed for the sky; null before the first build. */
  private framedSky: boolean | null = null
  /** Programs live before the probed frame's shadow pass (null: not started). */
  private postFirstBefore: Set<unknown> | null = null
  private postFirstNewPrograms: string[] = []
  private postFirstPriorPrograms: string[] = []
  private firstFramePending = false
  /** Scene-owned gradient backdrop (see backdrop.ts) — replaces a texture
   * `scene.background`, which the async compile gate cannot reach. */
  private backdrop: GradientBackdrop | null = null
  /** Shadow-depth programs warmed by the compile gate (see lit/shadowWarm.ts). */
  private readonly depthWarmer = new ShadowDepthWarmer()
  /** 1×1 target bound while the depth variants compile: three keys a program
   * on whether a target is bound (linear output, no tone mapping), and the
   * shadow pass always draws into one. */
  private depthWarmTarget: THREE.WebGLRenderTarget | null = null
  /** Camera that sees nothing — renders the shadow map alone (primeShadowPass). */
  private shadowPrimeCamera: THREE.PerspectiveCamera | null = null
  /** Async shader compile gate — see `scheduleCompile`. */
  private compiling = false
  private compileSeq = 0
  private compileWaiters: (() => void)[] = []
  /** When the gate first closed (0 = open): the ceiling is anchored HERE, so a
   * stream of superseding rebuilds cannot hold the loop indefinitely. */
  private compileGateSince = 0
  /** An enter morph is committed but its tween has not started (holdForEnter). */
  private enterPending = false
  /** Bumped by every enter/exit: a deferred enter checks it is still current. */
  private enterGen = 0
  private decorRefreshTimer: ReturnType<typeof setTimeout> | null = null
  /** The idle callback a fired decorRefreshTimer handed the rebuild to. */
  private decorRefreshIdle: number | null = null
  /** Floor pad/fracture actually used by the last buildFloor (decor inputs). */
  private lastFloorPad = { x: 88, y: 72 }
  private lastFractureBand = 0

  private canvas: HTMLCanvasElement
  private callbacks: Scene3DCallbacks

  constructor(canvas: HTMLCanvasElement, callbacks: Scene3DCallbacks) {
    this.canvas = canvas
    this.callbacks = callbacks
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true })
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.NoToneMapping
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    // three's shader-error check reads each program's link status and info
    // log on first use — a SYNCHRONOUS round trip that makes the page wait for
    // the GPU process to finish compiling. Without it a pending compile delays
    // the frame on the GPU side only; the main thread (UI, input) stays free.
    // Kept in development, where a broken shader must fail loudly.
    this.renderer.debug.checkShaderErrors = import.meta.env.DEV
    this.measureVsync()
    this.rig = new CameraRig(() => this.requestCameraRender())
    const resume = () => {
      this.lastMotionTick = 0
      this.skyTick = this.cloudTick = 0
      this.lastRenderAt = this.slowFrames = this.frameCostEma = 0
      if (!document.hidden) this.requestCameraRender()
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('pageshow', resume)
    this.detachFns.push(() => document.removeEventListener('visibilitychange', resume))
    this.detachFns.push(() => window.removeEventListener('pageshow', resume))
    this.scene.add(this.root)
    this.scene.add(this.smartGuideLayer)
    this.smartGuideLayer.name = 'smart-guides'
    preloadFonts(() => this.requestRender())
    this.attach()
    const rebuildLocalizedText = () => {
      this.buildSignature = ''
      this.rebuild()
    }
    prepareTitleFont(() => {
      if (!this.disposed && this.data.objects.length) rebuildLocalizedText()
    })
    i18n.on('languageChanged', rebuildLocalizedText)
    this.detachFns.push(() => i18n.off('languageChanged', rebuildLocalizedText))
    // Register as the live board so the Export tab can capture it without
    // importing the WebGL chunk. Last mount wins; dispose clears only if it's us.
    setActiveScene3D(this)

    // Dev-only introspection for honest e2e assertions (never used by app code).
    // Assigned to a TYPED target (`scene3dProbe.ts` augments Window), so the
    // compiler checks the key as well as the shape — through the old
    // `Record<string, unknown>` cast, any key at all typechecked.
    // VITE_SCENE3D_PROBE=on keeps it in a production build, so the quality loop
    // (scripts/view3d-quality) can measure load time on bundled code.
    if (import.meta.env.DEV || import.meta.env.VITE_SCENE3D_PROBE === 'on') {
      window.__scene3d = {
        getPose: () => this.rig.getPose(),
        // the base design pose the enter morph lands on (enterTargetPose)
        presetPose: () => this.rig.presetPoseFor(this.preset, this.contentBounds()),
        // honest readiness: a committed-but-unstarted enter and a pending
        // shader link are part of "the camera is still moving into place"
        // …and while a sliced label placement pass is pending (the plates
        // still show the previous pass): a probe reading labels before it
        // commits would grade a state nobody settles on
        isCameraAnimating: () =>
          this.rig.isAnimating() ||
          this.enterPending ||
          this.compiling ||
          this.connCompiling ||
          this.decorRebuildRaf !== null ||
          this.decorAssetsPending !== null ||
          this.decorWarming !== null ||
          this.labelJob !== null,
        enterPending: () => this.enterPending,
        /** Morph floor fade (0 = flat 2D reading, 1 = dressed board). */
        floorAlpha: () => this.floorAlpha,
        /** The pose the last enter morph STARTED from (framing identity). */
        enterStartPose: () => (this.lastEnterStart ? { ...this.lastEnterStart } : null),
        /** Debug/e2e: the RENDERED RGBA at client coords (renders synchronously
         * first, then reads the drawing buffer in the same task). Raycast
         * probes can't see draw-order bugs — the invisible-connections
         * regression passed every geometry assertion; only pixels catch it. */
        readPixel: (clientX: number, clientY: number) => {
          this.scene.updateMatrixWorld()
          this.renderFrame()
          const gl = this.renderer.getContext()
          const rect = this.canvas.getBoundingClientRect()
          const pr = this.renderer.getPixelRatio()
          const x = Math.round((clientX - rect.left) * pr)
          const y = Math.round(gl.drawingBufferHeight - (clientY - rect.top) * pr)
          const buf = new Uint8Array(4)
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf)
          return { r: buf[0], g: buf[1], b: buf[2], a: buf[3] }
        },
        /** Blend/depth state of the floor materials (the layering invariant). */
        floorFadeState: () =>
          this.floorFade.map((f) => ({ transparent: f.mat.transparent, depthWrite: f.mat.depthWrite })),
        /** Theme 3D surface state (edge glows, motions, environment). */
        theme3dInfo: () => {
          let glowCount = 0
          this.root.traverse((obj) => {
            if (obj.userData.edgeGlow) glowCount++
          })
          return {
            hasTheme: !!this.theme3d && !this.theme3d.motionOnly,
            glowCount,
            motionCount: this.motionUnits.length,
            fog: !!this.scene.fog,
            // the gradient is a scene-owned backdrop mesh now (backdrop.ts)
            bgIsGradient: this.backdrop?.visible === true && this.backdrop.parent === this.scene,
          }
        },
        nodeCount: () => this.nodeGroups.size,
        rendererInfo: () => ({ ...this.renderer.info.render }),
        /** Debug/e2e: perf-gate counters. Renders once so `calls`/`triangles`
         * reflect the CURRENT camera (frustum culling included). `texts`/`meshes`
         * are the built totals; `visibleTexts` tracks the LOD hide state. */
        sceneStats: (): Scene3dSceneStats => {
          // Accumulate renderer.info across the WHOLE frame: with the lit
          // composer active a frame is several internal renders (scene pass,
          // bloom mips, fullscreen quad) and per-render auto-reset would
          // report only the LAST one (1 call / 1 triangle — a vacuous gate).
          // Unlit frames are a single render, so manual reset changes nothing
          // there.
          const info = this.renderer.info
          const prevAuto = info.autoReset
          info.autoReset = false
          info.reset()
          this.renderFrame()
          info.autoReset = prevAuto
          let meshes = 0
          this.root.traverse((o) => {
            if ((o as THREE.Mesh).isMesh) meshes++
          })
          let visibleTexts = 0
          for (const t of this.texts) if (t.visible) visibleTexts++
          for (const t of this.connTexts) if (t.visible) visibleTexts++
          // Render-profile ground truth, measured off the live scene/renderer
          // (not the intent flags) so a probe assertion catches a profile that
          // half-applied: a light left mounted, a shadow map left on, a stray
          // composer pass — any of those is a real state leak between themes.
          let lightsCount = 0
          let shadowCasters = 0
          this.scene.traverse((o) => {
            // a parked practical (intensity 0, kept so programs never recompile) contributes nothing
            if ((o as THREE.Light).isLight && (o as THREE.Light).intensity > 0) lightsCount++
            if ((o as THREE.Mesh).isMesh && o.castShadow) shadowCasters++
          })
          return {
            nodes: this.nodeGroups.size,
            connections: this.data.connections.length,
            meshes,
            texts: this.texts.length + this.connTexts.length,
            visibleTexts,
            calls: this.renderer.info.render.calls,
            triangles: this.renderer.info.render.triangles,
            frame: this.renderer.info.render.frame,
            pixelRatio: this.renderer.getPixelRatio(),
            // Live GPU-side allocation counts (leak accounting):
            // three decrements these on geometry/texture .dispose(), so a
            // rebuild path that leaks shows up as a climbing plateau here.
            geometries: this.renderer.info.memory.geometries,
            textures: this.renderer.info.memory.textures,
            renderProfile: this.renderProfile,
            lightsCount,
            shadowMapEnabled: this.renderer.shadowMap.enabled,
            envMap: !!this.scene.environment,
            composerPasses: this.composerPassCount,
            qualityTier: this.qualityTier,
            shadowCasters,
          }
        },
        /** Debug/e2e: GL context-loss drill. force* use the renderer's
         * WEBGL_lose_context hooks; contextInfo exposes the recovery state so
         * the drill can assert the restore handler genuinely ran. */
        contextInfo: () => ({ lost: this.contextLost, restores: this.contextRestores }),
        forceContextLoss: () => this.renderer.forceContextLoss(),
        /** Debug/e2e: force the lit post tier (deterministic CI budgets). */
        setQualityTier: (tier: 'high' | 'medium' | 'low') => this.setQualityTier(tier),
        /** Debug/e2e: the decoration layer's live state (read-only). */
        decorInfo: (): Scene3dDecorInfo => ({
          refreshPending: this.decorRefreshTimer !== null || this.decorRefreshIdle !== null,
          packId: this.sceneDecor?.packId ?? null,
          density: this.sceneDecor?.density ?? null,
          seed: this.sceneDecor?.seed ?? null,
          boardStyle: this.sceneDecor?.boardStyle ?? null,
          background: this.sceneDecor?.background ?? null,
          world: this.bgWorldBuilt,
          visible: this.decorBuild?.group.visible ?? false,
          archetypes: this.decorBuild
            ? Object.entries(this.decorBuild.counts).map(([id, count]) => ({ id, count }))
            : [],
        }),
        perfInfo: () => ({
          ...this.buildTimings,
          programs: this.renderer.info.programs?.length ?? 0,
          programNames: (this.renderer.info.programs ?? []).map((p) => p.name),
          // every live program's cache key (names are the material's, ''
          // for nearly all): what a gesture added is a diff of these
          programKeys: (this.renderer.info.programs ?? []).map((p) => String((p as unknown as { cacheKey?: string }).cacheKey ?? '')),
          postFirstNewPrograms: [...this.postFirstNewPrograms],
          postFirstPriorPrograms: [...this.postFirstPriorPrograms],
          postFirstPending: this.postFirstRenderPending,
          postLive: this.post !== null,
          depthWarmVariants: this.depthWarmer.variantCount,
          slowFrames: this.slowFrameLog.map((f) => ({ ...f })),
          warmDraws: this.warmDraws,
          warmDrawMs: this.warmDrawMs,
        }),
        setSlowFrameMs: (ms: number) => {
          this.slowFrameMs = Math.max(1, ms)
        },
        benchFrames: (frames: number) => {
          // Synchronous GPU-honest frame timing: each frame orbits the camera,
          // advances the flow animations, renders through the real pipeline
          // and is FORCED to completion by a 1-px readback, so the interval is
          // the whole CPU+GPU cost — independent of vsync and of rAF pacing.
          const gl = this.renderer.getContext()
          const px = new Uint8Array(4)
          const start = this.rig.getPose()
          const times: number[] = []
          for (let i = 0; i < frames; i++) {
            const t0 = performance.now()
            this.rig.setPose({ ...start, azimuth: (start.azimuth + (i * 90) / frames) % 360 })
            this.stepFlow(t0)
            this.renderFrameInner()
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
            times.push(performance.now() - t0)
          }
          this.rig.setPose(start)
          this.updateNodeLod()
          // only the camera and the flow dots moved: the cached shadow map
          // is still exact (requestCameraRender) — a bench must not leave the
          // next measured window a shadow re-render it did not cause
          this.requestCameraRender()
          return times
        },
        decorProps: (archetypeId: string) => {
          const out: { x: number; y: number; z: number; scale: number; h: number; r: number; corners: [number, number, number][] }[] = []
          const m = new THREE.Matrix4()
          const v = new THREE.Vector3()
          const s = new THREE.Vector3()
          this.decorBuild?.group.updateMatrixWorld(true)
          this.decorBuild?.group.traverse((o) => {
            const im = o as THREE.InstancedMesh
            if (!im.isInstancedMesh || o.userData.decorArchetype !== archetypeId) return
            // the silhouette's own height (a moose's antler crown included):
            // the quality harness frames its close-ups on it
            if (!im.geometry.boundingBox) im.geometry.computeBoundingBox()
            const bb = im.geometry.boundingBox!
            // …and a rotation-safe plan radius about the origin (the box's
            // farthest corner), so a close-up can frame a FLAT prop too
            const r0 = Math.hypot(Math.max(-bb.min.x, bb.max.x), Math.max(-bb.min.z, bb.max.z))
            for (let i = 0; i < im.count; i++) {
              im.getMatrixAt(i, m)
              m.premultiply(im.matrixWorld)
              v.setFromMatrixPosition(m)
              s.setFromMatrixScale(m)
              // the geometry box's 8 corners in world space (posed, scaled):
              // what the harness projects to frame a close-up exactly
              const corners: [number, number, number][] = []
              for (const cx of [bb.min.x, bb.max.x]) {
                for (const cy of [bb.min.y, bb.max.y]) {
                  for (const cz of [bb.min.z, bb.max.z]) {
                    const w = new THREE.Vector3(cx, cy, cz).applyMatrix4(m)
                    corners.push([w.x, w.y, w.z])
                  }
                }
              }
              out.push({ x: v.x, y: v.y, z: v.z, scale: s.y, h: (bb.max.y - Math.min(0, bb.min.y)) * s.y, r: r0 * Math.max(s.x, s.z), corners })
            }
          })
          return out
        },
        skyInfo: () => this.sky?.info() ?? null,
        boardInfo: () => (this.boardBox ? { ...this.boardBox } : null),
        decorPlacementInput: () => (this.lastDecorInput ? JSON.parse(JSON.stringify(this.lastDecorInput)) : null),
        decorSilhouettes: (archetypeId: string) => {
          // every instance's projected SILHOUETTE box (its posed vertices
          // through the live camera, ≤ ~4 000 sampled a mesh) — a geometry
          // box's corners overshoot a round or long prop by up to √2
          const rect = this.canvas.getBoundingClientRect()
          const cam = this.rig.camera
          cam.updateMatrixWorld()
          this.decorBuild?.group.updateMatrixWorld(true)
          const out: { x0: number; y0: number; x1: number; y1: number }[] = []
          const m = new THREE.Matrix4()
          const v = new THREE.Vector3()
          this.decorBuild?.group.traverse((o) => {
            const im = o as THREE.InstancedMesh
            if (!im.isInstancedMesh || o.userData.decorArchetype !== archetypeId) return
            const pos = im.geometry.getAttribute('position')
            const step = Math.max(1, Math.floor(pos.count / 4000))
            for (let i = 0; i < im.count; i++) {
              im.getMatrixAt(i, m)
              m.premultiply(im.matrixWorld)
              const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
              for (let k = 0; k < pos.count; k += step) {
                v.fromBufferAttribute(pos, k).applyMatrix4(m).project(cam)
                const sx = rect.left + ((v.x + 1) / 2) * rect.width
                const sy = rect.top + ((1 - v.y) / 2) * rect.height
                b.x0 = Math.min(b.x0, sx)
                b.x1 = Math.max(b.x1, sx)
                b.y0 = Math.min(b.y0, sy)
                b.y1 = Math.max(b.y1, sy)
              }
              out.push(b)
            }
          })
          return out
        },
        projectWorld: (points: { x: number; y: number; z: number }[]) => {
          const rect = this.canvas.getBoundingClientRect()
          const cam = this.rig.camera
          cam.updateMatrixWorld()
          const v = new THREE.Vector3()
          return points.map((p) => {
            v.set(p.x, p.y, p.z).project(cam)
            return { x: rect.left + ((v.x + 1) / 2) * rect.width, y: rect.top + ((1 - v.y) / 2) * rect.height }
          })
        },
        arrowheadInfo: (): Scene3dArrowhead[] => this.arrowheadProbe(),
        connLayerInfo: (): Scene3dConnLayer => {
          // what the connection layer is made of: geometry types by count,
          // the ink meshes (casings + cores), and whether anything casts a
          // shadow (the lit cables did; the ink lines must not)
          const geometryTypes: Record<string, number> = {}
          let inkMeshes = 0
          let inkCores = 0
          let shadowCasters = 0
          this.connLayer.traverse((o) => {
            const mesh = o as THREE.Mesh
            if (!mesh.isMesh || this.connTexts.includes(o as Text)) return
            geometryTypes[mesh.geometry.type] = (geometryTypes[mesh.geometry.type] ?? 0) + 1
            if (o.userData.ink) inkMeshes++
            if (o.userData.ink === 'core') inkCores++
            if (mesh.castShadow) shadowCasters++
          })
          return {
            geometryTypes,
            inkMeshes,
            inkCores,
            shadowCasters,
            inkSet: this.renderProfile === 'lit' && !this.cableMode ? this.inkSet() : null,
            cables: this.cables.size,
            signalSeconds: this.signalTime.value,
            sceneSeconds: this.sceneTime.value,
          }
        },
        setPose: (pose: Partial<Scene3dPose>) => {
          this.rig.setPose({ ...this.rig.getPose(), ...pose })
          // a jump-cut lands at once: what a settled camera re-evaluates
          // (LOD, the labels it shows, the chevrons it sees) follows, as it
          // would after an orbit that ended here
          this.updateNodeLod()
          this.requestRender()
        },
        forceContextRestore: () => this.renderer.forceContextRestore(),
        /** Debug/e2e: showcase auto-orbit state (on + currently held?). */
        showcaseInfo: () => ({
          on: this.showcase,
          holding: this.pointer.mode !== 'idle' || performance.now() < this.showcaseHoldUntil,
        }),
        nodeWorldPos: (id: string) => {
          const g = this.nodeGroups.get(id)
          return g ? { x: g.position.x, y: g.position.z } : null
        },
        anchorHeight: id => this.nodeGroups.get(id)?.userData.topY ?? this.groupPlates.get(id)?.userData.topY ?? 0,
        ...boardContentProbe({
          scene: this.scene, root: this.root, canvas: this.canvas, camera: this.rig.camera, nodes: this.nodeGroups,
          fitBoxes: () => this.nodeFitBoxes(),
          solids: () => this.nodeSolids(),
          connections: () => ({
            layer: this.connLayer, lines: this.connLines, texts: this.connTexts, plates: this.connLabelScalers,
            selected: this.selectedIds, hovered: this.connLabelHoverId, growth: this.connLabelGrowth,
          }),
        }),
        connLabelPerf: () => ({ ...this.connLabelPerf }),
        /** Debug/probe: the background world's fabric manifest (walk-up /
         * cornice / roof-treatment counts for the Montréal city ring). */
        cityFabricInfo: () => {
          let found: unknown = null
          this.root.traverse((o) => {
            if (o.userData.cityFabric) found = o.userData.cityFabric
          })
          return found
        },
        /** Debug/probe: the city's Mont-Royal — which mesh it wears and its
         * WORLD box (the drawn `city-mount` part), for the harness close-up. */
        cityMountInfo: () => {
          let out: Scene3dCityMount | null = null
          this.root.updateMatrixWorld()
          this.root.traverse((o) => {
            const seat = o.userData.cityMount as { r: number; source: 'glb' | 'procedural' } | null | undefined
            if (out || !seat) return
            let mesh: THREE.Mesh | null = null
            o.traverse((c) => {
              if (!mesh && c.userData.bgPart === 'city-mount') mesh = c as THREE.Mesh
            })
            if (!mesh) return
            const box = new THREE.Box3().setFromObject(mesh)
            const tris = (g: THREE.BufferGeometry) => (g.index ? g.index.count : g.getAttribute('position').count) / 3
            out = {
              source: seat.source,
              min: [box.min.x, box.min.y, box.min.z],
              max: [box.max.x, box.max.y, box.max.z],
              radius: seat.r,
              triangles: tris((mesh as THREE.Mesh).geometry),
            }
          })
          return out
        },
        smartGuideInfo: () => ({
          guides: this.smartGuides.map((guide) => ({ ...guide })),
          candidates: this.smartGuideCandidates.length,
          snapped: { ...this.smartGuideSnap },
          lastDropSnap: { ...this.lastDropGuideSnap },
        }),
        /** Debug/e2e: fly the camera to a world point at the given distance. */
        focusWorld: (x: number, z: number, distance: number) => {
          const pose = this.rig.getPose()
          this.rig.tweenTo({ ...pose, targetX: x, targetZ: z, distance })
        },
        /** Debug/e2e: what a pointer at these client coords would pick (read-only). */
        pickAt: (clientX: number, clientY: number) => this.pickClient(clientX, clientY)?.target ?? null,
        connectionIds: () => this.data.connections.map((c) => c.id),
        /** Debug/e2e: focus-flow animation state (2D-parity focus effects).
         * `phase` is the first unit's normalized animation phase — asserting
         * progress on it is robust to path length and frame pacing. */
        flowInfo: () => {
          if (this.cables.size) {
            const signals = this.activeCableSignals
            const lead = signals?.lead(this.signalTime.value)
            const units = signals?.count ?? 0
            return { units, flat: this.flowUnits.length, kinds: Array<string>(units).fill(this.highlightStyle), dotPos: lead ? { x: lead.x, z: lead.z } : null, phase: lead?.phase ?? null }
          }
          return {
            units: this.flowUnits.length,
            flat: this.flowUnits.length,
            kinds: this.flowUnits.map((u) => u.kind),
            dotPos: this.flowUnits[0]?.dot
              ? { x: this.flowUnits[0].dot.position.x, z: this.flowUnits[0].dot.position.z }
              : (this.flowUnits[0]?.pos ?? null),
            phase: this.flowUnits[0]?.lastT ?? null,
          }
        },
        /** Debug/e2e: the grid toggle + whether the floor dots currently show. */
        gridInfo: () => ({
          showGrid: this.showGrid,
          dotsVisible: this.floorGridToggle
            ? !this.floorGridToggle.uniform.value.equals(this.floorGridToggle.off)
            : this.litFloorGrid
              ? this.litFloorGrid.mat.map !== this.litFloorGrid.off
              : false,
        }),
        /** Debug/e2e: mounted theme assets — custom bodies by asset id, the
         * floorTexture flag, whether the sky is an equirect texture, and the
         * voxel-scatter instance count (FloorSpec3D.scatter). */
        assetInfo: () => {
          const mounted: string[] = []
          let voxels = 0
          this.root.traverse((obj) => {
            if (typeof obj.userData.assetBody === 'string') mounted.push(obj.userData.assetBody)
            if (typeof obj.userData.voxelScatter === 'number') voxels += obj.userData.voxelScatter
          })
          return {
            mounted,
            billboards: this.billboards.length,
            floorTextured: this.floorTextured,
            bgIsEquirect:
              this.scene.background instanceof THREE.Texture &&
              this.scene.background.mapping === THREE.EquirectangularReflectionMapping,
            voxels,
          }
        },
        /** Debug/e2e: loose floor fragments and their current scene-only state. */
        voxelInfo: () => {
          const live = this.voxelScatter
          if (!live) return { count: 0, interactive: false, displaced: 0, fragments: [] }
          this.scene.updateMatrixWorld()
          return {
            count: live.fragments.size,
            interactive: live.interactive,
            displaced: this.voxelTransient.size,
            fragments: [...live.fragments.values()].map((fragment) => {
              const world = live.floor.localToWorld(fragment.position.clone())
              return { id: fragment.id, x: world.x, y: world.y, z: world.z }
            }),
          }
        },
        /** Debug/e2e: a connection ribbon's effective opacity (focus dim). */
        connectionAlpha: (id: string) => {
          let found: number | null = null
          this.connLayer.traverse((o) => {
            const pick = o.userData.pick as PickTarget | undefined
            if (pick?.kind === 'connection' && pick.id === id) {
              found = ((o as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity
            }
          })
          return found
        },
        /** Debug/e2e: the scene-side selection (lags the store by a React
         * effect — gestures that need edit handles must wait for it). */
        selectionIds: () => [...this.selectedIds],
        /** Debug/e2e: per-group platform state — the derived rect (autoSize
         * re-hug), the rect the plate was BUILT with (fast-path resize proof),
         * and whether the built plate carries the selection visual. */
        groupInfo: () =>
          this.data.groups.map((g) => {
            const plate = this.groupPlates.get(g.id)
            return {
              id: g.id,
              rect: this.groupRect(g),
              builtRect: (plate?.userData.rect as Rect | undefined) ?? null,
              platePos: plate ? { x: plate.position.x, y: plate.position.z } : null,
              selectedVisual: plate?.userData.groupSelected === true,
              members: g.objectIds.length,
            }
          }),
        /** Debug/e2e: world-space edit points of a connection (endpoints, mid,
         * label center, bends) + the connection plane height — read-only, so
         * tests can aim REAL pointer gestures at the right pixels. */
        connEditPoints: (id: string) => {
          const geom = this.connGeoms.get(id)
          const conn = this.data.connections.find((c) => c.id === id)
          if (!geom || !conn) return null
          const t = conn.labelPosition ?? 0.5
          const off = Math.max(-40, Math.min(40, conn.labelOffset ?? 0))
          const pt = pathPoint(geom, t)
          const tan = pathTangent(geom, t)
          // the lit chrome's handles sit on the drawn line (the source on its
          // first point, the target knob behind the head; the head itself
          // when the knob is hidden)
          const chrome = this.editChrome?.connId === id ? this.editChrome : null
          const src = chrome?.items.find((h) => h.role === 'source')
          const knob = chrome?.items.find((h) => h.role === 'knob')
          const head = chrome ? this.arrowDebug.find((a) => a.connId === id)?.head : undefined
          const to = knob?.visible ? { x: knob.x, y: knob.z } : head ? { x: head.x - Math.cos(head.angle) * 5, y: head.z - Math.sin(head.angle) * 5 } : null
          return {
            from: src ? { x: src.x, y: src.z } : { x: geom.fromEdge.x, y: geom.fromEdge.y },
            to: to ?? { x: geom.toEdge.x, y: geom.toEdge.y },
            mid: pathPoint(geom, 0.5),
            label: this.connectionCaption(conn) ? { x: pt.x - tan.y * off, y: pt.y + tan.x * off } : null,
            waypoints: (conn.waypoints ?? []).map((w) => ({ ...w })),
            planeY: this.connLayer.position.y,
          }
        },
        editHandleInfo: () => {
          const chrome = this.editChrome
          if (!chrome) return null
          this.updateEditHandles()
          const cam = this.rig.camera
          const rect = this.canvas.getBoundingClientRect()
          cam.updateMatrixWorld()
          this.connLayer.updateWorldMatrix(true, false)
          const layerM = this.connLayer.matrixWorld
          const scr = (x: number, y: number, z: number) => {
            const p = new THREE.Vector3(x, y, z).applyMatrix4(layerM).project(cam)
            return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height }
          }
          const dark = this.palette?.dark === true
          const handles = chrome.items.map((h) => {
            const s = scr(h.x, h.y, h.z)
            const look = handleStyle(h.kind, dark)
            const d = this.handleDrawnDiameter(h)
            return {
              role: h.role,
              kind: h.kind,
              id: h.id,
              visible: h.visible,
              x: +s.x.toFixed(2),
              y: +s.y.toFixed(2),
              diameterPx: +d.toFixed(2),
              bodyPx: +(look.diameter - 2 * look.ringW).toFixed(2),
              hitPx: handleHitRadius(look.diameter),
              ly: h.y,
            }
          })
          // the endpoint-drag preview as built (its ink attributes)
          let preview: { name: string; minCss: number; maxCss: number; dash: number[]; opacity: number; css: string } | null = null
          this.connLayer.traverse((o) => {
            if (o.userData.ink !== 'preview') return
            const g = (o as THREE.Mesh).geometry
            const m = (o as THREE.Mesh).material as THREE.MeshBasicMaterial
            const p = g.getAttribute('aParam')
            const c = g.getAttribute('aCap')
            const ds = g.getAttribute('aDash')
            preview = {
              name: o.name,
              minCss: 2 * p.getY(0),
              maxCss: 2 * c.getX(0),
              // [on, period] in css px at the orbit target's scale
              dash: [ds.getX(0), ds.getY(0)].map((x) => +(x / this.inkUniforms.uInkWppTarget.value).toFixed(2)),
              opacity: m.opacity,
              css: '#' + m.color.getHexString(THREE.SRGBColorSpace),
            }
          })
          // the bead: centre on screen, its fade and clearance
          const beadUnit = this.flowUnits.find((u) => u.bead?.connId === chrome.connId && u.pos)
          const lineY = this.connLines.get(chrome.connId)?.[0]?.y ?? 0
          const bead = beadUnit
            ? { ...scr(beadUnit.pos!.x, lineY, beadUnit.pos!.z), fade: +beadUnit.bead!.fade.toFixed(4), clearPx: +beadUnit.bead!.clearPx.toFixed(2), phase: beadUnit.lastT ?? null }
            : null
          const arrow = this.arrowDebug.find((a) => a.connId === chrome.connId)
          const head = arrow ? inkHeadAt(this.connLayer, arrow, cam, rect.height).tri.map((q) => scr(q.x, q.y, q.z)) : null
          const knob = handles.find((h) => h.role === 'knob' && h.visible)
          let gap: number | null = null
          let knobTip: number | null = null
          // the knob's disc edge to the head triangle, as drawn, and its
          // centre to the tip (it sits ON the tip: the 2D destination dot)
          if (knob && head) {
            gap = +discTriangleGap(knob, knob.diameterPx / 2, head).toFixed(2)
            knobTip = +Math.hypot(knob.x - head[0].x, knob.y - head[0].y).toFixed(2)
          }
          const line = this.connLines.get(chrome.connId)
          const src = handles.find((h) => h.role === 'source')
          const first = line?.[0] ? scr(line[0].x, line[0].y, line[0].z) : null
          return {
            connId: chrome.connId,
            handles,
            head,
            knobHeadGapPx: gap,
            knobTipPx: knobTip,
            sourceOffLinePx: src && first ? +Math.hypot(src.x - first.x, src.y - first.y).toFixed(2) : -1,
            hover: { id: this.handleUniforms.uHoverId.value, t: this.handleUniforms.uHoverT.value },
            pressId: this.handleUniforms.uPressId.value,
            knobOccluded: chrome.knobOccluded === true,
            preview,
            bead,
            haloOpacity: this.selectHalo ? +(this.selectHalo.mat as THREE.MeshBasicMaterial).opacity.toFixed(4) : null,
            haloBase: this.selectHalo?.base ?? null,
            handleOrder: (() => {
              let o = -1
              this.connLayer.traverse((x) => {
                if (x.name === 'edit-handles' || x.name === 'edit-handles-xray') o = Math.max(o, x.renderOrder)
              })
              return o
            })(),
            // the label plates and their text, as drawn
            labelOrderMax: Math.max(-1, ...this.connLabelScalers.map((s) => s.plate.renderOrder), ...this.connTexts.map((t) => t.renderOrder)),
            minHandleOrder: (() => {
              let o = Infinity
              this.connLayer.traverse((x) => {
                if (x.name === 'edit-handles' || x.name === 'edit-handles-xray') o = Math.min(o, x.renderOrder)
              })
              return o
            })(),
          }
        },
        // `satisfies`, not a cast, and it is the whole point of the type.
        //
        // Seven e2e spec files each described this object in their own
        // `declare global`, and they disagreed — see `scene3dProbe.ts` for what
        // the first merged program measured. This one line makes `npm run build`
        // the comparison: a member added here without being declared there is an
        // excess-property error, a member declared there and not installed here
        // is a missing-property error.
        // `satisfies` on top of the typed target, and it is not redundant for
        // two reasons. It names the contract at the point a reader is editing
        // the literal; and it is what USES the `import type` above, which is
        // what keeps `scene3dProbe.ts` in this program — and a global
        // augmentation only applies while its module is in the program. Drop
        // the import and `window.__scene3d` stops existing here (TS2339).
      } satisfies Scene3dProbe
      this.devProbeIdentity = window.__scene3d
    }
  }

  // ── host API ───────────────────────────────────────────────────────────────

  /** Last css size `setSize` applied (null: never called). */
  private hostSize: { w: number; h: number } | null = null

  setSize(width: number, height: number): void {
    // A ResizeObserver callback with the size unchanged (layout settling
    // while the enter crossfade runs) must not reallocate anything: at DPR 2
    // post.setSize re-creates the composer's MSAA buffers, the AO targets and
    // the bloom mip chain at 3200 x 2000, and the next composed frame pays
    // their allocation (loop4-r1-dpr2: one 277 ms composed frame ~680 ms
    // after the first one, DPR 2 only).
    // (compared with the last size the HOST gave, not renderer.getSize: the
    // renderer starts at the canvas default 300 x 150, which a first call of
    // that exact size must still apply to the rig)
    if (this.hostSize && this.hostSize.w === width && this.hostSize.h === height) return
    const followPreset = this.hostSize && this.renderProfile === 'lit' && this.safeAreaProvider &&
      !this.rig.dirty && !this.rig.isAnimating() && !this.enterPending && !this.showcase && this.pointer.mode === 'idle'
    this.hostSize = { w: width, h: height }
    this.lastFitInsets = null
    this.insetsMemo = null
    this.resizedSinceFrame = true
    this.renderer.setSize(width, height, false)
    this.post?.setSize(width, height)
    this.clouds?.stage.setSize(width, height)
    this.rig.setViewport(width, height)
    if (followPreset && width > 1 && height > 1) this.rig.setPose(this.enterTargetPose())
    this.skyReplant = true
    this.updateNodeLod() // viewport height changed → projected sizes changed
    this.requestRender()
  }

  /**
   * Export the live board as a PNG at the CURRENT camera framing.
   *
   * Renders one frame at `scale`× the CSS size (clamped to a safe max edge for
   * supersampling), then snapshots the drawing buffer with `toDataURL` in the
   * SAME synchronous task — the reliability guarantee the readPixel probe leans
   * on, so it works even though the renderer keeps `preserveDrawingBuffer`
   * false. The live pixel ratio + a repaint are restored before returning, so
   * the on-screen board is untouched. Aspect is unchanged (same CSS size), so
   * the camera needs no update.
   */
  capturePng(scale = 2): Blob {
    const css = this.renderer.getSize(new THREE.Vector2())
    const maxEdge = 8192
    const ratio = Math.max(
      1,
      Math.min(scale, maxEdge / Math.max(1, css.x), maxEdge / Math.max(1, css.y)),
    )
    const prevRatio = this.renderer.getPixelRatio()
    this.renderer.setPixelRatio(ratio) // three re-applies the drawing-buffer size
    this.post?.setSize(css.x, css.y) // composer targets track the new buffer size
    this.clouds?.stage.setSize(css.x, css.y)
    this.scene.updateMatrixWorld()
    for (const b of this.billboards) b.quaternion.copy(this.rig.camera.quaternion)
    this.renderFrame()
    const dataUrl = this.canvas.toDataURL('image/png')
    this.renderer.setPixelRatio(prevRatio)
    this.post?.setSize(css.x, css.y)
    this.clouds?.stage.setSize(css.x, css.y)
    this.resizedSinceFrame = true
    this.requestRender()

    const comma = dataUrl.indexOf(',')
    const bin = atob(dataUrl.slice(comma + 1))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new Blob([bytes], { type: 'image/png' })
  }

  /** Install a complete look before applying its lighting or rebuilding geometry.
   * A palette-only edit keeps the active source. An explicit null removes it. */
  setSkin(skin: SkinConfig, source: Theme3dSource | null = this.theme3d, mode = this.resolvedTheme): void {
    this.skin = skin
    this.palette = resolve3dPalette(skin)
    this.resolvedTheme = mode
    this.setTheme3d(source)
  }

  setResolvedTheme(theme: 'light' | 'dark'): void {
    if (theme === this.resolvedTheme) return
    this.resolvedTheme = theme
    this.buildSignature = ''
    this.rebuild()
  }

  /** Install the theme's 3D surface — spec builders, environment,
   * pixel-snap. Resolved by the host via `plugins/theme3d.themeFor3d`. */
  setTheme3d(theme: Theme3dSource | null): void {
    const themeChanged = theme?.themeId !== this.theme3d?.themeId
    // A plugin update can replace the bytes while keeping both ids. A spec
    // refresh within one revision keeps the same manifest and decoded assets.
    if (this.theme3d && (themeChanged || theme?.assets !== this.theme3d.assets)) {
      disposeThemeAssets()
      this.floorMapClone?.clone.dispose()
      this.floorMapClone = null
    }
    if (themeChanged) {
      this.voxelTransient.clear()
      this.voxelAnimations.clear()
      this.hoveredVoxelId = null
    }
    this.theme3d = theme
    this.shapes = new BoardShapes(theme?.pixelSnap)
    this.applyEnvironment()
    this.buildSignature = ''
    this.rebuild()
  }

  /** The single render choke point — every pixel this engine produces flows
   * through here (loop, probes, capture), so the lit post stack can slot a
   * composer in without touching call sites. */
  private renderFrame(): void {
    if (this.firstFramePending) {
      // perf probe: the first frame after a full build pays program compiles
      // and texture uploads — measure it, it is the visible hitch
      this.firstFramePending = false
      const t0 = performance.now()
      this.renderFrameInner()
      this.buildTimings.firstFrameMs = performance.now() - t0
    } else {
      this.renderFrameInner()
    }
    // the new build now holds every program it draws with (including the
    // shadow-depth variants acquired by this frame) — the old build's
    // materials can go without taking a shared program down with them
    this.flushRetiredMaterials()
  }

  private renderFrameInner(): void {
    if (this.shadowsDirty) {
      // autoUpdate is off under the lit profile (see requestCameraRender);
      // three clears needsUpdate itself after re-rendering the map
      this.renderer.shadowMap.needsUpdate = true
      this.shadowsDirty = false
    }
    if (this.postFirstRenderPending) {
      // perf probe: which programs did the first frame of this build (or of
      // the freshly mounted post stack) still have to link? Each one is a
      // synchronous stall the warm-up missed. The shadow pass split ahead of
      // it (primeShadowPass) already took the `before` snapshot, so its links
      // are counted here too.
      this.postFirstRenderPending = false
      const before = this.postFirstBefore ?? new Set<unknown>(this.renderer.info.programs ?? [])
      this.postFirstBefore = null
      this.postFirstPriorPrograms = (this.renderer.info.programs ?? [])
        .filter((p) => before.has(p))
        .map((p) => `${p.name}|${p.cacheKey}`)
      const t0 = performance.now()
      this.renderComposed()
      this.buildTimings.postFirstMs = performance.now() - t0
      this.buildTimings.postFirstBuild = this.buildTimings.builds
      this.buildTimings.postFirstComposed = this.post !== null
      this.postFirstNewPrograms = (this.renderer.info.programs ?? [])
        .filter((p) => !before.has(p))
        .map((p) => `${p.name}|${p.cacheKey}`)
      return
    }
    this.renderComposed()
  }

  private renderComposed(): void {
    this.clouds?.paint()
    this.updateInkUniforms()
    this.updateEditHandles()
    this.updateInkBeads()
    if (this.post) {
      this.post.render(this.focusBox, this.style.picture === 'drawn' ? (this.palette?.dark ? 'dark' : 'light') : undefined)
      return
    }
    this.renderer.render(this.scene, this.rig.camera)
  }

  /** Arm the first-frame probe for a new program set (a full build or a post
   * stack swap) — nothing of the previous measurement is carried over. */
  private armFirstFrameProbe(): void {
    this.postFirstRenderPending = true
    this.postFirstBefore = null
    this.postFirstNewPrograms = []
    this.postFirstPriorPrograms = []
    this.buildTimings.postFirstMs = 0
    this.buildTimings.postFirstShadowMs = 0
    this.buildTimings.postFirstBuild = -1
    this.buildTimings.postFirstComposed = false
  }

  /** Render the shadow map ALONE, in its own task, ahead of the first
   * composed frame of a build / post-stack swap.
   *
   * The shadow pass (every caster into a 2-4k depth map) and the composed
   * pass (scene + AO + bloom at DPR 2) used to share one task: enter-3D at
   * DPR 2 measured a 216 ms long task (loop1-r2-dpr2, gate 200). Split, each
   * is its own task and the composed frame finds the map already current.
   *
   * How: three renders shadow maps only inside `renderer.render`, from each
   * light's own shadow camera — the main camera only gates LAYERS. A camera
   * with the main camera's layers but a frustum that contains nothing culls
   * every frustum-culled object from the main pass (the clip-space backdrop
   * still draws, one quad), while the shadow pass renders every caster. It
   * draws into the composer's scene buffer, which the composed frame clears
   * and redraws, so every program key matches the RenderPass's — nothing new
   * is linked. Returns false when there is nothing to prime. */
  private primeShadowPass(): boolean {
    const sm = this.renderer.shadowMap
    if (!this.post || !sm.enabled || !(this.shadowsDirty || sm.needsUpdate)) return false
    sm.needsUpdate = true
    this.shadowsDirty = false
    const cam = (this.shadowPrimeCamera ??= new THREE.PerspectiveCamera(1, 1, 1, 2))
    cam.layers.mask = this.rig.camera.layers.mask
    // far below the floor, looking further down, a 1-unit-deep frustum
    cam.position.set(0, -1e6, 0)
    cam.lookAt(0, -2e6, 0)
    cam.updateMatrixWorld()
    if (this.postFirstRenderPending && !this.postFirstBefore) {
      this.postFirstBefore = new Set<unknown>(this.renderer.info.programs ?? [])
    }
    const prev = this.renderer.getRenderTarget()
    const t0 = performance.now()
    try {
      this.renderer.setRenderTarget(this.post.sceneTarget)
      this.renderer.render(this.scene, cam)
    } finally {
      this.renderer.setRenderTarget(prev)
    }
    if (this.postFirstRenderPending) this.buildTimings.postFirstShadowMs = performance.now() - t0
    return true
  }

  /** Auto-degrade governor, fed by FRAME PACING: the interval between two
   * consecutively rendered rAF frames. Sustained slow pacing walks the lit
   * tier down (high → medium → low), then the pixel ratio (→ 1.5 → 1), never
   * back up — a stutter on entry is fine, a permanently sluggish board is not.
   *
   * It used to time `post.render()` on the CPU. That call returns once the
   * commands are SUBMITTED; on a GPU-bound laptop it stays a few ms while
   * the frames themselves take 40+, so the governor could never fire where
   * it was needed. Pacing includes the GPU's back-pressure.
   *
   * …but NOT the wait for input. A drag renders on pointer moves, so the
   * interval between two drag frames also contains however long the next
   * pointer event took to arrive — time during which no frame was even
   * requested. That gap is subtracted (`rafRequestedAt − lastTickEnd`): what
   * remains is the previous frame's own work plus the wait from request to
   * rAF, which is exactly where GPU back-pressure shows. Measured before the
   * fix (scripts/view3d-quality + an orbit profile, 2026-10-08, RTX 4080 at
   * 3 ms/frame): a scripted mouse orbit fed input-paced 21-31 ms intervals,
   * the EMA crossed 26 ms on the city board, and the governor dropped the
   * tier MID-ORBIT — a full rebuild (city, slabs, decor placement) plus a
   * post-stack swap — which IS the 82-100 ms "orbit hitch". */
  /** Display refresh interval, measured once on empty rAF ticks (no GPU work
   * queued, so the interval is the panel's pacing, not ours). The MINIMUM
   * over the window: a busy tick can only lengthen an interval. */
  private vsyncMs = 1000 / 60

  private measureVsync(): void {
    let last = 0
    let n = 0
    let min = Infinity
    const tick = (t: number) => {
      if (this.disposed) return
      if (last) min = Math.min(min, t - last)
      last = t
      if (++n < 12) requestAnimationFrame(tick)
      else if (Number.isFinite(min) && min > 2) this.vsyncMs = min
    }
    requestAnimationFrame(tick)
  }

  private governFramePacing(now: number): void {
    const last = this.lastRenderAt
    this.lastRenderAt = now
    // last === 0: the previous tick did not render or the loop went idle, so
    // this interval is not a frame time.
    if (this.renderProfile !== 'lit' || last === 0) return
    const inputWait = Math.max(0, this.rafRequestedAt - this.lastTickEnd)
    // Ignore background throttling. Cap a long gap after sleep while still
    // counting consecutive slow frames on a struggling foreground GPU.
    if (!document.hasFocus()) {
      this.slowFrames = this.frameCostEma = 0
      return
    }
    const dt = Math.min(250, Math.max(0, now - last - inputWait))
    this.frameCostEma = this.frameCostEma === 0 ? dt : this.frameCostEma * 0.9 + dt * 0.1
    // "slow" is relative to what the DISPLAY can deliver: a 30 Hz panel or
    // Chrome's energy saver paces every frame at ~33 ms on an idle GPU, which
    // an absolute 26 ms threshold read as overload and walked the quality
    // down to nothing (review 2026-10-08)
    if (this.frameCostEma <= Math.max(GOVERNOR_SLOW_MS, this.vsyncMs * 1.6)) {
      this.slowFrames = 0
      return
    }
    if (++this.slowFrames < GOVERNOR_SLOW_FRAMES) return
    this.slowFrames = 0
    this.frameCostEma = 0
    if (this.qualityTier !== 'low') {
      this.setQualityTier(this.qualityTier === 'high' ? 'medium' : 'low')
      return
    }
    const pr = this.renderer.getPixelRatio()
    if (pr > 1) {
      this.renderer.setPixelRatio(Math.max(1, pr - 0.5))
      const size = this.renderer.getSize(new THREE.Vector2())
      this.post?.setSize(size.x, size.y)
      this.clouds?.stage.setSize(size.x, size.y)
      this.resizedSinceFrame = true
      this.requestRender()
    }
  }

  /** Flip the renderer/scene between the unlit and lit profiles from the
   * active theme's sanitized `environment.lighting` block (PBR migration).
   * Rig + IBL are created once per profile ACTIVATION — rebuilds never churn
   * them (the leak-plateau drills are the gate). */
  private applyRenderProfile(restoring: boolean): void {
    const lighting = this.lighting3d
    const sky = !!lighting && this.wearsDistrict
    this.rig.look = sky ? SKY_VIEW : null
    if (lighting) {
      // the sky stage encodes its own picture: paints stay exact
      this.renderer.toneMapping = sky ? THREE.NoToneMapping
        : lighting.toneMapping === 'neutral' ? THREE.NeutralToneMapping : THREE.ACESFilmicToneMapping
      this.renderer.toneMappingExposure = lighting.exposure ?? 1.1
      this.renderer.shadowMap.enabled = lighting.shadows?.enabled !== false
      // PCFShadowMap, NOT PCFSoftShadowMap: three r185 deprecates the soft
      // type and rewrites it to PCF inside the FIRST shadow render — after
      // every precompile, so each lit program was keyed on the wrong shadow
      // type and linked again, synchronously, on the first frame (26 programs,
      // 1.1 s, perfInfo().postFirstNewPrograms 2026-10-08). r185's PCF is the
      // soft variant the old type asked for.
      this.renderer.shadowMap.type = THREE.PCFShadowMap
      // re-rendered only when a caster may have changed (shadowsDirty)
      this.renderer.shadowMap.autoUpdate = false
      this.shadowsDirty = true
      this.litRig = mountLightRig(this.scene, this.litRig, lighting)
      if (sky) this.unmountPracticalSpot()
      else this.mountPracticalSpot()
      if (this.renderProfile !== 'lit' || (!restoring && sky !== (this.sky !== null))) {
        // entering the lit profile: pick the starting tier once — software
        // rasterizers (SwiftShader CI, VMs) never get the AO pass by default.
        // The sky and the other worlds do not cost the same: what one was
        // given says nothing about the other.
        this.qualityTier = this.detectDefaultTier()
        this.frameCostEma = 0
        this.slowFrames = 0
      }
      if (sky && this.litEnvHeld) {
        // the hour lights this world: a studio's reflections would not
        releaseRoomEnvironment(this.renderer)
        this.litEnvHeld = false
        this.envSeq++
        this.envPending = null
      }
      if (sky) this.scene.environment = null
      if (!sky && this.sky) this.disposePost()
      if (!sky && !this.litEnvHeld) {
        // Built off the critical path (acquireRoomEnvironmentAsync). The
        // environment is part of every lit program's key, so the compile gate
        // waits for it (scheduleCompile) — nothing is linked twice and no frame
        // is drawn without it.
        this.litEnvHeld = true
        const seq = ++this.envSeq
        this.envPending = acquireRoomEnvironmentAsync(this.renderer)
          .then((texture) => {
            if (seq !== this.envSeq || this.disposed) return
            this.scene.environment = texture
          })
          .catch(() => {
            /* no IBL: the rig's sun + hemisphere still light the board */
          })
          .finally(() => {
            if (seq === this.envSeq) this.envPending = null
          })
        this.scheduleCompile()
      }
      this.scene.environmentIntensity = lighting.ibl?.intensity ?? 0.35
      this.renderProfile = 'lit'
      this.ensurePost()
    } else {
      this.renderer.toneMapping = THREE.NoToneMapping
      this.renderer.toneMappingExposure = 1
      this.renderer.shadowMap.enabled = false
      this.renderer.shadowMap.autoUpdate = true
      disposeLightRig(this.scene, this.litRig)
      this.litRig = null
      this.unmountPracticalSpot()
      if (this.litEnvHeld) {
        releaseRoomEnvironment(this.renderer)
        this.litEnvHeld = false
        this.envSeq++
        this.envPending = null
      }
      this.scene.environment = null
      this.scene.environmentIntensity = 1
      this.renderProfile = 'unlit'
      this.disposePost()
      this.qualityTier = 'high'
    }
  }

  /** The lit profile's practical lamp light, mounted ONCE per activation and
   * parked at intensity 0 when the background has no lamp.
   *
   * three keys every lit program on the scene's light counts, so a SpotLight
   * that came and went with the workbench background recompiled EVERY lit
   * material on each background switch (35 programs, 983 ms of main-thread
   * link on an RTX 4080 — scripts/view3d-quality, 2026-10-08). A constant
   * light set keeps the programs; only uniforms change. */
  private practicalSpot: THREE.SpotLight | null = null
  /** The raking light on the board itself. It belongs to the theme: a desk
   * lamp of the background must not take it away. */
  private boardSpot: THREE.SpotLight | null = null

  private mountPracticalSpot(): void {
    if (this.practicalSpot) return
    const [practical, board] = ['practical-spot', 'board-spot'].map((name) => {
      const spot = new THREE.SpotLight(0xffffff, 0, 0, 0.43, 0.5, 0)
      spot.castShadow = false
      spot.name = name
      this.scene.add(spot, spot.target)
      return spot
    })
    this.practicalSpot = practical
    this.boardSpot = board
  }

  private aimBoardSpot(cx: number, cz: number, w: number, h: number): void {
    const spot = this.boardSpot, palette = this.palette!
    if (!spot || this.homeWorld !== 'city') return
    const span = Math.max(w, h)
    spot.position.set(cx - span * .5, span * .58, cz + span * .18)
    spot.target.position.set(cx - w * .26, 0, cz - h * .18)
    spot.color.set(palette.nightStone ? '#fff1dc' : '#ffcc91')
    spot.decay = 0
    spot.penumbra = 1
    spot.distance = 0
    spot.angle = .76
    spot.intensity = palette.nightStone ? .36 : palette.dark ? .58 : .98
  }

  /** Intensity of the desk lamp and of the board's light, when they are lit. */
  private spotPower: [desk: number, board: number] = [0, 0]
  private dimSpots(): void {
    const lit = !!this.decorPower.value
    if (this.practicalSpot) this.practicalSpot.intensity = lit ? this.spotPower[0] : 0
    if (this.boardSpot) this.boardSpot.intensity = lit ? this.spotPower[1] : 0
  }

  private unmountPracticalSpot(): void {
    const spot = this.practicalSpot
    if (!spot) return
    this.scene.remove(spot, spot.target)
    spot.dispose()
    this.practicalSpot = null
  }

  /** Software rasterizers start at 'medium' (no AO pass) — N8AO on a CPU
   * raster is the one genuinely unaffordable effect; real GPUs start 'high'
   * and the auto-degrade governor can still walk them down. */
  private detectDefaultTier(): QualityTier {
    const software = this.softwareGpu()
    if (software === null) return 'medium'
    // the clouds are marched per pixel: a CPU raster takes their cheapest level
    return software ? (this.wearsDistrict ? 'low' : 'medium') : 'high'
  }

  /** Null when the driver does not tell. */
  private softwareGpu(): boolean | null {
    try {
      const gl = this.renderer.getContext()
      const dbg = gl.getExtension('WEBGL_debug_renderer_info')
      return /swiftshader|software|llvmpipe/i.test(dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '')
    } catch {
      return null
    }
  }

  /** Load the post chunk + build the composer for the current tier. Nested
   * lazy: unlit users never download `postprocessing`/`n8ao`; until the chunk
   * resolves the lit scene renders composer-less (lights/shadows already
   * correct — no black frame, no blocking). */
  private ensurePost(): void {
    if (this.contextLost) return
    if (!this.disposed && this.wearsDistrict) return this.ensureSky()
    if (this.disposed || this.qualityTier === 'low') return
    const lighting = this.lighting3d
    if (!lighting || this.postLoading) return
    if (this.post) {
      this.post.setLighting(lighting)
      return
    }
    this.postLoading = true
    void import('./lit/post')
      .then((m) => {
        this.postLoading = false
        if (this.disposed || this.contextLost || this.post || this.renderProfile !== 'lit' || this.qualityTier === 'low') return
        const lit = this.lighting3d
        if (!lit) return
        // What this stack is FOR: a tier change, a lighting swap or a context
        // restore while it warms (seconds on a cold GPU) makes it the wrong
        // stack, and it must not be installed (review 2026-10-08)
        const gen = this.postGen
        const tier = this.qualityTier
        const size = this.renderer.getSize(new THREE.Vector2())
        const stack = m.createPostStack(this.renderer, this.scene, this.rig.camera, lit, tier as Exclude<QualityTier, 'low'>)
        stack.setSize(size.x, size.y)
        // Keep rendering composer-less until every program the composed frame
        // needs is linked — swapping the stack in cold froze the main thread
        // for ~1 s on the first composed frame (see compileSceneFor).
        this.postLoading = true
        const ceiling = new Promise<void>((r) => setTimeout(r, COMPILE_GATE_MAX_MS))
        this.warmingPost = stack
        const warmed = (this.envPending ?? Promise.resolve()).then(() =>
          this.warmingPost === stack ? this.compileSceneFor(stack, true) : undefined,
        )
        return Promise.race([warmed, ceiling]).then(() => {
          if (this.warmingPost !== stack) return
          this.warmingPost = null
          this.postLoading = false
          const stale = gen !== this.postGen || tier !== this.qualityTier || this.lighting3d !== lit
          if (this.disposed || this.renderProfile !== 'lit' || this.qualityTier === 'low' || this.post || stale) {
            stack.dispose()
            // superseded, not cancelled: build the stack the scene wants NOW
            if (stale && !this.disposed && !this.post) this.ensurePost()
            return
          }
          this.post = stack
          // the passes' programs are linked: introspect them between frames
          this.settlePrograms()
          this.armFirstFrameProbe()
          this.composerPassCount = stack.passCount
          // the scene may have changed key-relevant state while the stack
          // warmed (the enter morph turns the floor transparent) — gate the
          // first composed frame on THAT state's programs, not the warm-time one
          this.scheduleCompile()
          this.requestRender()
        })
      })
      .catch(() => {
        // chunk load failure (offline dev, CSP): stay composer-less — the lit
        // scene is still fully usable, AO/bloom are enhancement layers
        this.postLoading = false
      })
  }

  /** The world of maplespire.ca around the board (sky/world.ts). Its stage
   * takes the place of the lit post stack, on every tier. */
  private sky: SkyWorld | null = null
  /** The assembly plays when the 3D view opens, not when a tier changes. */
  private skyOpened = false
  private skyTick = 0
  private cableSignals: CableSignals | null = null
  private skyTag: SkyTag | null = null
  private skyPage = new THREE.Color()
  /** The pointer over the canvas, CSS px; null once it left. */
  private skyPointer: { x: number; y: number } | null = null

  private ensureSky(): void {
    if (this.sky?.tier === this.qualityTier) return
    this.disposePost()
    const intro = !this.skyOpened && !this.rig.prefersReducedMotion() && this.sceneMotion
    this.skyOpened = true
    const sky = new SkyWorld(this.renderer, this.scene, this.rig.camera, this.qualityTier, skyThemeKey(this.style.scenery), this.resolvedTheme === 'dark', intro)
    const size = this.renderer.getSize(new THREE.Vector2())
    sky.stage.setSize(size.x, size.y)
    this.scene.add(sky.group, sky.fill, sky.fill.target)
    this.sky = sky
    this.rig.clearance = CARD_HEIGHT + 0.6 * SKY_UNIT
    this.post = sky.stage
    this.skyTag = this.canvas.parentElement && new SkyTag(this.canvas.parentElement)
    this.composerPassCount = sky.stage.passCount
    this.skyTick = 0
    const pending = this.compileSceneFor(sky.stage, true)
    this.envPending = pending.then(() => undefined, () => undefined)
    this.buildSignature = ''
  }

  /** The theme's light, or the plain rig every skin wears under the sky. */
  private get lighting3d(): Lighting3D | null {
    return this.theme3d?.environment?.lighting ?? (this.wearsDistrict ? SKY_LIGHTING : null)
  }

  /** Middle, half sides and scale of the pavement under the shapes. */
  private get skyBoard(): SkyBoard {
    return boardFor(this.contentBounds())
  }

  private skyHub: string | null = null
  private readonly horizon = createHorizon()

  private skyNode(o: C4Object, baseY: number): SkyNode {
    const r = this.objectRect(o)
    const kind = o.type === 'store' ? 'drum' : this.isPersonActor(o) ? 'person' : 'block'
    return {
      id: o.id, kind, rect: r, baseY,
      height: kind === 'drum' ? DRUM_H : this.cardDepth(o),
      floors: kind === 'block' ? CARD_FLOORS : 1,
      radius: drumRadius(o.size),
      outline: kind === 'person' ? personShape(r.w, r.h).getPoints(10).map((p) => ({ x: p.x, z: -p.y })) : undefined,
      external: o.scope === 'external',
      hub: o.id === this.skyHub,
      strength: this.objectTagPerspective(o).alpha,
    }
  }

  /** Areas that lawns must leave clear, shared by full builds and drops. */
  private skyObstacles() {
    const taken: Rect[] = []
    const grow = ({ x, y, w, h }: Rect, by: number): Rect => ({ x: x - by, y: y - by, w: w + 2 * by, h: h + 2 * by })
    for (const o of this.data.objects) {
      taken.push(grow(this.objectRect(o), SKY_SHAPE_MARGIN))
    }
    // a group keeps its border and its name clear; parks may grow inside
    for (const g of this.data.groups) {
      const { x, y, w, h } = this.groupRect(g), k = 0.16 * SKY_UNIT
      taken.push(
        { x: x - k, y: y - 24, w: w + 2 * k, h: 24 + k }, { x: x - k, y: y + h - k, w: w + 2 * k, h: 2 * k },
        { x: x - k, y, w: 2 * k, h }, { x: x + w - k, y, w: 2 * k, h },
      )
    }
    return { taken, lines: [...this.connLines.values()] }
  }

  /** Build the district once the connections are routed. */
  private composeSky(): void {
    const sky = this.sky
    if (!sky) return
    const nodes: SkyNode[] = []
    for (const o of this.data.objects) {
      const unit = this.nodeGroups.get(o.id)
      if (unit) nodes.push(this.skyNode(o, unit.userData.baseY ?? 0))
    }
    const tray = this.trayStyle()
    const paints = tray === 'wood' ? { ground: '#b98a5c', rim: '#8a5a36', base: '#684028', grid: '#8a6238' }
      : tray === 'museum' ? { ground: '#e9e5dc', rim: '#d4cec2', base: '#a49d91', grid: '#beb7aa' }
        : tray === 'clay' ? { ground: '#c9774f', rim: '#b2623c', base: '#8f4f31', grid: '#a45f3d' }
          : tray === 'paper-grid' ? { ground: '#f3ede0', rim: '#e2d9c6', base: '#b3a88f', grid: '#8f9da3' } : undefined
    sky.compose({
      theme: skyThemeKey(this.style.scenery), board: this.skyBoard, nodes, names: this.skyNames(),
      ...this.skyObstacles(), ...this.skyPlanting(), paints,
    })
    this.applySkyGrid()
  }

  /** Where the names of the connections show, with a little room around. Their
   * full size in a small window would leave the board without a tree. */
  private skyNames(): Rect[] {
    return this.connLabelScalers.map(({ plate, w, h, k }) => {
      const room = Math.min(k, 1.5) * 1.1
      const x = plate.position.x + (w * k) / 2, z = plate.position.z + (h * k) / 2
      return { x: Math.round(x - (w * room) / 2), y: Math.round(z - (h * room) / 2), w: Math.round(w * room), h: Math.round(h * room) }
    })
  }

  /** The names move along their cable once the view is framed: the trees keep
   * off their final place, seen from the default view only. */
  private skyReplant = false
  private replantSky(): void {
    // A pending drop will plant around both the new routes and the final labels.
    if (!this.sky || this.skyLayoutDirty || !this.skyReplant || this.labelHold || this.rig.dirty || this.rig.isAnimating() || this.pointer.mode !== 'idle') return
    this.skyReplant = false
    if (this.sky.replant(this.skyNames(), this.skyPlanting())) this.requestRender()
  }

  private applySkyGrid(): void {
    this.sky?.setGrid(this.showGrid ? 1 : 0, this.showGrid && this.gridDragging ? 0.7 : 0)
  }

  /** One step of the sky world, before the frame is drawn. */
  private stepSky(now: number, play: boolean): boolean {
    const sky = this.sky
    if (!sky) return false
    const dt = this.skyTick ? Math.min(0.1, Math.max(0, (now - this.skyTick) / 1000)) : 0
    this.skyTick = now
    const idle = this.pointer.mode === 'idle'
    const pointer = play && this.floorAlpha > 0.95 ? this.skyPointer : null
    let ground: { x: number; z: number } | null = null
    if (pointer && idle) {
      const rect = this.canvas.getBoundingClientRect()
      const at = this.presencePointAt(rect.left + pointer.x, rect.top + pointer.y)
      if (at) ground = { x: at.x, z: at.y }
    }
    if (!idle) {
      sky.hover(null)
      this.showSkyTag(null)
    }
    this.skyPage.set(this.scene.userData.page as string)
    // the camera leans towards the pointer, unless the hand is on the board
    let leaning = false
    if (idle && !this.rig.isAnimating()) {
      const view = this.rig.getViewport()
      const editing = this.selectedIds.size > 0 && !this.readonly_
      const at = pointer && !editing ? { x: (2 * pointer.x) / view.width - 1, y: (2 * pointer.y) / view.height - 1 } : { x: 0, y: 0 }
      leaning = this.rig.lean(at.x, at.y, sky.boardScale, dt, !play)
    }
    const { moving, casting } = sky.advance({
      insets: this.landscapeInsets,
      time: this.sceneTime.value, dt, dark: this.resolvedTheme === 'dark',
      still: !play, hurry: !idle || this.selectedIds.size > 0, open: this.floorAlpha, page: this.skyPage, landscape: this.bgWorldBuilt === 'sky', pointer, ground,
    })
    if (this.litRig) sky.light(this.litRig)
    sky.horizon(this.horizon.color.value)
    // names travel with their roof; they are painted once it has landed
    const written = sky.written
    for (const [id, unit] of this.nodeGroups) {
      unit.visible = written > 0.05
      const lift = sky.lift(id)
      unit.position.y = lift + (1 - written) * 0.5 * SKY_UNIT
      const body = unit.userData.skyBox as { box: THREE.Mesh; baseY: number; height: number } | undefined
      if (body) {
        body.box.position.y = body.baseY - unit.position.y
        body.box.scale.y = (body.height + lift) / body.height
      }
    }
    for (const plate of this.groupPlates.values()) plate.visible = written > 0.05
    this.connLayer.visible = sky.signal.join.value > 0
    this.skyWire?.uKey.value.copy(this.litRig?.sunDir ?? THREE.Object3D.DEFAULT_UP)
    if (this.skyWire && this.litRig) {
      const { sun, hemi } = this.litRig
      this.skyWire.uKeyColor.value.copy(sun.color).multiplyScalar(sun.intensity)
      this.skyWire.uSkyColor.value.copy(hemi.color).multiplyScalar(hemi.intensity)
      this.skyWire.uGroundColor.value.copy(hemi.groundColor).multiplyScalar(hemi.intensity)
    }
    if (casting) this.shadowsDirty = true
    this.skyTag?.follow(this.rig.camera, this.rig.getViewport())
    return moving || leaning
  }

  /** The sea of clouds behind a theme that brings its own board. */
  private clouds: SkyBackdrop | null = null
  private cloudTick = 0

  private mountClouds(): void {
    const tier = this.wearsDistrict || this.backgroundWorld() !== 'sky' ? undefined : this.softwareGpu() ? 'low' : this.qualityTier
    if (this.clouds?.tier === tier) return
    this.clouds?.dispose()
    this.clouds = null
    if (!tier || this.disposed) return
    const clouds = new SkyBackdrop(this.renderer, this.rig.camera, tier, this.resolvedTheme === 'dark')
    const size = this.renderer.getSize(new THREE.Vector2())
    clouds.stage.setSize(size.x, size.y)
    this.scene.add(clouds.mesh)
    this.clouds = clouds
    this.cloudTick = 0
    const ready = Promise.all([this.envPending, this.compileSceneFor(clouds.stage, true)]).then(() => undefined, () => undefined)
    this.envPending = ready
    void ready.then(() => {
      if (this.envPending === ready) this.envPending = null
    })
    this.scheduleCompile()
  }

  private stepClouds(now: number, play: boolean): boolean {
    if (!this.clouds) return false
    const dt = this.cloudTick ? Math.min(0.1, Math.max(0, (now - this.cloudTick) / 1000)) : 0
    this.cloudTick = now
    return this.clouds.advance({
      time: this.sceneTime.value, dt, dark: this.resolvedTheme === 'dark', still: !play, open: this.floorAlpha,
      page: this.skyPage.set(this.scene.userData.page as string), board: this.skyBoard,
      pointer: play && this.pointer.mode === 'idle' && this.floorAlpha > 0.95 ? this.skyPointer : null,
    })
  }

  private readonly signalPower = { value: 1.5 }
  private get activeCableSignals(): CableSignals | null {
    return this.cableSignals?.mesh.parent === this.connLayer ? this.cableSignals : null
  }

  /** The signals outlive a rebuild of the cables they travel on. */
  private followSignals(routes: SignalRoute[]): void {
    const style = this.highlightStyle
    const district = this.sky ? skyPalette(this.style.scenery) : null
    const { sky } = this
    // the sky world sets their light, and maps their tones
    if (this.cableSignals && (this.cableSignals.capacity < CableSignals.room(routes.length / 1.5) || this.cableSignals.power !== (sky?.signal.power ?? this.signalPower))) {
      this.cableSignals.dispose()
      this.cableSignals = null
    }
    if (!routes.length || style === 'none') {
      this.cableSignals?.mesh.removeFromParent()
      this.sparkTime.value = -1
      return
    }
    this.cableSignals ??= new CableSignals(sky?.signal.power ?? this.signalPower, CableSignals.room(routes.length), !!sky)
    this.cableSignals.follow(routes, district?.wires.energy ?? (this.resolvedTheme === 'light' ? '#ff7a1a' : '#fff3df'), style, this.theme3d?.connectionMotion)
    this.connLayer.add(this.cableSignals.mesh)
    this.stepSignals()
  }

  private stepSignals(): void {
    const signals = this.activeCableSignals
    if (!signals) return
    signals.mesh.visible = !this.preview
    if (this.preview) return
    const time = this.signalTime.value
    const spark = !this.sky && !this.theme3d?.connectionMotion && this.highlightStyle === 'traveling-dot'
    this.sparkTime.value = spark ? time : -1
    signals.update(spark ? -1 : time, this.sky?.signal.join.value ?? 1)
  }

  /** The floors part under the pointer, unless the shape is being edited. */
  private hoverSky(e: PointerEvent | null, id: string | null): void {
    if (e) {
      const rect = this.canvas.getBoundingClientRect()
      this.skyPointer = { x: e.clientX - rect.left, y: e.clientY - rect.top }
    } else this.skyPointer = null
    if (!this.sky) return
    const target = id !== null && !this.selectedIds.has(id) ? id : null
    this.sky.hover(target)
    this.showSkyTag(this.data.detailsOnHover ? null : target)
    this.requestCameraRender()
  }

  private skyTagged: string | null = null
  private showSkyTag(id: string | null): void {
    if (this.skyTagged === id) return
    this.skyTagged = id
    const object = id !== null ? this.data.objects.find((o) => o.id === id) : undefined
    if (!object || !this.skyTag) {
      this.skyTag?.hide()
      return
    }
    const name = new Map(this.data.objects.map((o) => [o.id, o.name]))
    const links = this.data.connections.flatMap(({ fromId, toId }) => {
      const other = toId === id ? fromId : fromId === id ? toId : null
      return other !== null && name.has(other) ? [`${toId === id ? '←' : '→'} ${name.get(other)}`] : []
    })
    const kind = i18n.t(`canvasEngine.shapeTypeBadge.${object.type}`)
    const tech = orderedTechnologyUsages(object.technologyUsages, object.technologyUsageOrder)[0]?.snapshot.name
    this.skyTag.show({ theme: skyThemeKey(this.style.scenery), name: object.name, type: `[${tech ? `${kind}: ${tech}` : kind}]`, links: [...new Set(links)] }, () => {
      const unit = this.nodeGroups.get(object.id)
      if (!unit) return null
      const r = this.objectRect(object)
      const height = object.type === 'store' ? DRUM_H : this.cardDepth(object)
      return { x: unit.position.x + r.w / 2, y: (unit.userData.baseY ?? 0) + height + unit.position.y, z: unit.position.z + r.h / 2 }
    })
  }

  /** Uniforms shared by the cables of the current sky world. */
  private skyWire: SkyWire | null = null
  private wireFor(sky: SkyWorld): SkyWire {
    if (this.skyWire?.uPower !== sky.signal.power) {
      this.skyWire = {
        uKey: { value: new THREE.Vector3(0, 1, 0) }, uKeyColor: { value: new THREE.Color() },
        uSkyColor: { value: new THREE.Color() }, uGroundColor: { value: new THREE.Color() },
        uFitting: { value: new THREE.Color() }, uPower: sky.signal.power, uJoin: sky.signal.join,
      }
    }
    this.skyWire!.uFitting.value.set(skyPalette(this.style.scenery).wires.metal)
    return this.skyWire!
  }

  /** Bumped whenever the current stack is torn down — a stack still warming
   * from before that point is stale (ensurePost). */
  private postGen = 0

  private disposePost(): void {
    this.postGen++
    if (this.sky) {
      this.scene.remove(this.sky.fill, this.sky.fill.target)
      this.sky.dispose()
      this.sky = null
      this.rig.clearance = 0
      this.skyWire = null
      this.skyTag?.dispose()
      this.skyTag = null
      this.buildSignature = ''
    } else this.post?.dispose()
    this.post = null
    this.composerPassCount = 0
  }

  /** Host/probe: force a post quality tier (never auto-upgraded back). */
  setQualityTier(tier: QualityTier): void {
    if (tier === this.qualityTier) return
    const wasHigh = this.qualityTier === 'high'
    this.qualityTier = tier
    this.frameCostEma = 0
    this.slowFrames = 0
    this.disposePost()
    const sky = this.wearsDistrict
    this.mountClouds()
    if (this.renderProfile === 'lit' && (tier !== 'low' || sky)) this.ensurePost()
    // frosted card walls are REAL transmission only on 'high' — crossing the
    // boundary swaps wall materials via a one-time full rebuild (the
    // governor only ever descends, so this fires at most once per session)
    if (this.renderProfile === 'lit' && (sky || wasHigh !== (tier === 'high'))) {
      this.buildSignature = ''
      this.rebuild()
    }
    this.requestRender()
  }

  /** Scene background + fog from the environment block (skin bg when absent). */
  private applyEnvironment(restoring = false): void {
    if (!this.skin || this.contextLost) return
    const env = this.theme3d?.environment ?? null
    this.env3d = env
    this.applyRenderProfile(restoring)
    const baseBg = colorAlpha(this.skin.canvas.bg).color
    // the gradient branch re-shows it; every other background hides it
    if (this.backdrop) setBackdropTexture(this.backdrop, null)
    this.scene.userData.page = baseBg
    this.mountClouds()
    if (this.wearsDistrict) {
      // the stage composes the board over its own sky, or over the page
      this.scene.background = null
      this.scene.fog = null
      this.requestRender()
      return
    }
    if (this.clouds) this.scene.background = new THREE.Color(baseBg)
    else if (env?.background && typeof env.background === 'object') {
      if ('asset' in env.background) {
        // equirect sky from meta.assets: base color first, texture when decoded
        this.scene.background = new THREE.Color(baseBg)
        this.withAssetTexture(env.background.asset, (tex) => {
          if (this.env3d !== env || this.clouds) return // theme moved on while decoding
          tex.mapping = THREE.EquirectangularReflectionMapping
          if (this.theme3d?.pixelSnap != null) {
            // low-res pixel-art sky: crisp texels, no linear smear
            tex.magFilter = THREE.NearestFilter
            tex.needsUpdate = true
          }
          this.scene.background = tex
          this.requestRender()
        })
      } else {
        // A scene-owned mesh, not `scene.background`: three's background
        // quad is in no scene, so the async compile gate never linked its
        // program and the first frame did, synchronously (backdrop.ts).
        // The clear color under it is the base color, as before the texture
        // was decoded.
        this.scene.background = new THREE.Color(baseBg)
        if (!this.backdrop) {
          this.backdrop = createGradientBackdrop()
          this.scene.add(this.backdrop)
        }
        setBackdropTexture(this.backdrop, gradientTexture(env.background.top, env.background.bottom), this.scene.backgroundIntensity)
      }
    } else {
      const css = typeof env?.background === 'string' ? colorAlpha(env.background).color : baseBg
      this.scene.background = new THREE.Color(css)
    }
    if (env?.fog) {
      const fog = new THREE.FogExp2(0xffffff, env.fog.density)
      // Raw-sRGB trick (see srgbUniform): our custom shaders output raw sRGB,
      // so the fog color must bypass the working-space conversion too.
      fog.color.setStyle(colorAlpha(env.fog.color ?? baseBg).color, THREE.LinearSRGBColorSpace)
      this.scene.fog = fog
    } else {
      this.scene.fog = null
    }
    this.requestRender()
  }

  setReadonly(v: boolean): void {
    if (v) this.cancelPlacementDrag()
    this.readonly_ = v
  }

  private rawFloorMap(src: THREE.Texture): THREE.Texture {
    if (this.floorMapClone?.src === src) return this.floorMapClone.clone
    this.floorMapClone?.clone.dispose()
    const t = src.clone()
    t.colorSpace = THREE.LinearSRGBColorSpace // raw passthrough (see srgbUniform)
    t.wrapS = THREE.RepeatWrapping
    t.wrapT = THREE.RepeatWrapping
    // pixel-snap themes author chunky low-res tiles — sample them as crisp
    // texels, not a linear blur (part of the pixelSnap free-inheritance layer)
    if (this.theme3d?.pixelSnap != null) t.magFilter = THREE.NearestFilter
    t.needsUpdate = true
    this.floorMapClone = { src, clone: t }
    return t
  }

  /** Resolve a `meta.assets` TEXTURE by id: apply immediately when decoded,
   * else kick the (cached) decode and apply when it lands. Returns whether the
   * id names a declared texture asset at all. */
  private withAssetTexture(assetId: string, apply: (tex: THREE.Texture) => void): boolean {
    const theme = this.theme3d
    const decl = theme?.assets?.[assetId]
    if (!theme || !decl || decl.kind !== 'texture') return false
    const entry = getLoadedAsset(theme.themeId, assetId)
    if (entry?.texture) {
      apply(entry.texture)
      return true
    }
    if (entry === null) return false // decode failed earlier — derived look
    void loadThemeAsset(theme.themeId, assetId, decl).then((e) => {
      if (!this.disposed && this.theme3d === theme && e?.texture) apply(e.texture)
    })
    return true
  }

  /**
   * Mount a spec's custom BODY: a camera-facing billboard plane or
   * a sanitized GLTF model, fitted to the node's footprint and grounded at
   * `baseY`. Returns the lifted top height, or null to keep the default body
   * (asset missing / still decoding — the decode triggers a rebuild — or
   * rejected by the caps). Cloned asset meshes share the cached template's
   * geometry/materials, so they carry `sharedAsset` and the teardown paths
   * must NOT dispose them.
   */
  private tryAssetBody(unit: THREE.Group, o: C4Object, spec: NodeSpec3D, baseY: number): number | null {
    const theme = this.theme3d
    if (!spec.geometry || !spec.asset || !theme?.assets) return null
    const decl = theme.assets[spec.asset]
    if (!decl) return null
    const entry = getLoadedAsset(theme.themeId, spec.asset)
    if (entry === undefined) {
      void loadThemeAsset(theme.themeId, spec.asset, decl).then((e) => {
        if (e && !this.disposed) {
          this.buildSignature = ''
          this.rebuild()
        }
      })
      return null // real default body until the decode lands — never a stub
    }
    if (entry === null) return null
    const w = o.size.width
    const h = o.size.height
    const s = spec.scale ?? 1

    if (spec.geometry === 'billboard' && entry.kind === 'texture' && entry.texture) {
      const img = entry.texture.image as { width: number; height: number }
      const bw = w * s
      const bh = bw * (img.height / Math.max(1, img.width))
      const plane = new THREE.Mesh(
        new THREE.PlaneGeometry(bw, bh),
        new THREE.MeshBasicMaterial({ map: entry.texture, transparent: true, side: THREE.DoubleSide, toneMapped: false }),
      )
      plane.position.set(w / 2, baseY + bh / 2, h / 2)
      plane.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
      plane.userData.assetBody = spec.asset // dev-probe marker
      this.pickables.push(plane)
      this.billboards.push(plane)
      unit.add(plane)
      return baseY + bh
    }

    if (spec.geometry === 'gltf' && entry.kind === 'gltf' && entry.object) {
      const clone = entry.object.clone(true)
      const bb = new THREE.Box3().setFromObject(clone)
      const size = new THREE.Vector3()
      bb.getSize(size)
      const fit = Math.min(w / Math.max(1e-6, size.x), h / Math.max(1e-6, size.z)) * s
      clone.scale.setScalar(fit)
      const center = new THREE.Vector3()
      bb.getCenter(center)
      clone.position.set(w / 2 - center.x * fit, baseY - bb.min.y * fit, h / 2 - center.z * fit)
      clone.userData.assetBody = spec.asset // dev-probe marker
      clone.traverse((m) => {
        if ((m as THREE.Mesh).isMesh) {
          m.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
          m.userData.sharedAsset = true // geometry/material owned by the cache
          this.pickables.push(m)
        }
      })
      unit.add(clone)
      return baseY + (bb.max.y - bb.min.y) * fit
    }

    return null
  }

  private connectionCaption(connection: Connection) {
    return this.data.detailsOnHover ? connectionProtocol(connection) : connection.label
  }

  private publishDetail(hit?: PickTarget): void {
    if (!this.callbacks.onDetail || !this.data.detailsOnHover) return
    const object = hit?.kind === 'object'
    const line = hit?.kind === 'connection' || hit?.kind === 'connLabel'
    const key = object ? 'node:' + hit.id : line ? 'edge:' + hit.id : null
    if (key === this.detailKey) return
    this.detailKey = key
    const { objects, groups, connections } = this.data
    const node = object && objects.find(o => o.id === hit.id)
    const edge = line && connections.find(c => c.id === hit.id)
    const name = (id: string) => objects.find(o => o.id === id)?.name ?? groups.find(g => g.id === id)?.name ?? ''
    this.callbacks.onDetail(node ? objectDetail(node) : edge ? lineDetail(edge, name(edge.fromId), name(edge.toId)) : null)
  }

  setData(
    objects: C4Object[],
    connections: Connection[],
    groups: Group[],
    tags: Tag[] = [],
    extras?: { expandableIds?: string[]; detailsOnHover?: boolean },
  ): void {
    const next = { objects, connections, groups, tags, detailsOnHover: extras?.detailsOnHover === true }
    const expandableIds = new Set(extras?.expandableIds ?? [])
    // A decoration write can be echoed with fresh copies of the same data.
    // Don't turn it into a move (rebuild cables now, rebuild the floor later).
    if (this.buildSignature && this.pointer.mode !== 'connEdit' && !this.batchDepth &&
        this.expandableIds.size === expandableIds.size &&
        [...expandableIds].every(id => this.expandableIds.has(id)) && deepEqual(this.data, next)) return
    const { mode, id } = this.pointer
    if ((mode === 'dragNode' && !objects.some(o => o.id === id)) ||
        (mode === 'dragGroup' && !groups.some(g => g.id === id))) this.cancelPlacementDrag()
    this.expandableIds = expandableIds
    this.boardTooltip.hide()
    this.showSkyTag(null)
    this.publishDetail()
    this.data = next
    this.refreshTagFocusMembership()
    this.rebuild()
  }

  /** Lower the projected-size LOD cut-offs (Model Viewer: names are the point
   * of the page, keep them further out than the editor's defaults). */
  setLodThresholds(primaryPx: number, secondaryPx: number): void {
    this.lodPrimaryPx = primaryPx
    this.lodSecondaryPx = secondaryPx
    this.updateNodeLod()
  }

  setBottomTab(tab: BottomBarTab): void {
    if (tab === this.bottomTab) return
    this.bottomTab = tab
    this.buildSignature = ''
    this.rebuild()
  }

  setActiveTagGroup(groupId: string | null): void {
    if (groupId === this.activeTagGroupId) return
    this.activeTagGroupId = groupId
    this.buildSignature = ''
    this.rebuild()
  }

  setTagInteractions(
    hoveredTagId: string | null,
    pinnedTagIds: string[],
    focusedTagId: string | null,
    hiddenTagIds: string[],
  ): void {
    const samePins = pinnedTagIds.length === this.pinnedTagIds.length
      && pinnedTagIds.every((tagId, index) => tagId === this.pinnedTagIds[index])
    const sameHidden = hiddenTagIds.length === this.hiddenTagIds.size
      && hiddenTagIds.every((tagId) => this.hiddenTagIds.has(tagId))
    if (
      hoveredTagId === this.hoveredTagId
      && focusedTagId === this.focusedTagId
      && samePins
      && sameHidden
    ) return
    this.hoveredTagId = hoveredTagId
    this.pinnedTagIds = [...pinnedTagIds]
    this.focusedTagId = focusedTagId
    this.hiddenTagIds = new Set(hiddenTagIds)
    this.buildSignature = ''
    this.rebuild()
  }

  setManagedPerspectiveInteractions(
    kind: ManagedPerspective,
    hoveredId: string | null,
    pinnedIds: string[],
    focusedId: string | null,
    hiddenIds: string[],
  ): void {
    const current = this.managedPerspectiveInteractions[kind]
    const samePins = pinnedIds.length === current.pinnedIds.length
      && pinnedIds.every((id, index) => id === current.pinnedIds[index])
    const sameHidden = hiddenIds.length === current.hiddenIds.size
      && hiddenIds.every((id) => current.hiddenIds.has(id))
    if (hoveredId === current.hoveredId && focusedId === current.focusedId && samePins && sameHidden) return
    this.managedPerspectiveInteractions[kind] = {
      hoveredId,
      pinnedIds: [...pinnedIds],
      focusedId,
      hiddenIds: new Set(hiddenIds),
    }
    if (this.bottomTab === kind) {
      this.buildSignature = ''
      this.rebuild()
    }
  }

  /** Install the diagram's scene decoration (sanitized upstream — decor is a
   * per-diagram SHARED setting riding the Automerge doc like skinId). */
  setSceneDecor(decor: SceneDecor3D | null): void {
    if (deepEqual(this.sceneDecor, decor)) return
    if (this.deckDrag) this.releaseDeck(true)
    this.tabletop.forget()
    const world = this.backgroundWorld()
    const tray = this.trayStyle()
    const bare = this.bareBoard
    const citySeed = this.sceneDecor?.seed
    const deskGap = this.deskHardwareGap()
    const slab = this.wearsDistrict ? null : this.contentBounds()
    const shelf = this.decorShelf(slab)
    this.sceneDecor = decor
    // A pack normally changes only the props and parks. Rebuilding the board
    // here also suspended the running signals until all models had loaded.
    const cityChanged = world === 'city' && citySeed !== decor?.seed
    const deskChanged = world === 'workbench' && deskGap !== this.deskHardwareGap()
    if (world !== this.backgroundWorld() || tray !== this.trayStyle() || cityChanged || deskChanged ||
        shelf !== this.decorShelf(slab) || (!this.sky && bare !== this.bareBoard)) this.buildSignature = ''
    if (!this.wearsDistrict && (world === 'sky') !== (this.backgroundWorld() === 'sky')) this.applyEnvironment()
    // The rebuild runs on the next frame, not inside the store change: a
    // decor pick arrives inside the menu's click, and the click's React
    // commit + this rebuild made ONE long task (137-142 ms against the 150
    // budget, loop4-r5 / me-prof2: dispatchDiscreteEvent 135 ms). Split,
    // each half is its own task. Coalesced: several changes in one frame
    // rebuild once. The readiness probe stays honest via decorRebuildRaf.
    if (this.decorRebuildRaf !== null) return
    this.decorRebuildRaf = requestAnimationFrame(() => {
      this.decorRebuildRaf = null
      if (this.disposed) return
      if (!this.buildSignature) {
        this.rebuild()
        return
      }
      this.sky?.replant(this.skyNames(), this.skyPlanting())
      this.refreshDecor()
    })
  }
  /** Pending deferred decor rebuild (setSceneDecor). */
  private decorRebuildRaf: number | null = null

  setShowGrid(show: boolean): void {
    if (show === this.showGrid) return
    this.showGrid = show
    const t = this.floorGridToggle
    if (t) t.uniform.value = show ? t.on : t.off
    this.applyLitGridMap()
    this.requestRender()
  }

  /** The lit cap's map for the grid toggle and the drag state — a texture
   * ref swap on the same program (every map is the same size and format). */
  private applyLitGridMap(): void {
    this.applySkyGrid()
    const lg = this.litFloorGrid
    if (!lg) return
    const want = !this.showGrid ? lg.off : this.gridDragging ? lg.drag : lg.on
    if (lg.mat.map === want) return
    lg.printedGrid.value = want === lg.off ? 0 : 1
    lg.mat.map = want
    lg.mat.needsUpdate = false
    // the map is not a shadow input
    this.requestCameraRender()
  }

  /** Drag start/end (pointer handlers): the board shows its full pitch —
   * the 20-unit minors a card snaps to — only while something moves. */
  private setGridDragging(on: boolean): void {
    if (this.gridDragging === on) return
    this.gridDragging = on
    this.applyLitGridMap()
  }

  setSelection(ids: string[]): void {
    const next = new Set(ids)
    if (next.size === this.selectedIds.size && [...next].every((id) => this.selectedIds.has(id))) return
    this.selectedIds = next
    // Every card, drum and platform carries its own selected flag in
    // dataSignature, so a change that leaves the signature alone touched
    // only connections (their highlight and focus dim): rebuild those. The
    // full rebuild here re-made every card, the floor and the decor and
    // re-compiled the scene for a click on a cable — 611-690 ms per
    // selection click on 0ob3fum (profiled: buildCard 112, warmDraw /
    // compileSceneFor 165-180, connect-freeze 2026-10-11).
    if (this.skin && this.palette && this.batchDepth === 0 && this.buildSignature !== '' && this.dataSignature() === this.buildSignature) {
      this.buildConnections()
      return
    }
    this.buildSignature = ''
    this.rebuild()
  }

  setConnectionHighlightStyle(style: ConnectionHighlightStyle): void {
    if (style === this.highlightStyle) return
    this.highlightStyle = style
    if (this.skin) this.buildConnections()
  }

  // In flat mode a group is a printed region too. Keep its border and
  // members below the ink plane, independent of the tallest connected node.
  private get platformLift(): number {
    // under the sky a group is an area of the pavement: lawns grow on it
    return this.cableMode && !this.sky ? CAMERA_PRESETS[this.preset].plat : .25
  }

  setCableMode(enabled: boolean): void {
    if (this.cableMode === enabled) return
    this.cableMode = enabled
    if (!this.skin) return
    if (this.data.groups.length) {
      this.buildSignature = ''
      this.rebuild()
    } else {
      this.buildConnections()
      this.scheduleDecorRefresh(true)
    }
  }

  setDecorLights(enabled: boolean): void {
    if (!!this.decorPower.value === enabled) return
    this.decorPower.value = Number(enabled)
    this.dimSpots()
    for (const mat of this.backgroundMaterials.keys()) this.applyDecorLights(mat)
    this.requestRender()
  }

  private applyDecorLights(mat: THREE.MeshStandardMaterial) {
    const base = this.backgroundMaterials.get(mat)!
    mat.color.copy(base.color).multiplyScalar(this.decorPower.value ? 1 : .24)
    mat.emissiveIntensity = base.intensity * this.decorPower.value
  }

  setSceneMotion(enabled: boolean): void {
    if (this.sceneMotion === enabled) return
    this.sceneMotion = enabled
    this.lastMotionTick = 0
    if (this.skin && this.selectedIds.size > 0) this.buildConnections()
    this.requestCameraRender()
  }

  setConnectionAnimationsEnabled(enabled: boolean): void {
    if (enabled === this.connAnimationsEnabled) return
    this.connAnimationsEnabled = enabled
    this.signalTime.value = enabled ? 0 : -1
    if (this.skin) this.buildConnections()
  }

  setCameraPreset(preset: CameraPresetId): void {
    this.preset = preset
    this.buildSignature = ''
    this.rebuild()
    this.resetCamera()
  }

  getPreset(): CameraPresetId {
    return this.preset
  }

  /** Frame the content at the active preset. `intro` runs the enter morph from
   * a top-down pose over the preset's own framing (the no-2D-viewport case). */
  frame(intro = false, insets?: CameraViewportInsets): void {
    if (intro) this.enterMorph(null)
    else if (insets || this.safeAreaProvider) {
      // fit-to-screen: every node's projected 3D box inside the canvas minus
      // the floating chrome. The host's measured insets win where they are
      // larger than the caller's nominal panel widths (CanvasView passes a
      // fixed 340 per open side panel and nothing for the toolbars).
      const measured = this.safeAreaProvider?.() ?? {}
      const side = (k: keyof CameraViewportInsets) => Math.max(insets?.[k] ?? 0, measured[k] ?? 0)
      const safe = { left: side('left'), right: side('right'), top: side('top'), bottom: side('bottom') }
      // the desk showcase is aimed at THIS framing (buildDecor): when the
      // chrome moved since the decor was placed, re-place it
      const prev = this.lastFitInsets
      this.lastFitInsets = safe
      if (prev && (['left', 'right', 'top', 'bottom'] as const).some((k) => Math.abs(prev[k] - safe[k]) > 8)) {
        this.scheduleDecorRefresh()
      }
      const points = this.nodeFitBoxes().flatMap((b) => b.corners)
      if (points.length > 0) this.rig.goToPresetFitting(this.preset, this.contentBounds(), points, safe, false)
      else this.rig.goToPresetWithInsets(this.preset, this.contentBounds(), safe, false)
    } else this.rig.goToPreset(this.preset, this.contentBounds(), false)
    if (!intro && !this.rig.isAnimating()) this.updateNodeLod()
  }

  /** The illustrated sky follows the panels even after a manual orbit, when
   * resizing no longer fits the camera or measures the floating controls. */
  setLandscapeInsets(insets: CameraViewportInsets): void {
    this.landscapeInsets = insets
    if (this.style.scenery === 'sketch' || this.style.scenery === 'retro') this.requestRender()
  }

  /** The host measures what overlays the canvas (Canvas3DView: side panels,
   * tool pill, bottom toolbars — their DOMRects) at fit time. */
  setSafeAreaProvider(provider: (() => CameraViewportInsets) | null): void {
    this.safeAreaProvider = provider
  }

  /** A drum's floor tag rect in board coords (storeTagRect at the preset's
   * azimuth), or null. */
  private storeTag(o: C4Object, r: Rect): Box | null {
    if (this.sky) return null // the name lies on the lid
    const tag = this.storeTagLocal.get(o.id) ?? storeTagRect(o, { x: 0, y: 0, w: r.w, h: r.h }, CAMERA_PRESETS[this.preset].rz, drumRadius(o.size))
    return tag ? { ...tag, x: tag.x + r.x, y: tag.y + r.y } : null
  }

  /** Each drum's floor-tag rect as BUILT, relative to the drum's node origin
   * (a positions-only move carries the tag with its drum, so every consumer
   * keeps reading the rect the standee drew). */
  private storeTagLocal = new Map<string, Box>()

  /** Place every drum's name tag at a full build: in front of its drum
   * (storeTagRect), slid sideways off any card's on-screen footprint
   * (screenShadowOnFloor + slideClear). The NAME tag (restored on the user's
   * decision of 2026-10-10) is wider than the technology tag it replaced:
   * 'Event bus' touched Rollup worker by 0.7 px on screen in
   * tp4-cards/workbench-tag-0.png. */
  private placeStoreTags(): void {
    this.storeTagLocal.clear()
    const preset = CAMERA_PRESETS[this.preset]
    const cards = this.data.objects
      .filter((c) => c.type !== 'store')
      // the slab and, under the lit profile, its 7-unit plinth rim
      .map((c) => screenShadowOnFloor({ x: c.position.x, y: c.position.y, w: c.size.width, h: c.size.height }, this.cardDepth(c), preset.rx, preset.rz, 8))
    const drums = this.data.objects.filter(o => o.type === 'store').map(o => {
      const radius = drumRadius(o.size)
      const shadow = screenShadowOnFloor({
        x: o.position.x + o.size.width / 2 - radius,
        y: o.position.y + o.size.height / 2 - radius,
        w: radius * 2, h: radius * 2,
      }, DRUM_H, preset.rx, preset.rz, 3)
      return { object: o, radius, shadow }
    })
    for (const { object: o, radius } of drums) {
      const local = storeTagRect(o, { x: 0, y: 0, w: o.size.width, h: o.size.height }, preset.rz, radius)
      if (!local) continue
      const board = { ...local, x: local.x + o.position.x, y: local.y + o.position.y }
      const obstacles = cards.concat(drums.filter(d => d.object !== o).map(d => d.shadow))
      const slid = slideClear(board, preset.rz, obstacles, 4, 92)
      cards.push(slid)
      this.storeTagLocal.set(o.id, { ...local, x: slid.x - o.position.x, y: slid.y - o.position.y })
    }
  }

  /** Each node's 3D box as 8 world-space corners: the card slab (+ the lit
   * plinth rim) from its base to its top face; the drum from its pad to its
   * lid, widened to the pad ring and reaching forward to the name tag. */
  private nodeFitBoxes(): { id: string; corners: { x: number; y: number; z: number }[] }[] {
    const out: { id: string; corners: { x: number; y: number; z: number }[] }[] = []
    const box = (id: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
      const corners: { x: number; y: number; z: number }[] = []
      for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) corners.push({ x, y, z })
      out.push({ id, corners })
    }
    for (const o of this.data.objects) {
      const unit = this.nodeGroups.get(o.id)
      if (!unit) continue // hidden by a tag perspective: nothing to frame
      const baseY = (unit.userData.baseY as number | undefined) ?? 0
      const r = this.objectRect(o)
      if (o.type === 'store') {
        const cx = r.x + r.w / 2
        const cz = r.y + r.h / 2
        const tag = this.storeTag(o, r)
        const lidY = baseY + DRUM_H + (this.selectedIds.has(o.id) ? SELECTED_LIFT * 0.5 : 0)
        const padR = padRadius(o)
        box(
          o.id,
          Math.min(cx - padR, tag?.x ?? Infinity),
          Math.max(cx + padR, tag ? tag.x + tag.w : -Infinity),
          baseY,
          lidY,
          Math.min(cz - padR, tag?.y ?? Infinity),
          Math.max(cz + padR, tag ? tag.y + tag.h : -Infinity),
        )
      } else {
        const topY = (unit.userData.topY as number | undefined) ?? baseY + CAMERA_PRESETS[this.preset].depth
        box(o.id, r.x - 7, r.x + r.w + 7, baseY, topY, r.y - 7, r.y + r.h + 7)
      }
    }
    return out
  }

  /** Each node's SOLIDS as world points (quality pass "labels"): a card's
   * slab from its base to its top face plus the lit plinth rim (7 px out,
   * 2.6 tall); a drum's body (16 points round its foot and its lid); a drum's
   * floor tag (flat). Their projected hulls are what a connection label
   * plate must stay off at the default framing. */
  private nodeSolids(): NodeSolid[] {
    const out: NodeSolid[] = []
    const boxPts = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
      const pts: { x: number; y: number; z: number }[] = []
      for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) pts.push({ x, y, z })
      return pts
    }
    for (const o of this.data.objects) {
      const unit = this.nodeGroups.get(o.id)
      if (!unit) continue
      const baseY = (unit.userData.baseY as number | undefined) ?? 0
      const r = this.objectRect(o)
      if (o.type === 'store') {
        const cx = r.x + r.w / 2
        const cz = r.y + r.h / 2
        const lidY = baseY + DRUM_H + (this.selectedIds.has(o.id) ? SELECTED_LIFT * 0.5 : 0)
        const pts: { x: number; y: number; z: number }[] = []
        const radius = drumRadius(o.size)
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2
          const x = cx + Math.cos(a) * radius
          const z = cz + Math.sin(a) * radius
          pts.push({ x, y: baseY, z }, { x, y: lidY, z })
        }
        out.push({ id: o.id, kind: 'drum', pts })
        const tag = this.storeTag(o, r)
        if (tag) out.push({ id: o.id, kind: 'tag', pts: boxPts(tag.x, tag.x + tag.w, baseY + 0.5, baseY + 0.5, tag.y, tag.y + tag.h) })
      } else {
        const topY = (unit.userData.topY as number | undefined) ?? baseY + CAMERA_PRESETS[this.preset].depth
        out.push({
          id: o.id,
          kind: 'card',
          pts: [...boxPts(r.x, r.x + r.w, baseY, topY, r.y, r.y + r.h), ...boxPts(r.x - 7, r.x + r.w + 7, baseY, baseY + 2.6, r.y - 7, r.y + r.h + 7)],
        })
      }
    }
    return out
  }

  /** Enter choreography: the first frame is the flat 2D reading — top-down
   * camera at framing identity with the given 2D viewport, floor undressed —
   * then ONE design-curve tween carries camera pose + floor opacity to the
   * active preset. Without a 2D viewport (share viewer) the top-down start
   * frames the preset's own bounds. Jump-cuts under reduced motion. */
  enterMorph(
    view2d: { x: number; y: number; scale: number } | null,
    css?: { width: number; height: number },
  ): void {
    const target = this.enterTargetPose()
    const world = this.framedSky
    const start =
      view2d && css
        ? poseFor2dViewport(view2d, css, target.fov)
        : { ...target, polar: 1, azimuth: 0, distance: target.distance * 1.06 }
    this.lastEnterStart = { ...start }
    this.rig.setPose(start)
    this.floorAlpha = 0
    this.applyFloorAlpha()
    // An undressed floor is a TRANSPARENT floor, which is another program
    // variant for every faded material — compile those too, and start the
    // tweens only once they are linked, so the morph plays from frame one
    // instead of from wherever the clock got to during a stall.
    const gen = ++this.enterGen
    this.enterPending = true
    this.scheduleCompile()
    void this.whenCompiled().then(() => {
      // an exit (or a newer enter) since then owns the camera
      if (this.disposed || gen !== this.enterGen) return
      this.enterPending = false
      // a theme picked during the wait may have brought another world
      this.rig.tweenTo(this.framedSky === world ? target : this.enterTargetPose())
      if (!this.rig.isAnimating()) this.updateNodeLod()
      this.startFloorFade(1)
    })
  }

  /** Back off for the taller models only while the resulting titles
   * remain legible. Large diagrams retain the design-size starting view. */
  private enterTargetPose(): CameraPose {
    const bounds = this.contentBounds()
    const base = this.rig.presetPoseFor(this.preset, bounds)
    if (this.renderProfile !== 'lit' || !this.safeAreaProvider) return base
    const fit = this.defaultFramingPose()
    if (this.sky) return fit
    if (fit.distance <= base.distance) return { ...fit, distance: base.distance }
    const maxDistance = fit.distance * this.connLabelCapPx(fit) / 5
    if (maxDistance <= base.distance) return base
    return { ...fit, distance: Math.min(fit.distance, maxDistance) }
  }

  /** The host has committed to an enter morph that will start once the
   * programs link (Canvas3DView). Until the enter tween actually starts, the
   * readiness probe reports the camera as animating: "nodes present and not
   * animating" must never be true before the morph has even begun. */
  holdForEnter(): void {
    this.enterPending = true
  }

  /** Exit choreography: compute the 2D viewport the current camera hands
   * back (framing identity at the css centre), reverse-tween to its top-down
   * pose while the floor dressing fades out. Returns the handoff viewport so
   * the host can pre-set the flat canvas beneath the crossfade; `onDone` fires
   * when the camera lands (immediately under reduced motion; dropped if the
   * tween is interrupted — hosts keep a fallback timer). */
  exitMorph(css: { width: number; height: number }, onDone: () => void): { x: number; y: number; scale: number } {
    // a deferred enter still waiting on its compile must not start afterwards
    this.enterGen++
    this.enterPending = false
    const pose = this.rig.getPose()
    const view = viewportForPose(pose, css)
    this.rig.tweenTo(poseFor2dViewport(view, css, pose.fov), CAMERA_TWEEN_MS, onDone)
    this.startFloorFade(0)
    return view
  }

  resetCamera(): void {
    this.rig.dirty = false
    this.rig.tweenTo(this.enterTargetPose())
    // A reduced-motion jump never reaches the animation settle pass.
    if (!this.rig.isAnimating()) this.updateNodeLod()
  }

  /** The camera pose (read-only copy) — hosts derive drill dive/retreat
   * distances from the live framing. */
  getCameraPose(): CameraPose {
    return this.rig.getPose()
  }

  /** Project a DOM pointer onto the diagram's y=0 floor. The returned x/y use
   * the same model coordinate system as the 2D canvas (Three's z maps to 2D y),
   * which keeps presence coherent when collaborators use different views. */
  presencePointAt(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    this.raycaster.setFromCamera(
      new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
      ),
      this.rig.camera,
    )
    const point = this.raycaster.ray.intersectPlane(
      new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
      new THREE.Vector3(),
    )
    return point ? { x: point.x, y: point.z } : null
  }

  /** Convert diagram/model coordinates into CSS pixels in the WebGL host. */
  projectPresencePoint(x: number, y: number): { x: number; y: number; visible: boolean } {
    const rect = this.canvas.getBoundingClientRect()
    const point = new THREE.Vector3(x, 1, y).project(this.rig.camera)
    return {
      x: ((point.x + 1) / 2) * rect.width,
      y: ((1 - point.y) / 2) * rect.height,
      visible: point.z >= -1 && point.z <= 1
        && point.x >= -1.2 && point.x <= 1.2
        && point.y >= -1.2 && point.y <= 1.2,
    }
  }

  /** Model-viewer drill (first half): fly toward/away from a world point — the
   * 3D twin of the 2D zoom layer scaling into the opened tile. `onComplete` is
   * dropped if free navigation interrupts the tween — callers keep a fallback
   * timer (same contract as CameraRig.tweenTo). */
  flyTo(x: number, z: number, distance: number, durationMs?: number, onComplete?: () => void): void {
    const pose = this.rig.getPose()
    this.rig.tweenTo(
      { ...pose, targetX: x, targetZ: z, distance: Math.max(120, distance) },
      durationMs ?? CAMERA_TWEEN_MS,
      onComplete,
    )
  }

  /** Model-viewer drill (second half, post data-swap): land on the preset
   * framing of the NEW level starting from a pose scaled by `startFactor`
   * (>1 = arrive from afar, the level "blooms out" of the point dived into;
   * <1 = start zoomed-in and pull back out, the ascend reading). */
  arriveFrom(x: number, z: number, startFactor: number, durationMs?: number): void {
    const target = this.rig.presetPoseFor(this.preset, this.contentBounds())
    this.rig.setPose({
      ...target,
      targetX: x,
      targetZ: z,
      distance: Math.max(120, target.distance * startFactor),
    })
    this.rig.tweenTo(target, durationMs ?? CAMERA_TWEEN_MS)
  }

  /** Showcase mode (viewer/embeds): slow auto-orbit. No-ops under
   * reduced motion — the host also hides its toggle, this is the backstop. */
  setShowcase(on: boolean): void {
    const enable = on && !this.rig.prefersReducedMotion()
    if (enable === this.showcase) return
    this.showcase = enable
    this.showcaseLastNow = 0
    if (enable) {
      this.requestRender()
    } else if (this.showcaseResumeTimer !== null) {
      clearTimeout(this.showcaseResumeTimer)
      this.showcaseResumeTimer = null
    }
  }

  isShowcase(): boolean {
    return this.showcase
  }

  isCameraAnimating(): boolean {
    return this.rig.isAnimating()
  }

  isCameraDirty(): boolean {
    return this.rig.dirty
  }

  /** Release the graph while the renderer still owns its resource callbacks.
   * After WebGL restores the context none of its old handles can be deleted.
   * Keep the model, camera, event handlers and label channel for a rebuild. */
  private releaseGraphics(): void {
    this.compileSeq++
    this.connCompileSeq++
    this.connCompiling = false
    this.compileGateSince = 0
    this.envPending = null
    this.clearSmartGuides(this.disposed)
    this.releaseDetachedPlates()
    this.clearRoot()
    this.connLayer.clear()
    this.flushRetiredMaterials() // no next frame: release them now
    this.cityJob = null
    this.cancelLabelJob()
    for (const m of this.connProgramKeepers.values()) m.dispose()
    this.connProgramKeepers.clear()
    if (this.cityGeom) disposeCityGeometry(this.cityGeom.geom)
    this.cityGeom = null
    for (const g of this.slabGeoCache.values()) g.dispose()
    this.slabGeoCache.clear()
    this.voxelTransient.clear()
    disposeIconTextures()
    disposeThemeAssets()
    this.floorMapClone?.clone.dispose()
    this.floorMapClone = null
    for (const [, tex] of sharedTextures) tex.dispose()
    sharedTextures.clear()
    disposeCuttingMatTextures()
    disposeWorkbenchTextures() // the desk tile + its vignette (lit/wood.ts)
    disposeCanopyTexture()
    disposeCityFacadeTextures() // the city's facade atlas (decor/cityFacade.ts)
    this.cancelDecorRefreshIdle()
    if (this.decorRefreshTimer !== null) {
      clearTimeout(this.decorRefreshTimer)
      this.decorRefreshTimer = null
    }
    disposeDecorGeometries()
    releaseDecorAssetGpu()
    // Lit-profile resources live OUTSIDE root (clearRoot never sees them).
    if (this.warmingPost) {
      this.warmingPost.dispose()
      this.warmingPost = null
      this.postLoading = false
    }
    this.disposePost()
    this.cableSignals?.dispose()
    this.cableSignals = null
    disposeLightRig(this.scene, this.litRig)
    this.litRig = null
    disposeRoomEnvironment(this.renderer)
    this.litEnvHeld = false
    this.envSeq++
    this.scene.environment = null
    this.clouds?.dispose()
    this.clouds = null
    disposeGradientBackdrop(this.backdrop)
    this.backdrop = null
    this.depthWarmer.dispose()
    this.depthWarmTarget?.dispose()
    this.depthWarmTarget = null
  }

  dispose(): void {
    this.disposed = true
    this.boardTooltip.hide()
    if (getActiveScene3D() === this) setActiveScene3D(null)
    if (this.raf) cancelAnimationFrame(this.raf)
    if (this.decorRebuildRaf !== null) cancelAnimationFrame(this.decorRebuildRaf)
    if (this.showcaseResumeTimer !== null) {
      clearTimeout(this.showcaseResumeTimer)
      this.showcaseResumeTimer = null
    }
    for (const fn of this.detachFns) fn()
    this.smartGuideLayer.removeFromParent()
    this.labelChannel?.port1.close()
    this.labelChannel = null
    this.releaseGraphics()
    // Dispose-residue accounting (§0 leak bar): after every disposal above,
    // what does the renderer still count as allocated? Deterministic — a
    // leaked geometry/texture shows up here as residue. Stashed on a global
    // that OUTLIVES the __scene3d handle so the e2e leak drill can read it
    // after the board unmounts (small legit residue: troika's shared SDF
    // atlas + font textures are module-global by design and reused).
    if (import.meta.env.DEV) {
      window.__scene3dDisposeResidue = {
        geometries: this.renderer.info.memory.geometries,
        textures: this.renderer.info.memory.textures,
      } satisfies Scene3dDisposeResidue
    }
    this.renderer.dispose()
    // hosts chained on whenCompiled() must not hang on a scene that is gone
    // (their continuations re-check `disposed` and do nothing)
    const waiters = this.compileWaiters
    this.compileWaiters = []
    for (const w of waiters) w()
    if (import.meta.env.DEV || import.meta.env.VITE_SCENE3D_PROBE === 'on') {
      if (window.__scene3d === this.devProbeIdentity) delete window.__scene3d
      this.devProbeIdentity = null
    }
  }

  // ── render loop (on demand) ────────────────────────────────────────────────

  requestRender(): void {
    if (this.disposed) return
    // Every generic request may have moved, added or hidden a shadow caster.
    this.shadowsDirty = true
    this.requestCameraRender()
  }

  /** A frame whose ONLY change is the camera (the rig's onChange: orbit, pan,
   * dolly, tweens). The lit sun's shadow camera is fitted to the board, not to
   * the view, so the shadow map from the last scene change is still exact —
   * re-rendering every caster into it on each orbit frame was pure cost. */
  private requestCameraRender(dirty = true): void {
    if (this.disposed) return
    this.needsRender ||= dirty
    if (!this.raf && !this.compiling && !this.connCompiling) {
      this.rafRequestedAt = performance.now()
      this.raf = requestAnimationFrame(this.frameTick)
    }
  }

  /** Compile every program the scene now needs WITHOUT blocking the main
   * thread, and hold the render loop until they are linked.
   *
   * Measured (scripts/view3d-quality, RTX 4080 / ANGLE D3D11, 2026-10-08):
   * the first frame after entering 3D spent 2 009 ms in three's synchronous
   * `onFirstUse` and the first frame after picking the city background spent
   * 983 ms in `getProgramInfoLog` — 40-47 programs linked one after another on
   * the main thread, against ~70 ms for the whole geometry rebuild. Through
   * `compileAsync` the driver links them in parallel (KHR_parallel_shader_compile)
   * while the page stays responsive; the canvas simply keeps presenting its
   * previous frame until the new programs are ready.
   *
   * Superseded compiles are ignored by sequence number, so a burst of rebuilds
   * resolves once, on the LAST scene state. */
  private scheduleCompile(): void {
    if (this.disposed || this.contextLost) return
    const seq = ++this.compileSeq
    this.compiling = true
    const t0 = performance.now()
    if (this.compileGateSince === 0) this.compileGateSince = t0
    // the IBL is part of every lit program's key: compile against the scene
    // the frame will actually draw, never against a pre-environment one
    // …and the decor GLBs: their props are built only once they settle
    // …and the city ring when it is still being built in slices (mountCity)
    const pending = Promise.all([this.envPending, this.decorAssetsPending, this.cityPending]).then(() =>
      seq === this.compileSeq && !this.disposed ? this.compileSceneFor(this.post) : undefined,
    )
    // Ceiling: a program whose status is never reported ready (lost context
    // mid-compile, a driver that drops the parallel-compile query) must not
    // hold the board hostage — after this, render and let the first draw block.
    // Anchored at the moment the gate CLOSED, not at this call: superseding
    // rebuilds less than COMPILE_GATE_MAX_MS apart would otherwise restart it
    // forever and hold the loop indefinitely.
    const left = Math.max(0, COMPILE_GATE_MAX_MS - (t0 - this.compileGateSince))
    const ceiling = new Promise<void>((resolve) => setTimeout(resolve, left))
    let linked = false
    void Promise.race([pending.then(() => (linked = true)), ceiling])
      .catch(() => {
        /* a failed program still renders (and logs) on first use — never hold the loop */
      })
      .then(() => {
        if (this.disposed || seq !== this.compileSeq) return
        // every program is linked: draw everything once, off screen, and
        // hold until the GPU has executed it (warmDraw) — never after the
        // ceiling, when a draw would block on an unlinked program instead
        if (!linked) return
        this.settlePrograms()
        return this.warmDraw(Math.max(0, COMPILE_GATE_MAX_MS - (performance.now() - this.compileGateSince)))
      })
      .catch(() => {
        /* the warm draw is an optimisation — never hold the loop on it */
      })
      .then(() => {
        if (this.disposed || seq !== this.compileSeq) return
        this.compiling = false
        this.compileGateSince = 0
        this.buildTimings.compileMs = performance.now() - t0
        this.settlePrograms()
        const waiters = this.compileWaiters
        this.compileWaiters = []
        for (const w of waiters) w()
        this.requestRender()
      })
  }

  /** Draw the WHOLE scene once — frustum culling off — into the composer's
   * scene buffer, between frames, and resolve once the GPU has executed it
   * (a fence polled from timers: the main thread never waits on it).
   *
   * Measured (view3d quality loop 4, DPR 2, Chrome trace of the enter): the
   * 150-310 ms composed frames ~350 ms into the enter morph had no link, no
   * upload and no resize of their own (perfInfo().slowFrames), and the trace
   * put the whole frame in `CommandBufferHelper::WaitForAvailableEntries` on
   * the renderer while the GPU main thread spent 237 ms inside ONE WebGL
   * `CommandBuffer::Flush`. The morph starts from the 2D framing (tight, top
   * down) and pulls back: props, desk and background meet the frustum for
   * the first time mid-tween, and their first draw is where ANGLE builds the
   * D3D executables for that geometry's input layout — work three's
   * compileAsync cannot see (it links programs, it draws nothing). Drawn
   * here, that cost lands while the gate already holds the previous frame.
   * Composer-less boards are skipped: drawing into any target but the
   * canvas would key new program variants, and drawing into the canvas
   * outside a frame would present it. */
  private warmDraw(budgetMs: number): Promise<void> {
    const stack = this.post
    if (!stack || this.contextLost || budgetMs <= 0) return Promise.resolve()
    const renderer = this.renderer
    const gl = renderer.getContext()
    if (!(gl instanceof WebGL2RenderingContext)) return Promise.resolve()
    const culled: THREE.Object3D[] = []
    const hidden: THREE.Object3D[] = []
    const holdsLight = (o: THREE.Object3D): boolean => {
      let found = false
      o.traverse((c) => {
        if ((c as THREE.Light).isLight) found = true
      })
      return found
    }
    this.scene.traverse((o) => {
      if (o.frustumCulled) {
        culled.push(o)
        o.frustumCulled = false
      }
      // LOD-hidden decorations (far titles, decor tiers) show up at the END
      // of the morph, when the camera settles (updateNodeLod) — warm them
      // too (their programs are linked: three's compile walks invisible
      // objects). Never a light: the light set is part of every program key.
      if (!o.visible && o !== this.scene && !holdsLight(o)) {
        hidden.push(o)
        o.visible = true
      }
    })
    const prev = renderer.getRenderTarget()
    // the shadow map is the frame's business (shadowsDirty / primeShadowPass)
    const shadowNeeds = renderer.shadowMap.needsUpdate
    // A PCF sampler needs a depth texture even for this offscreen draw.
    renderer.shadowMap.needsUpdate = !!this.litRig?.sun.castShadow && !this.litRig.sun.shadow.map
    try {
      for (const b of this.billboards) b.quaternion.copy(this.rig.camera.quaternion)
      renderer.setRenderTarget(stack.sceneTarget)
      renderer.render(this.scene, this.rig.camera)
    } catch {
      /* lost context mid-draw: the restore path rebuilds */
    } finally {
      renderer.setRenderTarget(prev)
      renderer.shadowMap.needsUpdate = shadowNeeds
      for (const o of culled) o.frustumCulled = true
      for (const o of hidden) o.visible = false
    }
    this.warmDraws++
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    if (!sync) return Promise.resolve()
    const generation = this.contextRestores
    gl.flush()
    const t0 = performance.now()
    return new Promise<void>((resolve) => {
      const poll = () => {
        if (this.contextLost || generation !== this.contextRestores) return resolve()
        if (this.disposed || performance.now() - t0 > budgetMs) {
          gl.deleteSync(sync)
          resolve()
          return
        }
        if (gl.getSyncParameter(sync, gl.SYNC_STATUS) === gl.SIGNALED) {
          gl.deleteSync(sync)
          this.warmDrawMs = performance.now() - t0
          resolve()
          return
        }
        setTimeout(poll, 4)
      }
      poll()
    })
  }

  /** Off-screen whole-scene draws run by the compile gate (warmDraw), and
   * how long the GPU took to execute the last one (perfInfo probe). */
  private warmDraws = 0
  private warmDrawMs = 0

  /** Start (non-blocking) compiles of every program the NEXT frame will use
   * and resolve when the driver reports them linked.
   *
   * With a post stack the scene is drawn into the composer's linear buffer,
   * not the canvas, and three keys programs on the bound target — so the
   * compile runs with that target bound. Getting this wrong is invisible in
   * the code and very visible in the profile: the canvas variants compiled
   * here, then the first composed frame linked every real variant
   * synchronously (1 067 ms under `post.render`, enter-3D profile 2026-10-08).
   * `stack.passMaterials()` adds the passes' own quads, which live in no scene
   * and are compiled for both a buffer and the canvas (the last pass). */
  private compileSceneFor(stack: PostStack | null, withPasses = false, layer?: THREE.Group): Promise<unknown> {
    const jobs: Promise<unknown>[] = []
    const prev = this.renderer.getRenderTarget()
    try {
      if (stack) this.renderer.setRenderTarget(stack.sceneTarget)
      jobs.push(compileAndWait(this.renderer, layer ?? this.scene, this.rig.camera, layer ? this.scene : null))
      // The shadow pass's depth programs: invisible to the compile above
      // (three's depth material is in no scene — lit/shadowWarm.ts). Keyed
      // like the shadow pass draws them: a target bound (linear, untoned),
      // the scene's lights and shadows, and NO fog (the pass draws with an
      // empty scene). The fog is lifted only for this synchronous call.
      if (this.renderer.shadowMap.enabled) {
        const depthWarm = this.depthWarmer.buildWarmScene(layer ?? this.scene)
        if (depthWarm) {
          this.depthWarmTarget ??= new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false })
          this.renderer.setRenderTarget(this.depthWarmTarget)
          const fog = this.scene.fog
          this.scene.fog = null
          try {
            jobs.push(compileAndWait(this.renderer, depthWarm, this.rig.camera, this.scene))
          } finally {
            this.scene.fog = fog
            this.depthWarmer.releaseReferences()
          }
          this.renderer.setRenderTarget(stack ? stack.sceneTarget : null)
        }
      }
      if (layer) return Promise.all(jobs)
      // the landscape is in scenes of its own
      for (const { scene, target } of (stack as Partial<SkyStage> | null)?.compileJobs?.() ?? []) {
        this.renderer.setRenderTarget(target)
        jobs.push(compileAndWait(this.renderer, scene, (stack as SkyStage).eye))
      }
      if (stack) this.renderer.setRenderTarget(stack.sceneTarget)
      if (stack && withPasses) {
        const warm = new THREE.Scene()
        // position + uv ONLY, like the passes' own fullscreen triangle: a
        // normal attribute flips three's `vertexNormals` key bit and the warm
        // program would be a sibling nobody uses
        const quad = new THREE.BufferGeometry()
        quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
        quad.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2))
        for (const m of stack.passMaterials()) warm.add(new THREE.Mesh(quad, m))
        jobs.push(compileAndWait(this.renderer, warm, this.rig.camera))
        this.renderer.setRenderTarget(null)
        jobs.push(compileAndWait(this.renderer, warm, this.rig.camera).finally(() => quad.dispose()))
      }
    } catch {
      /* compile() threw (lost context): first use will report it */
    } finally {
      this.renderer.setRenderTarget(prev)
    }
    return Promise.all(jobs)
  }

  /** Debug/perf: the last loop frames that took ≥ 40 ms (perfInfo probe) —
   * attributes a long task to a frame, its build and its kind, and tells a
   * program LINK (programs delta), an UPLOAD (textures/geometries delta) and
   * a target REALLOCATION (resized since the previous frame) apart — the
   * loop4-r1-dpr2 277 ms composed frame carried none of that and could not
   * be attributed (report.json profile: null). */
  private slowFrameLog: Scene3dSlowFrame[] = []
  /** Threshold of slowFrameLog (ms). The probe lowers it for a measured
   * window: the loop4-r3-dpr2 first-orbit hitch was 35.6 ms, under both the
   * 40 ms default and the 50 ms floor of long tasks / LoAF entries, so
   * nothing in the report could say what it was. */
  private slowFrameMs = 40
  /** setSize/pixel-ratio change since the last rendered frame (slowFrameLog). */
  private resizedSinceFrame = false
  /** Loop frames rendered since the post stack went live (slowFrameLog). */
  private framesSincePost = 0

  /** Programs alive when the current frame started (slowFrameLog). */
  private programsBefore = new Set<object>()

  /** Snapshot taken at a frame's start (noteSlowFrame compares against it). */
  private frameCounters(): { textures: number; geometries: number; shadow: boolean } {
    const info = this.renderer.info
    this.programsBefore.clear()
    for (const p of info.programs ?? []) this.programsBefore.add(p)
    return {
      textures: info.memory.textures,
      geometries: info.memory.geometries,
      // the frame will re-render the cached shadow map (renderFrameInner)
      shadow: this.shadowsDirty || this.renderer.shadowMap.needsUpdate,
    }
  }

  /** Main-thread work the scene runs OUTSIDE its render loop (decor refresh,
   * the settle-edge LOD/label pass), timed into slowFrameLog under `kind` so
   * a hitch between frames is attributed like a slow frame. */
  private timedTask<T>(kind: string, fn: () => T): T {
    const t0 = performance.now()
    const before = this.frameCounters()
    const resized = this.resizedSinceFrame
    try {
      return fn()
    } finally {
      this.noteSlowFrame(kind, t0, before)
      // a task is not the frame that pays a pending resize
      this.resizedSinceFrame = resized
    }
  }

  private noteSlowFrame(kind: string, t0: number, before: { textures: number; geometries: number; shadow: boolean }): void {
    const resized = this.resizedSinceFrame
    this.resizedSinceFrame = false
    const ms = performance.now() - t0
    if (ms < this.slowFrameMs) return
    const after = this.renderer.info.memory
    // by identity, not by count: a variant switch that links one program and
    // releases another nets to zero
    let linked = 0
    for (const p of this.renderer.info.programs ?? []) if (!this.programsBefore.has(p)) linked++
    this.slowFrameLog.push({
      atMs: Math.round(t0),
      ms: Math.round(ms),
      build: this.buildTimings.builds,
      kind,
      newPrograms: linked,
      newTextures: after.textures - before.textures,
      newGeometries: after.geometries - before.geometries,
      resized,
      shadow: before.shadow,
      frame: this.framesSincePost,
      floorAlpha: Math.round(this.floorAlpha * 100) / 100,
      fadeMs: this.floorTween ? Math.round(t0 - this.floorTween.start) : -1,
    })
    if (this.slowFrameLog.length > 32) this.slowFrameLog.shift()
  }

  /** Programs whose first-use introspection already ran (settlePrograms). */
  private settledPrograms = new WeakSet<object>()

  /** Run three's first-use introspection of every LINKED program now, while
   * the GPU queue is empty, instead of inside the next frame.
   *
   * A program's first draw calls `getUniforms()` → `onFirstUse`: the uniform
   * and attribute tables (plus link status and info logs while
   * `checkShaderErrors` is on) — synchronous GL queries, each of which waits
   * for the GPU process to drain every command queued before it. Mid-frame,
   * that is the shadow pass and the draws issued so far, once per program
   * drawn for the first time. Measured (view3d-quality loop1-r3 enter-3D
   * profile, 2026-10-08): 158 ms of `onFirstUse` self time inside one
   * `post.render()`, with `postFirstNewPrograms` already empty — linked, but
   * never asked. Asked here, between frames, each query returns at once.
   * Unready programs are skipped (asking would block on their link). */
  private settlePrograms(): void {
    for (const p of this.renderer.info.programs ?? []) {
      if (this.settledPrograms.has(p)) continue
      const ready = (p as THREE.WebGLProgram & { isReady?: () => boolean }).isReady?.() ?? true
      if (!ready) continue
      p.getUniforms()
      this.settledPrograms.add(p)
    }
  }

  /**
   * The compile gate of a connection build that comes WITHOUT a full
   * rebuild's (a selection, a drag frame, a reconnect): the layer may hold a
   * program the scene never linked — on the test board a cable click added
   * three (the focus-dimmed cables' transparent variant and two basic ones)
   * — and the first frame then linked them synchronously (getProgramInfoLog
   * 72 ms self in the 120-ms task of the click, reconnect-select profile,
   * tp5-connect3d, once setSelection stopped rebuilding the whole scene).
   * buildConnProgramWarmers now links those in the full rebuild's gate;
   * this gate catches the rest (a highlight style switched later, …).
   * Compiled like compileSceneFor compiles the scene — against the target
   * the frame draws into — and the frame held until the driver reports the
   * layer's programs linked; programs already linked resolve at once.
   */
  private scheduleConnCompile(): void {
    if (this.disposed || this.contextLost) return
    const seq = ++this.connCompileSeq
    const prev = this.renderer.getRenderTarget()
    let job: Promise<unknown>
    try {
      if (this.post) this.renderer.setRenderTarget(this.post.sceneTarget)
      job = compileAndWait(this.renderer, this.connLayer, this.rig.camera, this.scene)
    } catch {
      return // lost context: first use reports it
    } finally {
      this.renderer.setRenderTarget(prev)
    }
    this.connCompiling = true
    const ceiling = new Promise<void>((resolve) => setTimeout(resolve, COMPILE_GATE_MAX_MS))
    void Promise.race([job, ceiling])
      .catch(() => {
        /* a failed program still renders (and logs) on first use */
      })
      // …and their first-use introspection, between frames (settlePrograms:
      // linked is not enough — with the compile above resolved, the next
      // frame still spent 105 ms in getProgramInfoLog), one program per task.
      // (Measured: the three of a cable click took 65-124 ms as one settle
      // task, DEV shader checks. NOT measured: that slicing shortens it —
      // the first query may wait for every link queued before it.)
      .then(() => (seq === this.connCompileSeq && !this.disposed ? this.settleProgramsSliced() : undefined))
      .then(() => {
        if (seq !== this.connCompileSeq || this.disposed) return
        this.connCompiling = false
        this.requestRender()
      })
  }
  private connCompiling = false
  private connCompileSeq = 0

  /** settlePrograms, one program per task (scheduleConnCompile). */
  private settleProgramsSliced(): Promise<void> {
    return new Promise((resolve) => {
      const step = () => {
        if (this.disposed || this.contextLost) return resolve()
        for (const p of this.renderer.info.programs ?? []) {
          if (this.settledPrograms.has(p)) continue
          if (!((p as THREE.WebGLProgram & { isReady?: () => boolean }).isReady?.() ?? true)) continue
          p.getUniforms()
          this.settledPrograms.add(p)
          setTimeout(step, 0)
          return
        }
        resolve()
      }
      step()
    })
  }

  /** Resolves once no shader compile is pending — hosts delay the enter morph
   * on it, so the 2D board stays on screen instead of a frozen page. */
  whenCompiled(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (!this.compiling) return this.decorAssetsPending ?? this.decorWarming ?? Promise.resolve()
    return new Promise((resolve) => this.compileWaiters.push(resolve))
  }

  private frameTick = (now: number) => {
    this.raf = 0
    if (this.disposed) return
    // Context lost: skip the frame entirely. `needsRender` stays latched; the
    // restore handler's rebuild() re-kicks the loop once the context is back.
    if (this.contextLost) return
    // Programs still linking: keep the latch, the compile's resolution re-kicks.
    if (this.compiling || this.connCompiling) {
      this.lastRenderAt = 0 // a hold is not a frame time (governor)
      return
    }
    // A shader compile can hold the very first frame past the end of a tween.
    // Check before stepping too, so that frame gets the final label sizes.
    const wasAnimating = this.wasAnimating || this.rig.isAnimating()
    const animating = this.rig.step(now)
    if (wasAnimating && !animating) this.timedTask('settle-lod', () => this.updateNodeLod())
    this.wasAnimating = animating
    const fading = this.stepFloorFade(now)
    const play = this.sceneMotion && !this.rig.prefersReducedMotion() && !document.hidden
    const signals = play && !!this.activeCableSignals?.count
    const ambient = play && this.hasAmbientMotion
    const elapsed = this.lastMotionTick ? Math.min(100, Math.max(0, now - this.lastMotionTick)) : 0
    const active = signals || ambient
    const advance = active && (!this.lastMotionTick || elapsed >= 32 || this.needsRender)
    if (!active) this.lastMotionTick = 0
    if (advance) {
      this.lastMotionTick = now
      if (signals) this.signalTime.value += elapsed / 1000
      if (ambient) {
        this.sceneTime.value += elapsed / 1000
        this.advanceTraffic?.(this.sceneTime.value)
      }
    }
    const skying = this.stepSky(now, play) || this.stepClouds(now, play)
    this.stepSignals()
    const moving = play && this.stepMotion(now)
    const voxeling = this.stepVoxelFragments(now)
    const flowing = play && this.stepFlow(now)
    this.sceneryMotion?.(now / 1000, play && !this.preview && !this.bareBoard && this.rig.getViewport().width >= 670)
    const hovering = this.stepHandleHover(now)
    const spinning = this.stepShowcase(now, animating)
    // theme bob/spin and breakaway fragments move casters every frame; camera
    // tweens, flow dots and the showcase drift do not
    if (moving || voxeling) this.shadowsDirty = true
    if (this.needsRender || advance || animating || fading || moving || voxeling || flowing || hovering || spinning || skying) {
      this.needsRender = false
      // billboard theme assets stay camera-facing through every orbit
      for (const b of this.billboards) b.quaternion.copy(this.rig.camera.quaternion)
      const tFrame = performance.now()
      const before = this.frameCounters()
      // Once per build: casters that move on every frame (the sky world
      // assembling, a floor opening) would prime for ever and never draw.
      if (this.postFirstRenderPending && !this.postFirstBefore && this.primeShadowPass()) {
        // the shadow map was this task's work; the composed frame is the
        // next one (primeShadowPass). Not a frame time for the governor.
        this.noteSlowFrame('shadow-prime', tFrame, before)
        this.lastRenderAt = 0
        this.requestCameraRender()
        return
      }
      this.renderFrame()
      if (this.post) this.framesSincePost++
      this.noteSlowFrame(this.post ? 'composed' : 'plain', tFrame, before)
      this.governFramePacing(now)
      // stamped BEFORE the continuation below requests the next rAF, so a
      // self-sustaining loop reads zero input wait (see governFramePacing)
      this.lastTickEnd = performance.now()
    } else {
      this.lastRenderAt = 0
    }
    // keep the loop alive; casters that moved already marked the shadows dirty
    // above, so a plain camera/flow frame must not (requestRender would)
    const continuing = animating || fading || moving || voxeling || flowing || spinning || skying
    if (continuing) this.requestCameraRender()
    else if (active) this.requestCameraRender(false)
    // a drag renders on pointer moves, not on a self-sustaining loop — its
    // frames are still consecutive; anything else idles and breaks the chain
    else if (this.pointer.mode === 'idle') this.lastRenderAt = 0
  }

  /** Advance the showcase auto-orbit. Returns true while drifting (keeps the
   * rAF alive). Any gesture or camera tween HOLDS it: the hold window is
   * pushed forward on every held frame, and a one-shot timer re-kicks the
   * loop after it expires — a held/paused showcase costs zero rAF. */
  private stepShowcase(now: number, cameraAnimating: boolean): boolean {
    if (!this.showcase) return false
    const held = this.pointer.mode !== 'idle' || cameraAnimating
    if (held) this.showcaseHoldUntil = Math.max(this.showcaseHoldUntil, now + SHOWCASE_RESUME_MS)
    if (held || now < this.showcaseHoldUntil) {
      this.showcaseLastNow = 0
      if (this.showcaseResumeTimer === null) {
        const delay = Math.max(50, this.showcaseHoldUntil - now + 50)
        this.showcaseResumeTimer = window.setTimeout(() => {
          this.showcaseResumeTimer = null
          this.requestRender()
        }, delay)
      }
      return false
    }
    const dt = this.showcaseLastNow ? Math.min(now - this.showcaseLastNow, 100) : 16
    this.showcaseLastNow = now
    const pose = this.rig.getPose()
    this.rig.setPose({ ...pose, azimuth: (pose.azimuth + (SHOWCASE_DEG_PER_S * dt) / 1000) % 360 })
    return true
  }

  /** Advance the focus flow animations — each unit's tick carries its own 2D
   * timing (dot 1500ms, sparkle 1800ms, gradient band 2000ms, pulse 1400ms,
   * lightning 1600ms, neon-dash 0.06px/ms, strands 0.002rad/ms, electric
   * summed-sine octaves + flicker, beam packet 1200ms + 0.004rad/ms wave). */
  private stepFlow(now: number): boolean {
    if (this.flowUnits.length === 0) return false
    for (const u of this.flowUnits) u.tick(now)
    return true
  }

  /** Advance a hovered edit handle's growth + glow (HANDLE_HOVER_MS,
   * --ease-out; instant under prefers-reduced-motion). True while it runs. */
  private stepHandleHover(now: number): boolean {
    const h = this.handleHover
    if (!h) return false
    const running = this.handleUniforms.uHoverT.value < 1
    this.handleUniforms.uHoverT.value = this.rig.prefersReducedMotion() ? 1 : easeOut((now - h.start) / HANDLE_HOVER_MS)
    // (one more frame once it lands, so 1 is drawn)
    return running
  }

  /** Hover edit handle `id` (null: none) — the glow and the 10 → 12 growth. */
  private setHandleHover(id: number | null): void {
    if ((this.handleHover?.id ?? null) === id) return
    this.handleHover = id === null ? null : { id, start: performance.now() }
    this.handleUniforms.uHoverId.value = id ?? -1
    this.handleUniforms.uHoverT.value = 0
    // the head and the knob are one target grip: hovering either lights the
    // knob (id 1) and brightens the line's halo by 20 %
    if (this.selectHalo) this.selectHalo.mat.opacity = this.selectHalo.base * (id === 1 ? 1.2 : 1)
    this.requestRender()
  }

  /** Advance theme micro-animations (spec spin/bob) — transforms only, no
   * rebuilds. Returns true while any unit is animating (keeps the rAF alive;
   * the default theme registers none, so idle rAF stays 0). */
  private stepMotion(now: number): boolean {
    if (this.motionUnits.length === 0) return false
    const t = now / 1000
    for (const m of this.motionUnits) {
      if (m.bob) m.obj.position.y = Math.sin((t * m.bob.speed * 2 + m.bob.phase) * Math.PI) * m.bob.amp
      if (m.spinObj && m.spinSpeed) m.spinObj.rotation.y = ((t * m.spinSpeed) % 360) * (Math.PI / 180)
    }
    return true
  }

  // ── morph floor fade ───────────────────────────────────────────────────────

  private startFloorFade(to: number, duration = CAMERA_TWEEN_MS): void {
    this.floorTween = null
    if (this.rig.prefersReducedMotion() || duration <= 0) {
      this.floorAlpha = to
      this.applyFloorAlpha()
      this.requestRender()
      return
    }
    this.floorTween = { from: this.floorAlpha, to, start: performance.now(), duration }
    this.requestRender()
  }

  private stepFloorFade(now: number): boolean {
    if (!this.floorTween) return false
    const { from, to, start, duration } = this.floorTween
    const t = Math.min(1, (now - start) / duration)
    this.floorAlpha = from + (to - from) * designEase(t)
    this.applyFloorAlpha()
    if (t >= 1) this.floorTween = null
    return this.floorTween !== null
  }

  /** Register a floor-dressing material for the morph fade. `base` is its
   * dressed opacity; shader materials fade through a uOpacity uniform.
   *
   * LAYERING INVARIANT: the floor may only be transparent WHILE the fade runs. A permanently
   * transparent slab renders in the transparent pass — i.e. after the opaque
   * ribbons/arrowheads (which don't write depth) and before/after its own
   * ground blob purely by sort luck — so it paints over the connection lines
   * and lets the radial ground shadow splash a huge circle across the board.
   * At rest the slab is opaque and depth-writing again, and every floor mesh
   * carries renderOrder −10 so the board always draws first in its pass. */
  private regFloorFade(mat: THREE.Material, base = 1, uniform?: THREE.IUniform<number>): void {
    this.floorFade.push({ mat, base, uniform, baseTransparent: mat.transparent, baseDepthWrite: mat.depthWrite })
  }

  private applyFloorAlpha(): void {
    const fading = this.floorAlpha < 1
    for (const f of this.floorFade) {
      if (f.uniform) f.uniform.value = f.base * this.floorAlpha
      else (f.mat as THREE.MeshBasicMaterial).opacity = f.base * this.floorAlpha
      f.mat.transparent = f.baseTransparent || fading
      f.mat.depthWrite = f.baseDepthWrite && !fading
    }
  }

  // ── scene building ─────────────────────────────────────────────────────────

  private contentBounds(): { cx: number; cz: number; width: number; height: number } {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const eat = (r: Rect) => {
      minX = Math.min(minX, r.x)
      minY = Math.min(minY, r.y)
      maxX = Math.max(maxX, r.x + r.w)
      maxY = Math.max(maxY, r.y + r.h)
    }
    for (const o of this.data.objects) eat({ x: o.position.x, y: o.position.y, w: o.size.width, h: o.size.height })
    for (const g of this.data.groups) eat(this.groupRect(g))
    if (!isFinite(minX)) {
      minX = 0
      minY = 0
      maxX = 800
      maxY = 500
    }
    return { cx: (minX + maxX) / 2, cz: (minY + maxY) / 2, width: maxX - minX, height: maxY - minY }
  }

  /** The object ids of `data.objects`, cached per array. */
  private objectIdsOnScene(): Set<string> {
    if (this.objectIdsOf?.objects !== this.data.objects) {
      this.objectIdsOf = { objects: this.data.objects, ids: new Set(this.data.objects.map((o) => o.id)) }
    }
    return this.objectIdsOf.ids
  }

  /** The group's platform: groupPlatform.ts, the 2D computeGroupBounds contract. */
  private groupRect(g: Group): Rect {
    return groupPlatformRect(g, this.data.groups, this.data.objects, this.objectIdsOnScene())
  }

  private objectRect(o: C4Object): Rect {
    const rect: Rect = { x: o.position.x, y: o.position.y, w: o.size.width, h: o.size.height }
    // C4 person figure: connections and anchors land on it (connectionPath).
    if (this.isPersonActor(o)) rect.shape = 'person'
    return rect
  }

  /** An actor drawn as the C4 person figure (skin `renderStyle.actorShape`). */
  private isPersonActor(o: C4Object): boolean {
    return o.type === 'actor' && this.skin?.renderStyle.actorShape === 'person'
  }

  private captureSmartGuideCandidates(
    excludedObjectIds: Set<string>,
    excludedGroupIds = new Set<string>(),
  ): void {
    const candidates: GuideRect[] = []
    for (const object of this.data.objects) {
      if (excludedObjectIds.has(object.id) || this.objectTagPerspective(object).hidden) continue
      const rect = this.objectRect(object)
      candidates.push({ id: object.id, x: rect.x, y: rect.y, width: rect.w, height: rect.h })
    }
    for (const group of this.data.groups) {
      if (
        excludedGroupIds.has(group.id) ||
        group.objectIds.some((id) => excludedObjectIds.has(id))
      ) continue
      const rect = this.groupRect(group)
      candidates.push({ id: group.id, x: rect.x, y: rect.y, width: rect.w, height: rect.h })
    }
    this.smartGuideCandidates = candidates
    this.smartGuides = []
    this.smartGuideSnap = { x: false, y: false }
    this.clearSmartGuideVisuals()
    if (import.meta.env.DEV) {
      delete this.canvas.dataset.smartGuidesCurrent
      delete this.canvas.dataset.smartGuidesLast
    }
  }

  private smartGuideToleranceWorld(): number {
    const size = this.renderer.getSize(this._lodSize)
    const viewport = viewportForPose(
      this.rig.getPose(),
      { width: Math.max(1, size.x), height: Math.max(1, size.y) },
    )
    return 6 / Math.max(viewport.scale, 0.01)
  }

  private updateSmartGuides(moving: GuideRect): { dx: number; dy: number } {
    const result = calculateSmartGuides(moving, this.smartGuideCandidates, this.smartGuideToleranceWorld())
    this.smartGuides = result.guides
    this.smartGuideSnap = { x: result.snappedX, y: result.snappedY }
    if (import.meta.env.DEV) {
      const probe = JSON.stringify({ guides: result.guides, snapped: this.smartGuideSnap })
      this.canvas.dataset.smartGuidesCurrent = probe
      if (result.guides.length > 0) this.canvas.dataset.smartGuidesLast = probe
    }
    this.renderSmartGuideVisuals()
    return { dx: result.dx, dy: result.dy }
  }

  private clearSmartGuideVisuals(): void {
    for (const text of this.smartGuideTexts) {
      text.removeFromParent()
      text.dispose()
    }
    this.smartGuideTexts = []
    for (const child of [...this.smartGuideLayer.children]) {
      child.traverse((object) => {
        const renderable = object as THREE.Mesh | THREE.Line
        renderable.geometry?.dispose()
        const material = renderable.material
        if (Array.isArray(material)) material.forEach((entry) => entry.dispose())
        else material?.dispose()
      })
      child.removeFromParent()
    }
  }

  private clearSmartGuides(resetCandidates = false): void {
    this.clearSmartGuideVisuals()
    this.smartGuides = []
    this.smartGuideSnap = { x: false, y: false }
    if (import.meta.env.DEV) delete this.canvas.dataset.smartGuidesCurrent
    if (resetCandidates) this.smartGuideCandidates = []
  }

  private renderSmartGuideVisuals(): void {
    this.clearSmartGuideVisuals()
    if (!this.skin || this.smartGuides.length === 0) {
      this.requestRender()
      return
    }
    const scale = Math.max(0.01, 6 / this.smartGuideToleranceWorld())
    const extension = 8 / scale
    const cap = 5 / scale
    let lift = CAMERA_PRESETS[this.preset].plat + CAMERA_PRESETS[this.preset].depth + SELECTED_LIFT + 2
    for (const unit of this.nodeGroups.values()) lift = Math.max(lift, (unit.userData.topY ?? 0) + 2)
    const color = this.skin.selection.stroke
    const addLine = (points: Array<[number, number]>) => {
      const geometry = new THREE.BufferGeometry().setFromPoints(
        points.map(([x, z]) => new THREE.Vector3(x, lift, z)),
      )
      const material = new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false,
      })
      const line = new THREE.Line(geometry, material)
      line.renderOrder = 2000
      this.smartGuideLayer.add(line)
    }

    for (const guide of this.smartGuides) {
      if (guide.kind === 'alignment') {
        addLine(guide.axis === 'x'
          ? [[guide.value, guide.from - extension], [guide.value, guide.to + extension]]
          : [[guide.from - extension, guide.value], [guide.to + extension, guide.value]])
        continue
      }

      if (guide.axis === 'x') {
        addLine([[guide.start, guide.cross], [guide.end, guide.cross]])
        addLine([[guide.start, guide.cross - cap], [guide.start, guide.cross + cap]])
        addLine([[guide.end, guide.cross - cap], [guide.end, guide.cross + cap]])
      } else {
        addLine([[guide.cross, guide.start], [guide.cross, guide.end]])
        addLine([[guide.cross - cap, guide.start], [guide.cross + cap, guide.start]])
        addLine([[guide.cross - cap, guide.end], [guide.cross + cap, guide.end]])
      }

      const label = String(Math.round(guide.distance))
      const x = guide.axis === 'x' ? (guide.start + guide.end) / 2 : guide.cross + 10 / scale
      const z = guide.axis === 'x' ? guide.cross - 9 / scale : (guide.start + guide.end) / 2
      const labelWidth = (label.length * 6 + 8) / scale
      const labelHeight = 14 / scale
      const bgColor = colorAlpha(this.skin.connections.labelBg)
      const bg = new THREE.Mesh(
        new THREE.PlaneGeometry(labelWidth, labelHeight),
        new THREE.MeshBasicMaterial({
          color: bgColor.color,
          transparent: bgColor.alpha < 1,
          opacity: bgColor.alpha,
          depthTest: false,
          depthWrite: false,
        }),
      )
      bg.rotation.x = -Math.PI / 2
      bg.position.set(x, lift + 0.1, z)
      bg.renderOrder = 2001
      this.smartGuideLayer.add(bg)

      const text = this.addText({
        text: label,
        font: 'inter600',
        size: 10 / scale,
        color,
        anchorX: 'center',
        anchorY: 'middle',
      }, this.smartGuideTexts)
      text.position.set(x, lift + 0.2, z)
      text.renderOrder = 2002
      const textMaterial = text.material as THREE.Material
      textMaterial.depthTest = false
      textMaterial.depthWrite = false
      this.smartGuideLayer.add(text)
    }
    this.requestRender()
  }

  private dataSignature(): string {
    const parts: string[] = [
      this.preset,
      String(this.data.detailsOnHover),
      String(this.data.groups.length),
      // accent-bar inputs: active tab + sanitized Tag snapshot values/colors
      `bar:${this.bottomTab ?? ''}:${this.activeTagGroupId ?? ''}|${this.data.tags.map((t) => `${t.tagId}:${t.value}=${t.color}`).join(',')}`,
      `tagfx:${this.hoveredTagId ?? ''}:${this.focusedTagId ?? ''}:${this.pinnedTagIds.join(',')}:${[...this.hiddenTagIds].sort().join(',')}`,
      ...(['technology', 'status', 'teams'] as const).map((kind) => {
        const interaction = this.managedPerspectiveInteractions[kind]
        return `${kind}fx:${interaction.hoveredId ?? ''}:${interaction.focusedId ?? ''}:${interaction.pinnedIds.join(',')}:${[...interaction.hiddenIds].sort().join(',')}`
      }),
    ]
    for (const o of this.data.objects) {
      parts.push(
        `${o.id}|${o.size.width}x${o.size.height}|${o.name}|${objectShortDescription(o) ?? ''}|${o.type}|${o.scope}|${orderedTechnologyUsages(o.technologyUsages, o.technologyUsageOrder)
          .map((usage) => usage.snapshot.name)
          .join(',')}|${o.tagOrder.join(',')}|${o.status ?? ''}|${o.icon ?? ''}|${o.iconAssignment?.iconLightPath ?? ''}|${o.iconAssignment?.iconDarkPath ?? ''}|${this.selectedIds.has(o.id) ? 1 : 0}|${
          this.expandableIds.has(o.id) ? 1 : 0
        }`,
      )
    }
    for (const g of this.data.groups) {
      if (this.sky) parts.push(g.objectIds.join(','))
      parts.push(
        `${g.id}|${g.name}|${g.icon ?? ''}|${g.iconAssignment?.iconLightPath ?? ''}|${g.iconAssignment?.iconDarkPath ?? ''}|${g.borderColor ?? ''}|${g.fillTransparent ? 1 : 0}|${this.selectedIds.has(g.id) ? 1 : 0}`,
      )
    }
    return parts.join('\n')
  }

  private refreshTagFocusMembership(): void {
    const managed = this.activeManagedPerspective()
    const membership = managed
      ? resolveFacetFocusMembership(
        this.data.objects,
        this.data.connections,
        managed,
        this.managedPerspectiveInteractions[managed].focusedId,
      )
      : resolveTagFocusMembership(
        this.data.objects,
        this.data.connections,
        this.data.tags,
        this.bottomTab === 'tags' ? this.focusedTagId : null,
      )
    this.tagFocusResolved = membership.resolved
    this.tagFocusObjectIds = new Set(membership.matchingObjectIds)
    this.tagConnectedObjectIds = new Set(membership.connectedObjectIds)
  }

  private activeManagedPerspective(): ManagedPerspective | null {
    return this.bottomTab === 'technology' || this.bottomTab === 'status' || this.bottomTab === 'teams'
      ? this.bottomTab
      : null
  }

  private activeFocusedPerspectiveId(): string | null {
    const managed = this.activeManagedPerspective()
    if (managed) return this.managedPerspectiveInteractions[managed].focusedId
    return this.bottomTab === 'tags' ? this.focusedTagId : null
  }

  private objectTagPerspective(o: C4Object): { hidden: boolean; alpha: number } {
    const managed = this.activeManagedPerspective()
    const interaction = managed ? this.managedPerspectiveInteractions[managed] : null
    const hidden = managed && interaction
      ? resolveHiddenFacetState(o, managed, interaction.hiddenIds, interaction.hoveredId)
      : this.bottomTab === 'tags'
        ? resolveHiddenTagState(o, this.hiddenTagIds, this.hoveredTagId)
        : { hidden: false, temporarilyRevealed: false }
    if (hidden.hidden) return { hidden: true, alpha: 0 }
    let alpha = hidden.temporarilyRevealed ? 0.4 : 1
    if (this.activeFocusedPerspectiveId() && this.tagFocusResolved) {
      if (this.tagFocusObjectIds.has(o.id)) alpha *= 1
      else if (this.tagConnectedObjectIds.has(o.id)) alpha *= 0.4
      else alpha *= 0.15
    }
    return { hidden: false, alpha }
  }

  /** Dim one freshly-built object without mutating cache-owned theme assets. */
  private applyUnitOpacity(unit: THREE.Group, alpha: number): void {
    if (alpha >= 0.999) return
    unit.traverse((object) => {
      if ('fillOpacity' in object) {
        const text = object as THREE.Object3D & { fillOpacity: number }
        text.fillOpacity = (text.fillOpacity ?? 1) * alpha
        return
      }
      const mesh = object as THREE.Mesh
      if (object.userData.sharedAsset && mesh.material) {
        mesh.material = Array.isArray(mesh.material)
          ? mesh.material.map((material) => material.clone())
          : mesh.material.clone()
        object.userData.tagPerspectiveMaterialClone = true
      }
      const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
      for (const material of materials) {
        if (material instanceof THREE.ShaderMaterial && material.uniforms.uOpacity) {
          const uniform = material.uniforms.uOpacity as THREE.IUniform<number>
          uniform.value *= alpha
          material.transparent = true
          material.depthWrite = false
        } else if ('opacity' in material) {
          material.transparent = true
          material.opacity *= alpha
          material.depthWrite = false
        }
      }
    })
  }

  /** Hover glow, latest-pin outline and ordered pin labels for the 3D board. */
  private addTagPerspectiveDecorations(unit: THREE.Group, o: C4Object): void {
    const managed = this.activeManagedPerspective()
    if (this.bottomTab !== 'tags' && !managed) return
    const skin = this.skin!
    const managedInteraction = managed ? this.managedPerspectiveInteractions[managed] : null
    const hoveredTag = this.bottomTab === 'tags' && this.hoveredTagId && o.tagAssignments?.[this.hoveredTagId]
      ? this.data.tags.find((tag) => tag.tagId === this.hoveredTagId) ?? null
      : null
    const hoveredFacet = managed && managedInteraction?.hoveredId
      ? objectFacetValues(o, managed).find((value) => value.id === managedInteraction.hoveredId) ?? null
      : null
    const pinnedTag = resolvePinnedTagPresentation(o, this.data.tags, this.pinnedTagIds)
    const pinnedFacet = managed && managedInteraction
      ? resolvePinnedFacetPresentation(o, managed, managedInteraction.pinnedIds)
      : null
    const outlineId = hoveredTag?.tagId ?? hoveredFacet?.id ?? pinnedFacet?.outline?.id ?? pinnedTag.outline?.tagId ?? null
    const outlineLabel = hoveredTag?.value ?? hoveredFacet?.label ?? pinnedFacet?.outline?.label ?? pinnedTag.outline?.value ?? ''
    const outlineColor = hoveredTag
      ? resolveTagColor(hoveredTag.tagId, this.data.tags, skin) ?? hoveredTag.color
      : managed ? resolveFacetColor(managed, { id: outlineId ?? outlineLabel, label: outlineLabel }, skin) : pinnedTag.outline
        ? resolveTagColor(pinnedTag.outline.tagId, this.data.tags, skin) ?? pinnedTag.outline.color
        : null
    if (outlineId && outlineColor) {
      const ca = colorAlpha(outlineColor)
      const y = (unit.userData.topY as number | undefined ?? 0) + 0.75
      const points: THREE.Vector3[] = []
      if (o.type === 'store') {
        const cx = o.size.width / 2
        const cz = o.size.height / 2
        const padR = padRadius(o) + 4
        const segments = 48
        for (let index = 0; index < segments; index += 1) {
          const angle = (index / segments) * Math.PI * 2
          points.push(new THREE.Vector3(cx + Math.cos(angle) * padR, y, cz + Math.sin(angle) * padR))
        }
      } else {
        points.push(
          new THREE.Vector3(-3, y, -3),
          new THREE.Vector3(o.size.width + 3, y, -3),
          new THREE.Vector3(o.size.width + 3, y, o.size.height + 3),
          new THREE.Vector3(-3, y, o.size.height + 3),
        )
      }
      const material = hoveredTag || hoveredFacet
        ? new THREE.LineBasicMaterial({ color: ca.color, transparent: true, opacity: 0.9, depthWrite: false })
        : new THREE.LineDashedMaterial({ color: ca.color, transparent: true, opacity: 0.9, dashSize: 5, gapSize: 4, depthWrite: false })
      const outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points), material)
      if (!hoveredTag && !hoveredFacet) outline.computeLineDistances()
      outline.userData.tagPerspectiveOutline = outlineId
      unit.add(outline)
    }

    const labels = managed
      ? (pinnedFacet?.labels ?? []).map((value) => ({ id: value.id, color: resolveFacetColor(managed, value, skin), text: value.label }))
      : pinnedTag.labels.map((tag) => ({ id: tag.tagId, color: resolveTagColor(tag.tagId, this.data.tags, skin) ?? tag.color, text: tag.value }))
    const overflowCount = managed ? pinnedFacet?.overflowCount ?? 0 : pinnedTag.overflowCount
    if (overflowCount > 0 && labels.length > 0) {
      labels.push({ ...labels[labels.length - 1], text: `+${overflowCount}` })
    }
    let x = 7
    const z = Math.max(5, o.size.height - 21)
    const y = (unit.userData.topY as number | undefined ?? 0) + 0.9
    for (const { id, color, text } of labels) {
      const shown = text.length > 12 ? `${text.slice(0, 11)}…` : text
      const bg = mixColors(skin.connections.labelBg, color, 0.18)
      const width = Math.min(78, approxTextWidth(shown, 9) + 14)
      if (x + width > o.size.width - 5) break
      const plate = this.shapes.plate(width, 15, this.shapes.radius(5), this.surface('tagPlate', bg, { depthWrite: false }))
      plate.userData.tagPerspectiveLabel = id
      plate.userData.lod = LOD_SECONDARY
      plate.position.set(x, y, z)
      unit.add(plate)
      const label = this.addText({
        text: shown,
        font: 'inter600',
        size: 9,
        color: readableOn(bg, '#1E1D1B', '#FFFFFF'),
        anchorX: 'center',
        anchorY: 'middle',
      })
      label.userData.lod = LOD_SECONDARY
      label.position.set(x + width / 2, y + 0.1, z + 7.5)
      unit.add(label)
      x += width + 4
    }
  }

  /** Full rebuild when structure/content changed; cheap position sync + ribbon
   * refresh when only placement moved (the drag path). */
  /** Apply several setters with ONE rebuild at the end. Every setter that
   * would rebuild (or rebuild connections) inside `fn` only marks the scene
   * dirty. The mount path configures skin, theme, decor, tag state and data
   * back to back; unbatched, each of those rebuilt the floor + background
   * world from scratch on the 3D entry task (enter3d import.then measured
   * 114-123 ms as one task, view3d quality loop 2026-10-08). */
  batch(fn: () => void): void {
    this.batchDepth++
    try {
      fn()
    } finally {
      this.batchDepth--
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false
        this.rebuild()
      }
    }
  }

  private rebuild(): void {
    if (this.contextLost) return
    if (this.batchDepth > 0) {
      this.batchDirty = true
      return
    }
    if (!this.skin || !this.palette) return
    this.clearPlacementPreview()
    const sig = this.dataSignature()
    const hub = this.sky ? hubOf(this.data.objects.map((o) => o.id), this.data.connections) : null
    if (sig === this.buildSignature && hub === this.skyHub) {
      // positions only — move node/group transforms, rebuild connections + floor stays
      for (const o of this.data.objects) {
        const g = this.nodeGroups.get(o.id)
        if (g) g.position.set(o.position.x, g.position.y, o.position.y)
        if (g) this.sky?.move(o.id, o.position.x, g.userData.baseY ?? 0, o.position.y)
      }
      for (const grp of this.data.groups) {
        const plate = this.groupPlates.get(grp.id)
        if (plate) {
          const r = this.groupRect(grp)
          const built = plate.userData.rect as Rect | undefined
          if (built && (built.w !== r.w || built.h !== r.h)) {
            // a member drag changed the derived bounds — re-hug the platform
            // (plates are cheap: 2 shapes + label; cards/floor stay untouched)
            this.disposeUnit(plate)
            this.groupPlates.delete(grp.id)
            this.buildPlatform(grp, this.platformLift)
          } else {
            plate.position.set(r.x, plate.position.y, r.y)
            // same geometry, new origin: keep the built-rect record current
            // (a same-size platform drag left it at the pre-drag origin, so
            // groupInfo().builtRect disagreed with rect — e2e "group
            // platforms" failed whenever the per-member snap kept the size)
            plate.userData.rect = { ...r }
          }
        }
      }
      this.buildConnections()
      this.scheduleDecorRefresh(true)
      this.requestRender()
      return
    }
    this.buildSignature = sig
    // This build already includes the latest pack, even if setData arrived
    // between a menu click and its deferred refresh.
    if (this.decorRebuildRaf !== null) cancelAnimationFrame(this.decorRebuildRaf)
    this.decorRebuildRaf = null
    const tBuild = performance.now()
    this.clearRoot()
    this.slabGeoUsed.clear()
    this.refreshTagFocusMembership()

    const memberOf = new Map<string, Group>()
    for (const g of this.data.groups) for (const id of g.objectIds) memberOf.set(id, g)

    const tFloor = performance.now()
    this.placeStoreTags()
    this.skyHub = hub
    this.buildFloor()
    const floorMs = performance.now() - tFloor
    for (const g of this.data.groups) this.buildPlatform(g, this.platformLift)
    this.cardTextRects.clear()
    for (const o of this.data.objects) {
      const perspective = this.objectTagPerspective(o)
      if (perspective.hidden) continue
      const grp = memberOf.get(o.id)
      const baseY = grp ? this.platformLift : 0
      const unit = o.type === 'store' ? this.buildStandee(o, baseY) : this.buildCard(o, baseY, this.cardDepth(o))
      this.addTagPerspectiveDecorations(unit, o)
      this.applyUnitOpacity(unit, perspective.alpha)
      unit.position.set(o.position.x, 0, o.position.y)
      unit.userData.baseY = baseY
      this.nodeGroups.set(o.id, unit)
      this.root.add(unit)
    }
    this.connLayer = new THREE.Group()
    this.root.add(this.connLayer)
    // inline: buildDecor below keeps its props off the PLACED label plates
    this.buildConnections('inline')
    this.composeSky()
    this.buildConnProgramWarmers()
    const tDecor = performance.now()
    this.buildDecor()
    const decorMs = performance.now() - tDecor
    // slab sizes this build no longer uses (a resized card, a theme flip)
    for (const [key, geo] of this.slabGeoCache) {
      if (this.slabGeoUsed.has(key)) continue
      geo.dispose()
      this.slabGeoCache.delete(key)
    }
    if (this.litRig) {
      const lighting = this.lighting3d
      const bb = this.contentBounds()
      if (this.sky) {
        this.sky.fitShadow(this.litRig, true)
      } else if (lighting) {
        const dusk = this.homeWorld === 'city'
        const tuned = dusk && this.palette ? cityLighting(lighting, this.palette, !this.style.cityLight) : lighting
        this.litRig = mountLightRig(this.scene, this.litRig, tuned)
        this.scene.environmentIntensity = (lighting.ibl?.intensity ?? 0.35) * (dusk ? 0.42 : 1)
        this.litRig.sun.shadow.radius = dusk ? 4 : 2
        this.fitSunShadow(bb)
      }
    }
    this.frameWorld()
    this.updateNodeLod() // apply the projected-size LOD to the freshly built nodes
    this.buildTimings = {
      totalMs: performance.now() - tBuild,
      floorMs,
      decorMs,
      builds: this.buildTimings.builds + 1,
      firstFrameMs: 0,
      compileMs: 0,
      postFirstMs: 0,
      postFirstShadowMs: 0,
      postFirstBuild: -1,
      postFirstComposed: false,
    }
    // every build measures its OWN first presented frame (with or without
    // the post stack) — never the previous build's number
    this.armFirstFrameProbe()
    this.firstFramePending = true
    this.scheduleCompile()
    this.requestRender()
  }

  /** Each world has its own opening shot and lens: one that replaces the
   * other while the view is open takes the camera along. From theme to theme
   * inside the sky, the camera stays where the user left it. */
  private frameWorld(): void {
    const sky = this.sky !== null, changed = this.framedSky !== null && this.framedSky !== sky
    this.framedSky = sky
    const leaving = this.floorTween ? this.floorTween.to === 0 : this.floorAlpha === 0
    if (changed && !this.enterPending && !this.showcase && !leaving) this.resetCamera()
  }

  private pixelsPerWorld(pose: { distance: number; fov: number }): number {
    const vh = this.renderer.getSize(this._lodSize).y
    return vh / (2 * pose.distance * Math.tan((pose.fov / 2) * (Math.PI / 180)))
  }

  private updateDecorLod(pxPerWorld: number): void {
    // Hide props that would project under ~5 screen pixels.
    if (!this.decorBuild) return
    const visible = !this.decorWarming && pxPerWorld >= 0.35
    if (this.decorBuild.group.visible !== visible) {
      this.decorBuild.group.visible = visible
      this.shadowsDirty = true
    }
  }

  /** Refit identity rows and hide optional details. Recomputed only when the
   * camera SETTLES (frameTick edge) or after a build/resize, never per frame, so
   * it changes visibility and title transforms without re-laying out glyphs. */
  private updateNodeLod(): void {
    if (this.nodeGroups.size === 0) return
    const pose = this.rig.getPose()
    const pxPerWorld = this.pixelsPerWorld(pose)
    this.updateDecorLod(pxPerWorld)
    // Keep the original typeface and symbols. Make use of the empty rows
    // when zoomed out, including for the smaller cards in the far row.
    const projectedUnit = this.connLabelCapPx(pose) / (CONN_LABEL_SIZE_LIT * INTER_CAP_EM)
    let changed = false
    let casterToggled = false
    for (const unit of this.nodeGroups.values()) {
      const size = (unit.userData.lodSize as number | undefined) ?? 200
      const projW = size * pxPerWorld
      const stage = this.data.detailsOnHover ? 0 : roofStage(INTER_CAP_EM * projectedUnit, DESCRIPTION_SIZE, projW)
      const showSecondary = projW >= this.lodSecondaryPx
      const details = !this.data.detailsOnHover && showSecondary && SUB_SIZE * INTER_CAP_EM * projectedUnit >= 5
      const showPrimary = projW >= this.lodPrimaryPx
      for (const child of unit.children) {
        const tier = child.userData.lod as number | undefined
        if (tier === undefined) continue
        const spots: RoofSpots | undefined = child.userData.roofSpots
        if (spots) {
          const spot = spots[stage]
          if (spot && layOnRoof(child, spot)) changed = true
          if (child.visible !== !!spot) {
            child.visible = !!spot
            changed = true
          }
          continue
        }
        const space: TitleSpace | undefined = child.userData.titleSpace
        const badge = child.userData.badgeLayout
        const essential = space || child.userData.storeTag || badge || child.userData.cardContentRole === 'title'
        const want = tier === LOD_SECONDARY
          ? (child.userData.cardContentRole ? details : showSecondary)
          : showPrimary || !!essential
        if (badge && want) {
          const scale = details ? 1 : badge.compactScale
          if (child.scale.x !== scale) {
            const text = child.userData.cardContentRole === 'typeBadgeText'
            child.scale.setScalar(scale)
            child.position.x = badge.cx - (text ? 0 : badge.width * scale / 2)
            child.position.z = badge.bottom - (text ? PILL_H / 2 - .5 : PILL_H) * scale
            changed = true
          }
        }
        if (space && want) {
          const { sx, sy, center } = titleTransform(space, projectedUnit, details)
          if (Math.abs(sx - child.scale.x) + Math.abs(sy - child.scale.y) > .002 || child.position.z !== center) {
            child.scale.set(sx, sy, 1)
            child.position.z = center
            changed = true
          }
        }
        if (child.visible !== want) {
          child.visible = want
          changed = true
          if (!casterToggled) child.traverse((c) => (casterToggled ||= c.castShadow))
        }
      }
    }
    if (this.applyConnLabelScale()) changed = true
    // …and what each shows there: a crowded label comes back whole (or
    // longer) when another framing gives it room. Not mid-glide: the
    // wheel calls this on every event while the dolly is still easing, and
    // the glide's own settle edge comes back here once it lands.
    if (!this.rig.isAnimating() && this.resolveConnLabelVisibility()) changed = true
    // The LOD tiers are text and flat chips, the connection labels are
    // plates — none of them casts a shadow, so a settle that only re-tiers
    // them is a CAMERA frame. requestRender() marked the cached shadow map
    // dirty on every camera settle (and after benchFrames), so the frame
    // after a settle re-rendered every caster for a pure camera move — a
    // candidate for the loop4-r3-dpr2 first-orbit 35.6 ms hitch, which did
    // NOT reproduce in three later DPR 2 runs (loop4-r3-scene-a/b/c: 0
    // hitches), so it is removed as a cost, not claimed as the cause. A tier
    // that does carry a caster still re-renders it.
    if (casterToggled) this.shadowsDirty = true
    if (changed) this.requestCameraRender()
    this.replantSky()
  }

  /** A material leaving the scene is RETIRED, not disposed: three destroys a
   * program the moment its last material is disposed, so disposing the old
   * build before the new one acquired its programs threw away every program
   * the new build was about to ask for again — the full rebuild of a decor
   * pick re-created and re-linked them (`compileSceneFor` + the first-frame
   * `|depth` shadow variant in `postFirstNewPrograms`, view3d-quality
   * 2026-10-08). Retired materials are disposed after the next presented
   * frame, by which time the new build holds every program it needs. */
  private retiredMaterials = new Set<THREE.Material>()

  private retire(mat: THREE.Material | THREE.Material[] | undefined | null): void {
    if (Array.isArray(mat)) for (const m of mat) this.retiredMaterials.add(m)
    else if (mat) this.retiredMaterials.add(mat)
  }

  private flushRetiredMaterials(): void {
    if (this.retiredMaterials.size === 0) return
    for (const m of this.retiredMaterials) m.dispose()
    this.retiredMaterials.clear()
  }

  /** An abbreviated label keeps its full plate outside the scene graph. */
  private releaseDetachedPlates(): void {
    for (const s of this.connLabelScalers) if (s.plate.geometry !== s.fullGeo) s.fullGeo.dispose()
    this.connLabelScalers = []
  }

  private clearRoot(): void {
    this.clearDecor()
    this.root.traverse((obj) => {
      if (obj.userData.sharedAsset) {
        // Geometry stays cache-owned. A dimmed instance may own a lightweight
        // material clone so changing its opacity never affects sibling assets.
        if (obj.userData.tagPerspectiveMaterialClone) this.retire((obj as THREE.Mesh).material)
        return
      }
      const mesh = obj as THREE.Mesh
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) (mesh as THREE.InstancedMesh).dispose()
      // `sharedGeometry`: cache-owned buffers (slab / city caches), but the
      // material is this build's own
      if (mesh.geometry && !obj.userData.sharedGeometry) mesh.geometry.dispose()
      this.retire(mesh.material as THREE.Material | THREE.Material[] | undefined)
    })
    this.backgroundMaterials.clear()
    this.workbenchTools = null
    this.boardBox = null
    this.focusBox = null
    this.refreshFloor = false
    this.skyLayoutDirty = false
    this.cables.clear()
    this.cityHolder = null
    this.billboards = []
    this.floorTextured = false
    for (const t of this.texts) t.dispose()
    this.texts = []
    for (const t of this.connTexts) t.dispose()
    this.connTexts = []
    this.root.clear()
    this.nodeGroups.clear()
    this.groupPlates.clear()
    this.pickables = []
    this.floorFade = []
    this.motionUnits = []
    this.hasAmbientMotion = false
    this.advanceTraffic = undefined
    this.voxelScatter = null
    this.voxelAnimations.clear()
    this.hoveredVoxelId = null
    this.flowUnits = []
    this.sceneryMotion = undefined
    this.floorGridToggle = null
    this.litFloorGrid = null

  }

  /** Dispose ONE built unit (a platform plate) without touching the rest of
   * the scene — clearRoot's bookkeeping (pickables, texts, geo/mat) scoped to
   * the unit's subtree. Platforms never register floorFade/motion/flow. */
  private disposeUnit(unit: THREE.Group): void {
    const members = new Set<THREE.Object3D>()
    unit.traverse((o) => members.add(o))
    this.pickables = this.pickables.filter((p) => !members.has(p))
    const kept: Text[] = []
    for (const t of this.texts) {
      if (members.has(t)) t.dispose()
      else kept.push(t)
    }
    this.texts = kept
    unit.traverse((obj) => {
      if (obj.userData.sharedAsset) {
        if (obj.userData.tagPerspectiveMaterialClone) {
          const material = (obj as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined
          if (Array.isArray(material)) material.forEach((entry) => entry.dispose())
          else material?.dispose()
        }
        return
      }
      const mesh = obj as THREE.Mesh
      if (mesh.geometry && !obj.userData.sharedGeometry) mesh.geometry.dispose()
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
      else if (mat) mat.dispose()
    })
    this.root.remove(unit)
  }

  // ── materials & shapes ─────────────────────────────────────────────────────

  /** Materials stay per-instance. Focus, selection and floor fading can
   * change one mesh's opacity independently of its neighbours. */
  private surface(
    role: SurfaceRole,
    css: string,
    opts: { side?: THREE.Side; depthWrite?: boolean } = {},
  ): THREE.Material {
    const lighting = this.renderProfile === 'lit' ? this.lighting3d : null
    if (lighting) return litSurface(role, css, opts, lighting)
    return unlit(css, opts)
  }

  /** Extruded slab in world frame: base y=0, top y=depth (top-left origin). */
  private slab(
    w: number,
    h: number,
    r: number,
    depth: number,
    capMaterial: THREE.Material,
    sideMaterial: THREE.Material,
    /** Extrude this outline instead of the rounded rect (the person figure);
     * `key` identifies it in the lit geometry cache. */
    outline?: { key: string; build: () => THREE.Shape },
  ): THREE.Mesh {
    const shapeOf = () => (outline ? outline.build() : this.shapes.outline(w, h, r))
    if (this.renderProfile === 'lit') {
      // cached by every input the geometry depends on (boardShape reads the
      // theme's pixel-snap); the mesh is marked so teardown keeps the buffers
      const snap = this.shapes.pixelSnap != null ? this.shapes.pixelStep(w, h) : -1
      const key = `${w}|${h}|${r}|${depth}|${snap}${outline ? `|${outline.key}` : ''}`
      this.slabGeoUsed.add(key)
      const hit = this.slabGeoCache.get(key)
      if (hit) {
        const mesh = new THREE.Mesh(hit, [capMaterial, sideMaterial])
        mesh.userData.sharedGeometry = true
        return mesh
      }
      // Ceramic read: a small bevel catches the key light along every edge.
      // bevelOffset pulls the core in by the bevel size so the FOOTPRINT stays
      // exactly w×h — layouts, labels and pixel probes keep their geometry.
      const bevel = Math.min(1.8, depth * 0.35)
      // Porcelain needs a genuinely smooth roundover: 24 arc segments per
      // corner + 4 bevel rings keep the silhouette curve and the bevel
      // shading band clean at close-up zoom (8/2 reads faceted).
      // Cost is vertices only, zero extra draw calls.
      const raw = new THREE.ExtrudeGeometry(shapeOf(), {
        depth,
        curveSegments: 24,
        bevelEnabled: true,
        bevelThickness: bevel,
        bevelSize: bevel,
        bevelOffset: -bevel,
        bevelSegments: 4,
      })
      // Extrude bevels grow BOTH ends (z ∈ [-bevel, depth+bevel]) — slide the
      // geometry so the CAP tops out exactly at `depth`: the content layer at
      // depth+0.15/0.3 keeps its layering, and the lip pokes harmlessly into
      // whatever the slab stands on.
      raw.translate(0, 0, -bevel)
      const geo = toCreasedNormals(raw, (50 * Math.PI) / 180)
      raw.dispose()
      geo.rotateX(-Math.PI / 2)
      this.slabGeoCache.set(key, geo)
      const mesh = new THREE.Mesh(geo, [capMaterial, sideMaterial])
      mesh.userData.sharedGeometry = true
      return mesh
    }
    const geo = new THREE.ExtrudeGeometry(shapeOf(), {
      depth,
      bevelEnabled: false,
      curveSegments: 8,
    })
    geo.rotateX(-Math.PI / 2)
    return new THREE.Mesh(geo, [capMaterial, sideMaterial])
  }

  private addText(spec: Parameters<typeof makeText>[0], bucket: Text[] = this.texts): Text {
    const t = makeText(spec, () => this.requestRender())
    bucket.push(t)
    return t
  }

  // ── scene decoration ───────────────────────────────────────────────────────

  /** (Re)build the decoration layer from the pure placement engine. Runs at
   * the END of a full rebuild (connection routes must exist for the
   * near-connection affinity) and via the debounced fast-path refresh. */
  /** Fit the sun's shadow camera to the content bounds AND the decor layer.
   * Runs from the full rebuild (after the rig retune) and after every
   * decor-only build (settle / refresh), whose props may stand elsewhere on
   * the desk band — see `fitShadowCamera`'s `cover`. */
  private fitSunShadow(bb = this.contentBounds()): void {
    const lighting = this.lighting3d
    if (!this.litRig || !lighting) return
    if (this.sky) return // the whole board is in its map already
    const dusk = this.homeWorld === 'city'
    let cover: THREE.Box3 | null = null
    const group = this.decorBuild?.group
    if (group) {
      group.updateWorldMatrix(true, true)
      cover = new THREE.Box3().setFromObject(group)
    }
    fitShadowCamera(
      this.litRig,
      { x: bb.cx - bb.width / 2, y: bb.cz - bb.height / 2, width: bb.width, height: bb.height },
      {
        enabled: this.renderProfile === 'lit' && lighting.shadows?.enabled !== false,
        mapSize: lighting.shadows?.mapSize,
        intensity: dusk && !this.palette?.nightStone ? 0.91 : lighting.shadows?.opacity,
        cover,
      },
    )
  }

  private clearDecor(): void {
    const build = this.decorBuild
    if (!build) return
    if (this.deckDrag) this.releaseDeck(true)
    this.decorBuild = null
    this.decorWarming = null
    this.tabletop.clear()
    this.root.remove(build.group)
    const old = new Set(build.materials)
    this.floorFade = this.floorFade.filter((f) => !old.has(f.mat))
    disposeDecorBuild(build, (materials) => this.retire(materials))
  }

  private tableLayout(): TableLayout | null {
    const board = this.boardBox
    if (!board) return null
    const obstacles: Rect[] = []
    for (const o of this.data.objects) {
      obstacles.push(this.objectRect(o))
      const tag = this.storeTagLocal.get(o.id)
      if (tag) obstacles.push({ ...tag, x: tag.x + o.position.x, y: tag.y + o.position.y })
    }
    return {
      board, inset: this.decorInset, lamp: this.lampFoot,
      deskBand: this.bgWorldBuilt === 'city' ? CITY_HOLE_APRON : undefined,
      groups: this.data.groups.map(g => this.groupRect(g)),
      obstacles: [...obstacles, ...this.connLabelBoxes],
      lines: [...this.connLines.values()],
    }
  }

  /** "None": nothing stands on the board but the diagram. */
  private get bareBoard(): boolean {
    return this.sceneDecor?.packId === EMPTY_BOARD
  }

  /** The props to place around the diagram. The greenery of a district is not
   * one of them: it is the theme's own parks (skyPlanting). */
  private get propPack() {
    const pack = getDecorPack(this.sceneDecor?.packId)
    return pack?.id === 'greenery' && this.wearsDistrict ? null : pack
  }

  /** How thickly a district plants its parks: as the theme does by default,
   * as the user asks for with the greenery, not at all beside other props. */
  private skyPlanting() {
    const { packId, density = 'normal' } = this.sceneDecor ?? {}
    const parks = !packId ? 1 : packId === 'greenery' ? { sparse: 0.45, normal: 1, rich: 1.8 }[density] : 0
    return { parks, bare: this.bareBoard, seed: this.sceneDecor?.seed ?? 1965 }
  }

  /** Props see the sky as a void: there is no desk beside the board. */
  private decorWorld(): 'workbench' | 'city' | 'studio' | 'void' {
    const world = this.backgroundWorld()
    return world === 'sky' ? 'void' : world
  }

  private refreshDecor(reason = 'decor-refresh'): void {
    this.timedTask(reason, () => {
      this.buildDecor()
      // Link just the new props and their shadow programs off the render
      // path. The previous pack may finish after a newer one replaced it.
      const build = this.decorBuild
      if (build && !this.compiling && !this.contextLost) {
        const show = () => {
          if (this.disposed || this.decorBuild !== build) return
          this.decorWarming = null
          this.updateDecorLod(this.pixelsPerWorld(this.rig.getPose()))
          this.requestRender()
        }
        this.decorWarming = this.compileSceneFor(this.post, false, build.group).then(show, show)
      }
      this.updateDecorLod(this.pixelsPerWorld(this.rig.getPose()))
    })
    this.requestRender()
  }

  private buildDecor(): void {
    this.clearDecor()
    const decor = this.sceneDecor
    const pack = this.propPack
    // The pack owns the space around the cutting mat while it is active.
    if (this.workbenchTools) this.workbenchTools.visible = !pack
    if (!decor || !pack) {
      this.decorAssetsKey = ''
      this.decorAssetsPending = null
      return
    }
    const lit = this.renderProfile === 'lit'
    const world = this.decorWorld()
    const bench = lit && world === 'workbench' && this.style.desk !== 'console'
    const archetypes = lit ? sceneArchetypes(pack, world, bench) : pack.archetypes
    const ids = assetsForProps(archetypes)
    const key = ids.join(',')
    if (key !== this.decorAssetsKey) {
      this.decorAssetsKey = key
      this.decorAssetsPending = null
      if (ids.some((id) => !decorAsset(id))) {
        // A switch can overtake a slow fetch. Only the current request may
        // settle the compile gate or refresh a provisional procedural prop.
        const loading = loadDecorAssets(ids)
        const pending = waitForModels(loading).then(() => {
          if (this.disposed || this.decorAssetsPending !== pending) return
          this.decorAssetsPending = null
          this.refreshDecor('decor-settle')
          // A full build may still be waiting for these models. A live
          // board keeps drawing throughout an independent pack change.
          if (this.compiling) this.scheduleCompile()
          return this.decorWarming ?? undefined
        })
        this.decorAssetsPending = pending
        void loading.then(() => {
          if (!this.disposed && this.decorAssetsKey === key && !this.decorAssetsPending && this.decorBuild) {
            this.scheduleDecorRefresh()
          }
        })
      }
    }
    if (this.decorAssetsPending) return
    const b = this.contentBounds()
    // desk level — in the city the desk props stand on the civic podium,
    // which fills the gap up to the slab's bottom (buildCityPodium)
    const deskLift =
      (this.boardBox?.deskY ?? -(CAMERA_PRESETS[this.preset].floorD + 16)) + 0.3 + (this.bgWorldBuilt === 'city' ? CITY_PODIUM_H : 0)
    const placementInput: PlacementInput = {
      // the default framing the desk showcase must read in (loop 3 r2: the
      // flag stood under the left panel in a window tuned without it)
      view: lit ? this.showcaseView(deskLift) : undefined,
      archetypes,
      density: decor.density ?? 'normal',
      seed: decor.seed ?? 1,
      bounds: { x: b.cx - b.width / 2, y: b.cz - b.height / 2, w: b.width, h: b.height },
      pad: this.lastFloorPad,
      fractureBand: this.lastFractureBand,
      boardInset: this.decorInset,
      // a drum's footprint is its pad ring and the name tag in front of it
      // (buildStandee), which can reach past the shape rect — leaves keep
      // their clearance from what is drawn, not from the 2D box
      nodes: this.data.objects.map((o) => {
        const r = this.objectRect(o)
        if (o.type !== 'store') return { id: o.id, type: o.type, rect: r }
        const cx = r.x + r.w / 2
        const cz = r.y + r.h / 2
        const tag = this.storeTag(o, r)
        const padR = padRadius(o)
        const x0 = Math.min(r.x, cx - padR, tag?.x ?? Infinity)
        const z0 = Math.min(r.y, cz - padR, tag?.y ?? Infinity)
        const x1 = Math.max(r.x + r.w, cx + padR, tag ? tag.x + tag.w : -Infinity)
        const z1 = Math.max(r.y + r.h, cz + padR, tag ? tag.y + tag.h : -Infinity)
        return { id: o.id, type: o.type, rect: { x: x0, y: z0, w: x1 - x0, h: z1 - z0 } }
      }),
      groups: this.data.groups.map((g) => this.groupRect(g)),
      connections: [...this.connGeoms.values()].map((geom) => ({ points: samplePath(geom, 12) })),
      // a copy: a sliced label pass still running moves and adds boxes in
      // place (runLabelJob compares it at its commit — decorAvoidSig)
      avoid: this.connLabelBoxes.map((b) => ({ ...b })),
      deskBand: lit ? 150 : undefined,
      // the lamp's foot (workbench only): no prop stands on it, and the
      // greenery zone gathers beside it (quality pass "layout")
      lamp: this.lampFoot ?? undefined,
      // the desk is not the same place in every world: none in the void, and
      // in the city only the bare apron inside the city hole — desk-scale
      // props among the maquette buildings were the giant moose and the leaf
      // through a wall (view3d quality loop 3, city-wide / city-leaf)
      world: this.decorWorld(),
    }
    const placed = placeDecor(placementInput)
    this.decorAvoidSig = labelBoxesSig(this.connLabelBoxes)
    this.lastDecorInput = { ...placementInput, archetypes: archetypes.map((a) => a.id) }
    const build = buildDecorMeshes({ ...pack, archetypes }, placed, {
      lit,
      platformLift: this.platformLift,
      // desk level: the workbench plane sits 16 px under the slab bottom
      deskLift,
      foliage: foliageOf(this.skin, this.palette),
    })
    // decor rides the 2D↔3D morph exactly like the board dressing
    for (const m of build.materials) this.regFloorFade(m, 1)
    this.decorBuild = build
    this.tabletop.addPack(build, placed)
    const layout = this.tableLayout()
    if (layout) this.tabletop.restorePack(layout)
    this.root.add(build.group)
    this.applyFloorAlpha()
    // a desk prop outside the content bounds must still cast (the full
    // rebuild refits again after its rig retune)
    this.fitSunShadow()
  }


  /** The chrome insets the default framing is fitted against: the last
   * fit's, else ONE host measurement per rebuild. The host's measurement
   * hit-tests the page (canvasSafeArea: elementFromPoint) — ~30 ms per call
   * in the loop4 decor-pick profile — and both the label room estimate
   * (connLabelWantK) and the desk showcase (showcaseView) need it. */
  private chromeInsets(): CameraViewportInsets {
    if (this.lastFitInsets) return this.lastFitInsets
    // reused only inside the same build and the same burst of work — a
    // later decor refresh re-measures (a panel may have opened since)
    const builds = this.buildTimings.builds
    const now = performance.now()
    const memo = this.insetsMemo
    if (memo && memo.builds === builds && now - memo.at < 250) return memo.insets
    const insets = this.safeAreaProvider?.() ?? {}
    this.insetsMemo = { builds, at: now, insets }
    return insets
  }

  private insetsMemo: { builds: number; at: number; insets: CameraViewportInsets } | null = null

  private showcaseView(deskY: number): ShowcaseView | undefined {
    // Standalone viewers have no editor chrome. Use the full viewport to
    // orient the same foreground props as in the editor.
    const points = this.nodeFitBoxes().flatMap((box) => box.corners)
    if (points.length === 0) return undefined
    const m = this.chromeInsets()
    const insets = { left: m.left ?? 0, right: m.right ?? 0, top: m.top ?? 0, bottom: m.bottom ?? 0 }
    const vp = this.rig.getViewport()
    if (vp.width <= 1 || vp.height <= 1) return undefined
    const pose = this.rig.fitPoseFor(this.preset, this.contentBounds(), points, insets)
    const cam = new THREE.PerspectiveCamera(pose.fov, vp.width / vp.height, 10, 200_000)
    applyPose(cam, pose)
    cam.updateMatrixWorld()
    const viewProj = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
    return {
      viewProj: [...viewProj.elements],
      viewport: vp,
      safe: {
        x: insets.left,
        y: insets.top,
        w: Math.max(1, vp.width - insets.left - insets.right),
        h: Math.max(1, vp.height - insets.top - insets.bottom),
      },
      deskY,
    }
  }

  /** Keep moved objects and authored bends sharp even during a drag. If a
   * node enters the perimeter reserved for scenery, refit the slab on idle. */
  private updateBoardFocus(): void {
    const board = this.boardBox
    if (!board || this.renderProfile !== 'lit') return
    const b = this.contentBounds()
    let x = b.cx - b.width / 2, z = b.cz - b.height / 2
    let right = x + b.width, bottom = z + b.height
    if (!this.sky) {
      const apron = Math.min(56, this.lastFloorPad.x, this.lastFloorPad.y)
      this.refreshFloor ||= x < board.x + apron || z < board.z + apron ||
        right > board.x + board.w - apron || bottom > board.z + board.h - apron
    }
    for (const line of this.connLines.values()) {
      for (const p of line) {
        x = Math.min(x, p.x - 45)
        z = Math.min(z, p.z - 18)
        right = Math.max(right, p.x + 45)
        bottom = Math.max(bottom, p.z + 18)
      }
    }
    x = Math.min(x, board.x)
    z = Math.min(z, board.z)
    this.focusBox = { x, z, w: Math.max(right, board.x + board.w) - x, h: Math.max(bottom, board.z + board.h) - z }
  }

  /** Compare the final placement to the margins at the last full build.
   * Keep the street clear and refit on an equally large inward move (undo,
   * tighter layout). Intermediate drops may have been superseded by now. */
  private districtNeedsRefit(): boolean {
    const board = this.boardBox
    if (!board) return true
    const { cx, cz, width, height } = this.contentBounds()
    const apron = this.decorInset + SKY_SHAPE_MARGIN
    const exceeds = (gap: number, pad: number) => Math.abs(gap - pad) > pad - apron
    const pad = this.lastFloorPad
    return exceeds(cx - width / 2 - board.x, pad.x) || exceeds(board.x + board.w - cx - width / 2, pad.x) ||
      exceeds(cz - height / 2 - board.z, pad.y) || exceeds(board.z + board.h - cz - height / 2, pad.y)
  }

  /** Fast-path node drags reposition WITHOUT a rebuild (dataSignature skips
   * positions) — refresh the decor shortly after the last move so props
   * clear the moved card. Cell-hashed placement keeps far props identical. */
  private scheduleDecorRefresh(geometryMoved = false): void {
    if (this.sky && geometryMoved) this.skyLayoutDirty = true
    if (!this.propPack && !this.refreshFloor && !this.skyLayoutDirty) return
    if (this.decorRefreshTimer !== null) clearTimeout(this.decorRefreshTimer)
    this.cancelDecorRefreshIdle()
    this.decorRefreshTimer = setTimeout(() => {
      this.decorRefreshTimer = null
      if (this.disposed) return
      // Keep the placement work out of a camera gesture. Scheduled from the
      // enter tail (enterTargetPose / frame() when the chrome moved, a late
      // GLB arrival), it could land in the user's first orbit; an orbit, pan
      // or drag in progress pushes it back until the pointer is released…
      if (this.pointer.mode !== 'idle') {
        this.scheduleDecorRefresh()
        return
      }
      // …and it runs in an idle period (bounded, so it always runs)
      const run = () => {
        this.decorRefreshIdle = null
        if (this.disposed) return
        // …and never before the label placement pass has committed: the
        // props keep off the PLACED plates (connLabelBoxes)
        if (this.pointer.mode !== 'idle' || this.labelJob !== null) {
          this.scheduleDecorRefresh()
          return
        }
        if (this.refreshFloor || (this.skyLayoutDirty && this.districtNeedsRefit())) {
          this.buildSignature = ''
          this.rebuild()
          return
        }
        if (this.sky && this.skyLayoutDirty) {
          this.skyLayoutDirty = false
          this.skyReplant = false
          if (this.sky.replant(this.skyNames(), this.skyPlanting(), this.skyObstacles())) this.requestRender()
        }
        if (this.propPack) this.refreshDecor()
      }
      if (typeof requestIdleCallback === 'function') this.decorRefreshIdle = requestIdleCallback(run, { timeout: 500 })
      else run()
    }, 300)
  }

  private cancelDecorRefreshIdle(): void {
    if (this.decorRefreshIdle === null) return
    if (typeof cancelIdleCallback === 'function') cancelIdleCallback(this.decorRefreshIdle)
    this.decorRefreshIdle = null
  }

  // ── floor ──────────────────────────────────────────────────────────────────

  /** On compact slabs the exhibits need room outside the group rim. */
  private decorShelf(bounds: { width: number; height: number } | null): number {
    if (!bounds || this.renderProfile !== 'lit' || (bounds.width >= 630 && bounds.height >= 420)) return 0
    const pack = this.propPack?.id
    if (!pack) return 0
    return pack === 'canadiana' && this.homeWorld !== 'workbench' ? 150 : 112
  }

  private deskHardwareGap(): number {
    return this.style.desk === 'console' && this.sceneDecor?.packId === 'canadiana' ? 215 : 0
  }

  /** The user's explicit TRAY pick; null (absent or 'default') keeps the
   * theme's own board surface. Consumed by the lit cap only — unlit themes
   * keep their pinned shader board. */
  private trayStyle(): TrayVariant | 'paper-grid' | null {
    const s = this.sceneDecor?.boardStyle
    return !s || s === 'default' ? null : s
  }

  /** What the active look asks of the board, beyond its colors. */
  private get style(): BoardStyle3D {
    return boardStyle(this.skin)
  }

  /** The objects are the district of maplespire.ca (sky/), not cards on a slab.
   * Only the look decides, never the background. */
  private get wearsDistrict(): boolean {
    return this.style.home === 'sky'
  }

  /** The place each theme was drawn for. It sets the light and the finish of
   * the board, wherever the user puts it. */
  private get homeWorld(): 'sky' | 'workbench' | 'city' {
    return this.style.home ?? 'workbench'
  }

  /** Use the selected world, or the theme's own setting for an undecorated board. */
  private backgroundWorld(): 'sky' | 'workbench' | 'city' | 'studio' | 'void' {
    const b = this.sceneDecor?.background
    return b && b !== 'default' ? b : this.homeWorld
  }

  /** Mount the city ring under `floor`. A cached geometry (same footprint,
   * same seed) is re-dressed synchronously; otherwise the geometry is built
   * in time slices (buildCityGeometrySliced) and attached when it lands.
   * `cityPending` is part of the compile gate, so the render loop keeps the
   * PREVIOUS frame on screen until the new world is complete and its
   * programs are linked — never a half-built city, never a frozen page. */
  private mountCity(floor: THREE.Group, opts: CityGeometryOpts, makeMat: MakeMat, ground: THREE.Material): void {
    if (this.style.town === 'neon') {
      const district = neonDistrict(opts.hole.w, opts.hole.h, opts.seed, true, this.sceneTime, this.decorPower)
      district.position.set(opts.hole.x, opts.baseY, opts.hole.z)
      floor.add(district)
      this.regFloorFade(district.material, 1, district.material.uniforms.uAlpha)
      this.hasAmbientMotion = true
      this.cityJob = null
      this.cityHolder = null
      return
    }
    const base = JSON.stringify(opts)
    // the cache also keys on WHICH Mont-Royal the geometry wears: a city
    // built on the procedural fallback (the GLB late or failed) is rebuilt
    // once the Blender maquette is in (quality pass "montroyal")
    const cityKey = (glb: boolean): string => `${base}|mount:${glb ? 'glb' : 'procedural'}`
    const key = cityKey(decorAsset('mont-royal') !== null)
    const holder = new THREE.Group()
    holder.name = 'city-holder'
    floor.add(holder)
    const attach = (geom: CityGeometry): void => {
      if (geom.shade) applyCityShade(ground, geom.shade, true, this.palette?.dark, this.style.town)
      holder.add(assembleCityBackground(geom, makeMat, {
        sharedGeometry: true, evening: this.palette?.dark, style: this.style.town, power: this.decorPower,
      }).group)
      if (this.wearsDistrict) fadeToHorizon(floor, this.horizon)
      if (geom.mount?.source === 'procedural') {
        const pending = pendingDecorAsset('mont-royal')
        if (!pending && !decorAsset('mont-royal')) return
        void Promise.resolve(pending).then(() => {
          if (this.disposed || this.cityHolder !== holder || !decorAsset('mont-royal')) return
          this.refreshFloor = true
          this.scheduleDecorRefresh()
        })
      }
    }
    this.cityHolder = holder
    if (this.cityGeom?.key === key && this.cityGeom.geom.mount?.source !== 'procedural') {
      this.cityJob = null // a stale job for another city stops at its next slice
      this.cityPending = null
      attach(this.cityGeom.geom)
      return
    }
    let job = this.cityJob
    if (!job || job.key !== base) {
      // A city without a pack needs only the landmark. The compile gate
      // includes this bounded wait before the first geometry slice.
      const ready =
        decorAsset('mont-royal') !== null
          ? Promise.resolve()
          : waitForModels(loadDecorAssets(['mont-royal']))
      const stop = (): boolean => this.disposed || this.cityJob !== next
      const next: { key: string; promise: Promise<CityGeometry | null> } = {
        key: base,
        promise: ready.then(() => (stop() ? null : buildCityGeometrySliced(opts, stop))),
      }
      job = next
      this.cityJob = next
    }
    const owner = job
    const pending: Promise<void> = owner.promise
      .then((geom) => {
        if (!geom || this.disposed) return
        // several floors may wait on ONE job (rebuild bursts): the first
        // handler caches the result, the others only dress their holder
        if (this.cityGeom?.geom !== geom) {
          if (this.cityJob !== owner) {
            // superseded after its last slice ran: never uploaded, drop it
            disposeCityGeometry(geom)
            return
          }
          this.cityJob = null
          // the previous city's meshes went with the clearRoot that started
          // this build, so its buffers have no user left
          if (this.cityGeom) disposeCityGeometry(this.cityGeom.geom)
          // keyed on what it WEARS, not what was asked: a fallback mount
          // built after a failed fetch is rebuilt once the maquette lands
          this.cityGeom = { key: cityKey(geom.mount?.source === 'glb'), geom }
        }
        if (this.cityHolder !== holder) return // a newer floor re-dresses from the cache
        attach(geom)
        this.applyFloorAlpha()
        this.requestRender()
      })
      .catch((err: unknown) => {
        if (this.cityJob === owner) this.cityJob = null
        console.warn('[scene3d] city background build failed', err)
      })
      .finally(() => {
        if (this.cityPending === pending) this.cityPending = null
      })
    this.cityPending = pending
  }

  private buildFloor(): void {
    this.bgWorldBuilt = null
    this.cityPending = null // set again by mountCity when this floor wants a city
    // parked until a background that owns a lamp re-aims it (see practicalSpot)
    if (this.practicalSpot) this.practicalSpot.intensity = 0
    if (this.boardSpot) this.boardSpot.intensity = 0
    if (this.wearsDistrict) {
      const { cx, cz, X, Z, street } = this.skyBoard
      const b = this.contentBounds()
      this.floorTextured = !!this.trayStyle()
      this.lastFloorPad = { x: X - b.width / 2, y: Z - b.height / 2 }
      this.lastFractureBand = 0
      this.decorInset = 1.1 * street
      this.lampFoot = null
      const floorD = BOARD_DEPTH * street
      this.boardBox = { x: cx - X, z: cz - Z, w: 2 * X, h: 2 * Z, topY: 0, deskY: -floorD - 16 }
      this.hasAmbientMotion = true
      const floor = new THREE.Group()
      floor.position.set(cx - X, 0, cz - Z)
      this.buildSurroundings(floor, { x0: cx - X, y0: cz - Z, w: 2 * X, h: 2 * Z, slabW: 2 * X, slabH: 2 * Z, fractureBand: 0, floorD })
      if (this.bgWorldBuilt !== 'city') this.cityJob = null
      const wide = 2 * Math.max(X, Z, 450)
      this.horizon.center.value.set(cx, cz)
      this.horizon.reach.value.set(wide, 2.4 * wide)
      fadeToHorizon(floor, this.horizon)
      this.root.add(floor)
      this.applyFloorAlpha()
      return
    }
    const palette = this.palette!
    const preset = CAMERA_PRESETS[this.preset]
    const b = this.contentBounds()
    // theme floor spec — sanitized before it reaches us
    const fs: FloorSpec3D | null =
      this.theme3d?.floorSpec({
        bounds: { x: b.cx - b.width / 2, y: b.cz - b.height / 2, w: b.width, h: b.height },
        dark: palette.dark,
      }) ?? null
    if (fs?.mode === 'none') return // theme supplies ground via environment

    const shelf = this.decorShelf(b)
    let padX = Math.max(fs?.pad?.x ?? 88, shelf)
    let padY = Math.max(fs?.pad?.y ?? 72, shelf)
    // Keep the raised avenue and street trees outside the floor tags, even
    // when a tag slid sideways to clear a neighbour. Don't reframe the camera.
    if (this.renderProfile === 'lit' && this.storeTagLocal.size) {
      for (const o of this.data.objects) {
        const tag = this.storeTagLocal.get(o.id)
        if (!tag) continue
        const dx = o.position.x + tag.x + tag.w / 2 - b.cx
        const dz = o.position.y + tag.y + tag.h / 2 - b.cz
        padX = Math.max(padX, Math.abs(dx) + (tag.w - b.width) / 2 + 68)
        padY = Math.max(padY, Math.abs(dz) + (tag.h - b.height) / 2 + 68)
      }
    }
    const radius = fs?.cornerRadius ?? 30
    const floorD = fs?.edge === 'flat' ? 3 : preset.floorD
    const w = b.width + 2 * padX
    const h = b.height + 2 * padY
    const x0 = b.cx - w / 2
    const y0 = b.cz - h / 2
    const floorPs = this.theme3d?.pixelSnap ?? 1
    const fractureBand =
      fs?.scatter?.pattern === 'grid-fracture'
        ? Math.max(
            0,
            Math.round(
              Math.min((fs.scatter.size ?? 8) * 4.5, Math.max(0, padX - 24), Math.max(0, padY - 24)) / floorPs,
            ) * floorPs,
          )
        : 0
    const slabW = w - fractureBand * 2
    const slabH = h - fractureBand * 2
    this.lastFloorPad = { x: padX, y: padY }
    this.lastFractureBand = fractureBand
    this.decorInset = 0
    this.lampFoot = null
    // world footprint of the slab top (y 0) and the desk level under it —
    // the quality harness samples board vs desk luminance on it
    this.boardBox = { x: x0 + fractureBand, z: y0 + fractureBand, w: slabW, h: slabH, topY: 0, deskY: -floorD - 16 }

    const floor = new THREE.Group()
    floor.position.set(x0, 0, y0)
    /** The board is the BOTTOM layer by construction — explicit renderOrder,
     * not sort luck (see the layering invariant on regFloorFade). */
    const bottom = <T extends THREE.Object3D>(obj: T): T => {
      obj.renderOrder = -10
      return obj
    }

    // slab: dot-grid top cap + stone side walls, hanging below y=0.
    // Every floor material registers for the morph fade: the whole
    // dressing rides floorAlpha so the flat 2D reading shows no board.
    const gridCss = fs?.grid === 'none' ? palette.floorBg : (fs?.gridColor ?? palette.floorGrid)
    // theme floorTexture (meta.assets): tiled under the dots once decoded
    let floorMap: THREE.Texture | null = null
    const ftId = this.env3d?.floorTexture
    const ftDecl = ftId ? this.theme3d?.assets?.[ftId] : undefined
    if (ftId && ftDecl?.kind === 'texture' && this.theme3d) {
      const entry = getLoadedAsset(this.theme3d.themeId, ftId)
      if (entry?.texture) floorMap = this.rawFloorMap(entry.texture)
      else if (entry === undefined) {
        void loadThemeAsset(this.theme3d.themeId, ftId, ftDecl).then((e) => {
          if (e && !this.disposed) {
            this.buildSignature = ''
            this.rebuild()
          }
        })
      }
    }
    const lighting = this.renderProfile === 'lit' ? this.lighting3d : null
    // Honest probe: the lit paper board replaces any theme floorTexture, so
    // only report a textured floor when the map actually renders.
    const customTray = this.trayStyle()
    const finish = customTray
    this.floorTextured = !!customTray || (!!floorMap && !lighting)
    let topMat: THREE.Material
    let wallMat: THREE.Material
    if (lighting || customTray) {
      // Lit board: the user's TRAY choice (sceneDecor.boardStyle) picks the
      // cap surface; absent/'default' keeps the theme's warm drafting paper.
      // Every look ships an on/off texture pair riding the same litFloorGrid
      // map-only toggle (extrude UVs are raw world px, so the FIXED repeat
      // keeps the 20-unit pitch exact on any board size — boards.ts mirrors
      // paper.ts's contract).
      const tray = customTray
      let pairOn: { map: THREE.Texture; roughnessMap: THREE.Texture }
      let pairOff: { map: THREE.Texture; roughnessMap: THREE.Texture }
      let pairDrag: { map: THREE.Texture; roughnessMap: THREE.Texture }
      let capRough = 0.92
      // env kept LOW on every cap: the ambient IBL is what flattened the
      // board — the lamp's warm pool only reads against a quieter base.
      // 0.18 still leaves the paper at ~90% luminance before the spot even
      // arrives, so the pool clips instead of contrasting; 0.08 recedes the
      // baseline enough for a real gradient.
      let capEnv = 0.08
      let wallCss = palette.floorWallFront
      // The walkable-group platformFill rides the tray look too: the neutral
      // translucent cream (~55 % alpha) covers ~85 % of the visible clay cap
      // and washes the fired terracotta to grey putty.
      // Stash the palette's own default ONCE (the palette object outlives
      // rebuilds — setSkin replaces it wholesale, resetting the stash), then
      // let each look tint it; paper/default restores the stash.
      const pal = palette as Palette3d & { platformFillBase?: string }
      pal.platformFillBase ??= pal.platformFill
      pal.platformFill = pal.platformFillBase
      if (tray && tray !== 'paper-grid') {
        // per-look grid ink (engraved cut vs hairline) + walls matching the
        // cap so the tray reads as one solid object;
        // `fill` re-tints the group platformFill where the neutral wash would
        // hide the cap paint — museum keeps the default (its cap matches).
        const look = {
          wood: { grid: '#4A3420', env: 0.3, wall: '#684028', fill: withAlpha('#AC784A', 0.19) },
          museum: { grid: '#BEB7AA', env: 0.2, wall: palette.dark ? '#43515C' : '#E9E5DC', fill: withAlpha(palette.dark ? '#677583' : '#607D90', .12) },
          clay: { grid: '#8F5433', env: 0.16, wall: '#A96844', fill: withAlpha('#B26247', 0.3) },
        }[tray]
        // at rest the 100-unit majors only; the full pitch while dragging
        // (boards.ts TraySpec.minors — view3d quality loop 4 r3)
        pairOn = trayTexturesFor(tray, { grid: look.grid, showGrid: fs?.grid !== 'none', minors: false })
        pairDrag = trayTexturesFor(tray, { grid: look.grid, showGrid: fs?.grid !== 'none' })
        pairOff = trayTexturesFor(tray, { grid: look.grid, showGrid: false })
        capRough = 1 // tray roughnessMaps encode absolute bands (boards.ts)
        capEnv = look.env
        wallCss = look.wall
        if (look.fill) pal.platformFill = look.fill
      } else {
        const drafting = tray === 'paper-grid'
        const printed = drafting ? {} : this.style.grid ?? {}
        const baseCss = drafting ? (palette.dark ? '#273847' : '#F3EDE0') : colorAlpha(palette.floorBg).color
        const gridCol = drafting ? (palette.dark ? '#5D7F90' : '#8F9DA3') : printed.color ? printed.color : this.homeWorld === 'city' ? mixColors(baseCss, colorAlpha(gridCss).color, printed.strength ?? .26) : colorAlpha(gridCss).color
        pairOn = paperBoardTextures({ isometric: printed.isometric, base: baseCss, grid: gridCol, showGrid: fs?.grid !== 'none' })
        pairDrag = pairOn // drafting paper keeps one look
        pairOff = paperBoardTextures({ base: baseCss, grid: gridCol, showGrid: false })
      }
      const active = this.showGrid ? (this.gridDragging ? pairDrag : pairOn) : pairOff
      const cap = lighting ? new THREE.MeshPhysicalMaterial({
        map: active.map,
        roughnessMap: active.roughnessMap,
        roughness: capRough,
        metalness: 0,
        envMapIntensity: capEnv,
      }) : new THREE.MeshBasicMaterial({ map: active.map })
      if (fs?.grid === 'none') pairOn = pairDrag = pairOff
      const printedGrid = { value: this.showGrid && fs?.grid !== 'none' ? 1 : 0 }
      if (finish) finishTray(cap, finish, slabW, slabH, palette.dark, printedGrid)
      this.litFloorGrid = { mat: cap, on: pairOn.map, off: pairOff.map, drag: pairDrag.map, printedGrid }
      // uploaded now (a 320-px tile, cached across builds), not on the first
      // frame of the first drag
      if (pairDrag.map !== active.map && !this.contextLost) this.renderer.initTexture(pairDrag.map)
      topMat = cap
      wallMat = lighting ? litSurface('floorWall', wallCss, {}, lighting) : new THREE.MeshBasicMaterial({ color: wallCss })
      this.regFloorFade(topMat, 1)
      this.regFloorFade(wallMat, 1)
    } else {
      const shaderTop = floorMaterial(palette.floorBg, this.showGrid ? gridCss : palette.floorBg, floorMap, this.shapes.pixelSnap != null)
      this.floorGridToggle = {
        uniform: shaderTop.uniforms.uGrid as THREE.IUniform<THREE.Color>,
        on: srgbUniform(gridCss),
        off: srgbUniform(palette.floorBg),
      }
      const shaderWall = wallMaterial(
        palette.floorWallFront,
        palette.floorWallSide,
        this.theme3d?.pixelSnap != null ? { h: floorPs * 2, depth: floorD } : undefined,
      )
      this.regFloorFade(shaderTop, 1, shaderTop.uniforms.uOpacity as THREE.IUniform<number>)
      this.regFloorFade(shaderWall, 1, shaderWall.uniforms.uOpacity as THREE.IUniform<number>)
      topMat = shaderTop
      wallMat = shaderWall
    }
    const slab = bottom(this.slab(slabW, slabH, radius, floorD, topMat, wallMat))
    slab.position.set(fractureBand, -floorD, fractureBand)
    if (lighting) slab.receiveShadow = true
    floor.add(slab)

    // The standard board keeps the kit border + 7px inset. A fractured grid
    // deliberately omits those continuous contours: a perfect rectangle would
    // visually seal the surface before the broken cells can continue it.
    if (lighting && finish && Math.min(slabW, slabH) >= 140) {
      const fittings = trayHardware(slabW, slabH, floorD, finish, !!this.style.avenue)
      this.regFloorFade(fittings.material)
      floor.add(bottom(fittings))
    }

    if (fractureBand === 0) {
      const tray = lighting && this.trayStyle()
      const trim = tray ? {
        wood: ['#58341c', '#dfaf5e'], museum: ['#7c7872', '#e3ded1'],
        clay: ['#88442f', '#f6c299'], 'paper-grid': ['#516776', '#b0c3c4'],
      }[tray] : null
      const borderMat = trim
        ? new THREE.MeshStandardMaterial({ color: trim[0], metalness: .3, roughness: .45 })
        : this.surface('floorRing', palette.floorBorder, { depthWrite: false })
      this.regFloorFade(borderMat, borderMat.opacity)
      const border = bottom(this.shapes.ringPlate(slabW, slabH, radius, trim ? 5 : 1.5, borderMat))
      border.renderOrder = -9 // over the slab, still under all board content
      border.position.set(fractureBand, 0.15, fractureBand)
      floor.add(border)
      const insetMat = trim
        ? new THREE.MeshStandardMaterial({ color: trim[1], roughness: .34, metalness: tray === 'paper-grid' ? .05 : .54 })
        : this.surface('floorRing', palette.floorInsetRing, { depthWrite: false })
      this.regFloorFade(insetMat, insetMat.opacity)
      const inset = bottom(this.shapes.ringPlate(slabW - 3, slabH - 3, Math.max(this.shapes.radius(1), radius - 2), trim ? 2 : 7, insetMat))
      inset.renderOrder = -9
      inset.position.set(fractureBand + 1.5, trim ? .48 : .12, fractureBand + 1.5)
      floor.add(inset)
    }

    // an avenue belongs to the board, wherever it stands
    if (lighting && this.style.avenue && slabW >= 240 && slabH >= 200) {
      this.decorInset = 48
      const { streets, cars, advance } = avenue(slabW, slabH, this.bareBoard)
      if (cars.count) {
        this.advanceTraffic = advance
        advance(this.sceneTime.value)
        this.hasAmbientMotion = true
      }
      this.regFloorFade(streets.material)
      this.regFloorFade(cars.material)
      floor.add(streets, cars)
    }
    this.aimBoardSpot(x0 + w / 2, y0 + h / 2, w, h)
    this.buildSurroundings(floor, { x0, y0, w, h, slabW, slabH, fractureBand, floorD })

    // left the city (or the lit profile): an in-flight build stops at its
    // next slice; the cached geometry stays for a switch back
    if (this.bgWorldBuilt !== 'city') this.cityJob = null

    // soft ground shadow under the board (kit: blur 38, offset 24/36) — drawn
    // below the depth-writing slab, so it only peeks around the board's edges
    if (fs?.shadow !== false && this.bgWorldBuilt !== 'sky') {
      // rounded-rect SDF matching the slab footprint — a radial blob reads as
      // an oval under the rectangular board (same as for the cards)
      const soft = 26
      // lit: the BOARD's ground shadow anchors the maquette to the desk —
      // at 0.4 it measures Δ9 RGB (~4 %, invisible).
      // Cards keep their own 0.4 contact discipline; this is the slab only.
      const contactMul = this.renderProfile === 'lit' ? 0.7 : 1
      const shadowMat = shadowMaterial(slabW, slabH, radius, palette.shadowColor, contactMul, soft)
      this.regFloorFade(shadowMat, 1, shadowMat.uniforms.uOpacity as THREE.IUniform<number>)
      const shadow = bottom(new THREE.Mesh(new THREE.PlaneGeometry(slabW + 2 * soft, slabH + 2 * soft), shadowMat))
      shadow.userData.shadowShape = 'roundedRect' // dev-probe marker
      shadow.renderOrder = -11 // under the slab even while both are transparent mid-fade
      shadow.rotation.x = -Math.PI / 2
      // in the city the board stands on its podium: the shadow lies on the
      // podium's top (its slab-bottom level), not on the buried desk
      const groundY = this.bgWorldBuilt === 'city' ? -floorD + 0.25 : -floorD - 14
      shadow.position.set(fractureBand + slabW / 2 + 24, groundY, fractureBand + slabH / 2 + 36)
      floor.add(shadow)
    }

    // Theme fragments dissolve the board into cubes or flat grid tiles. A
    // grid-fracture retracts the slab so the fragments occupy real missing
    // terrain instead of decorating an intact rectangle.
    if (fs?.scatter) {
      this.addVoxelScatter(floor, w, h, fs.scatter, fractureBand)
    }

    this.spotPower = [this.practicalSpot?.intensity ?? 0, this.boardSpot?.intensity ?? 0]
    this.dimSpots()
    this.root.add(floor)
    this.applyFloorAlpha() // a rebuild mid-morph keeps the current fade state
  }

  /** What stands around the board: the user's background choice, which never
   * touches the board itself nor its shapes. */
  private buildSurroundings(floor: THREE.Group, { x0, y0, w, h, slabW, slabH, fractureBand, floorD }: {
    x0: number; y0: number; w: number; h: number; slabW: number; slabH: number; fractureBand: number; floorD: number
  }): void {
    if (this.renderProfile !== 'lit' && this.backgroundWorld() !== 'sky') return
    const palette = this.palette!
    // The WORLD beyond the board (lit profile) — the user's background choice
    // (sceneDecor.background). 'workbench': the wood desk + the brass
    // practical lamp. 'city' (Studio default): the low-poly maquette ring on the
    // desk around the board (ref3). 'studio': NO desk — a seamless paper
    // floor continuous with the warm cyclorama sweep (buildStudioBackground;
    // the walnut desk laid under it showed in the camera's open quadrant,
    // user 2026-10-12). 'void': bare gradient void — board and props only.
    // The desk plane keeps its long grain + plank seams + board-centered
    // vignette (style review round 3) and receives the key-light shadow; the
    // SDF ground shadow draws above it.
    const world = this.backgroundWorld()
    this.bgWorldBuilt = world
    if (world === 'sky') this.hasAmbientMotion = true // the clouds drift
    else {
      const controls = this.style.desk === 'console' && world === 'workbench'
      const arcade = this.style.town === 'arcade' && world === 'city'
      const deskY = -floorD - 16
      // one material seam for the background builders: a FRESH instance per
      // call (builders mutate .side), riding the 2D↔3D floor fade like every
      // board dressing; the emissive role keeps its glow knobs.
      // Reduce diffuse bounce from pale streets at night. Leave the window
      // emissions, traffic, and diagram lighting independent.
      const electric = world === 'city' && this.style.town === 'neon'
      const cityAlbedo = electric ? .065 : world === 'city' && palette.nightStone ? .42 : 1
      const makeMat: MakeMat = (role, css, opts = {}) => {
        const m = new THREE.MeshStandardMaterial({
          color: new THREE.Color(css).multiplyScalar(role === 'decor' ? cityAlbedo : 1),
          vertexColors: opts.vertexColors ?? false,
          metalness: opts.metalness ?? 0,
          roughness: opts.roughness ?? 0.9,
        })
        if (role === 'decorEmissive') {
          m.emissive = new THREE.Color(opts.emissive ?? css)
          m.emissiveIntensity = opts.emissiveIntensity ?? 1
        }
        this.backgroundMaterials.set(m, { color: m.color.clone(), intensity: m.emissiveIntensity })
        this.applyDecorLights(m)
        this.regFloorFade(m, 1)
        return m
      }
      // the wood desk belongs to the workbench and the city only: the studio
      // world's floor is its own paper (it was laid under the studio too, and
      // its walnut was the studio's foreground — the user's "texture qui
      // reste avec du bois", 2026-10-12)
      let cityGround: THREE.Material | undefined
      if (controls) {
        const equipment = deskHardware(slabW, slabH, this.sceneTime, this.deskHardwareGap(), this.decorPower)
        equipment.position.y = deskY
        this.regFloorFade(equipment.material)
        floor.add(equipment)
        const surface = new THREE.MeshStandardMaterial({ color: '#514650', metalness: .12, roughness: .78 })
        const desk = new THREE.Mesh(new THREE.PlaneGeometry(Math.max(6000, w * 6), Math.max(6000, h * 6)), surface)
        desk.rotation.x = -Math.PI / 2
        desk.position.set(slabW / 2, deskY, slabH / 2)
        desk.receiveShadow = true
        this.regFloorFade(surface)
        floor.add(desk)
      } else if (arcade) {
        const blocks = arcadeTown(w, h, this.sceneDecor?.seed ?? 1, palette.dark, this.sceneTime, this.decorPower)
        blocks.position.set(w / 2, -floorD, h / 2)
        this.regFloorFade(blocks.material, 1, blocks.material.uniforms.uAlpha)
        this.hasAmbientMotion = true
        floor.add(blocks)
      } else if (electric) {
        const ground = neonGround(Math.max(1300, w, h), true, this.decorPower, this.horizon.color)
        cityGround = ground.material
        ground.position.set(w / 2, deskY - .5, h / 2)
        this.regFloorFade(ground.material, 1, ground.material.uniforms.uAlpha)
        floor.add(ground)
      } else if (world === 'workbench' || world === 'city') {
        const deskSize = Math.max(6000, Math.max(w, h) * 6)
        // walnut (WOOD_DESK_BASE): a value step under the board (loop 4 r4).
        // The CITY desk is a pale birch board (CITY_DESK_BASE) — the neutral
        // the city's pavement sits on; same grain tile, same program.
        const city = world === 'city'
        const wood = city ? workbenchTextures(CITY_DESK_BASE, undefined, CITY_DESK_CONTRAST) : workbenchTextures()
        // colour, roughness and relief come from one grain tile (lit/wood.ts),
        // so the dark grain lines sit on the relief. (The colour was ONE
        // stretched 2048 canvas — ~3 units per texel, the "diagonal motion-
        // blur streaks" of loop 4 r4 — held there only by its baked
        // vignette, which is now the overlay below.) The desk is BOARDS
        // (deskBoardsGeometry): each maps a tile row at its own offset and
        // mirror with its tone in a vertex colour — a plane repeating the
        // tile read as "plywood wallpaper" (tp-final-dpr1/workbench-wide.png).
        // Its UVs carry the world scale, so the repeat is 1.
        wood.map.repeat.set(1, 1)
        wood.roughnessMap.repeat.set(1, 1)
        wood.normalMap.repeat.set(1, 1)
        const deskMat = new THREE.MeshStandardMaterial({
          // Smoked walnut under a night stone board, using the same grain and relief.
          color: new THREE.Color().setScalar(!city && palette.nightStone ? .36 : cityAlbedo),
          map: wood.map,
          roughnessMap: wood.roughnessMap,
          normalMap: wood.normalMap,
          // the board tones; the cutting mat carries a white colour
          // attribute so the two still share ONE program
          vertexColors: true,
          // a uniform, not a define: the near-flat city board keeps the
          // walnut desk's program
          normalScale: city ? new THREE.Vector2(CITY_DESK_RELIEF, CITY_DESK_RELIEF) : new THREE.Vector2(WOOD_DESK_RELIEF, WOOD_DESK_RELIEF),
          roughness: 1,
          metalness: 0,
        })
        if (city) cityGround = deskMat
        this.regFloorFade(deskMat, 1)
        const desk = new THREE.Mesh(deskBoardsGeometry(deskSize, undefined, city ? CITY_DESK_CONTRAST : 1), deskMat)
        desk.rotation.x = -Math.PI / 2
        desk.position.set(fractureBand + slabW / 2, deskY, fractureBand + slabH / 2)
        desk.receiveShadow = true
        desk.renderOrder = -12 // under the SDF board shadow (-11) and the slab (-10)
        // the desk recedes by a polygon offset: the cutting mat's 0.12 lift
        // and the vignette's 0.05 then never z-fight with it, even zoomed out
        // (24-bit depth, near 10: ~0.2 units of resolution at 6 000)
        deskMat.polygonOffset = true
        deskMat.polygonOffsetFactor = 1
        deskMat.polygonOffsetUnits = 4
        floor.add(desk)
        // the desk VIGNETTE (lit/wood.ts deskVignetteTexture): clear around
        // the board, darker toward the rim — the desk recedes and the
        // maquette owns the light. A low-frequency overlay of its own so the
        // wood tile can repeat; drawn with the material set the card icons
        // already link (map + transparent, no depth write, not tone-mapped),
        // so it adds no program. Transparent: it draws after every opaque
        // desk prop, the cutting mat and the slab, which occlude it by depth
        // (it lies UNDER the mat: 0.05 against the mat's 0.12).
        // Not in the city: the city ring covers the desk beyond its hole, and
        // inside the hole the ramp only muddied the apron the city's desk
        // props stand on (city-flag/city-moose.png, 2026-10-09).
        // Nor under a district, seen from low enough to show its far edge.
        if (!city && !this.wearsDistrict) {
          const vigMat = new THREE.MeshBasicMaterial({ map: deskVignetteTexture(), transparent: true, depthWrite: false, toneMapped: false })
          this.regFloorFade(vigMat, 1)
          const vignette = new THREE.Mesh(new THREE.PlaneGeometry(deskSize, deskSize), vigMat)
          vignette.rotation.x = -Math.PI / 2
          vignette.position.set(fractureBand + slabW / 2, deskY + 0.05, fractureBand + slabH / 2)
          vignette.renderOrder = -12
          vignette.userData.deskVignette = true // dev-probe marker
          floor.add(vignette)
        }
        if (world === 'workbench') {
          // VIEW3D QUALITY LOOP 4 r4 — the architect's CUTTING MAT under the
          // board (lit/cuttingMat.ts; workbench-wide.png: "the desk still
          // reads empty … large empty tan areas"): slate green, a 5 cm grid
          // along the slab's edges, CUT_MAT_OVERHANG past it. Its material
          // carries the desk's exact feature set (map + roughness + normal
          // maps + vertex colours — white on the mat, cuttingMatGeometry),
          // so it links no new program.
          const cm = cuttingMatTextures()
          const matMat = new THREE.MeshStandardMaterial({
            map: cm.map,
            roughnessMap: cm.roughnessMap,
            normalMap: cm.normalMap,
            vertexColors: true,
            normalScale: new THREE.Vector2(0.3, 0.3),
            roughness: 1,
            metalness: 0,
          })
          this.regFloorFade(matMat, 1)
          const cutMat = new THREE.Mesh(cuttingMatGeometry({ x: fractureBand, z: fractureBand, w: slabW, h: slabH }), matMat)
          cutMat.position.y = deskY + CUT_MAT_LIFT
          cutMat.receiveShadow = true
          cutMat.renderOrder = -12
          cutMat.userData.cuttingMat = true // dev-probe marker
          floor.add(cutMat)
          if (slabW >= 420 && slabH >= 240) {
            const tools = draftingTools(slabW, slabH)
            this.workbenchTools = tools
            tools.position.set(fractureBand, deskY + CUT_MAT_LIFT, fractureBand)
            this.regFloorFade(tools.material)
            floor.add(tools)
          }
        }
      }
      if (world === 'city' && cityGround) {
        // seed rides the decor seed (resolveSceneDecor defaults it from the
        // diagram id), so two diagrams never share a skyline
        // hole apron kept TIGHT (+35 a side): with the builder's street
        // margin the first low blocks now stand ~half a card-width off the
        // board edge — the old +60 apron plus a 96 margin left a ~200 px
        // barren desk band that isolated the board from its city (AAA
        // round 3 sev6; ref3's blocks run right up to the trays).
        this.mountCity(
          floor,
          {
            // CITY_HOLE_APRON is shared with placeDecor, which keeps every
            // city desk prop's footprint inside this apron
            hole: {
              x: fractureBand + slabW / 2,
              z: fractureBand + slabH / 2,
              w: slabW + 2 * CITY_HOLE_APRON,
              h: slabH + 2 * CITY_HOLE_APRON,
            },
            sun: CITY_SUN,
            radius: Math.max(1800, Math.max(slabW, slabH) * 2.75),
            baseY: deskY,
            seed: (this.sceneDecor?.seed ?? 1) >>> 0,
          },
          makeMat,
          cityGround,
        )
        // the CIVIC PODIUM (quality pass "city": the board "sits on bare beige
        // ground with no plinth or transition … floats like a giant crate"):
        // granite filling the 16-unit gap between the desk and the slab's
        // bottom, out to the apron line, with steps down to the street on the
        // camera's two sides. The desk props stand on its top (decorDeskLift).
        // One synchronous draw using the city's shared paving strip.
        const podium = new THREE.Mesh(
          buildCityPodium({
            slab: { x: fractureBand, z: fractureBand, w: slabW, h: slabH },
            // the whole podium inside the city's hole (the steps apart)
            reach: CITY_HOLE_APRON,
            baseY: deskY,
            stairs: ['+x', '+z'],
          }),
          cityMaterial(makeMat, 'strip'),
        )
        podium.receiveShadow = true // the props' and the board's shadows land on it
        podium.userData.cityPodium = true // dev-probe marker
        floor.add(podium)
      } else if (world === 'studio') {
        const studio = buildStudioBackground({
          paperTint: this.style.backdrop ?? palette.nightStone?.paper,
          // radius sized so the sweep (r = radius/2.5) stands ~2000+ world
          // units out: a smaller shell only wedges the frame's LEFT edge at
          // wide framing, leaving the bare scene background visible above
          // the board. At r ≈ 2000+ the camera sits INSIDE the cove volume at
          // default framing and the graded wall owns the whole up-screen field.
          radius: Math.max(5000, Math.max(w, h) * 5),
          baseY: deskY,
          makeMat,
        })
        // lathe axis ON the board centre (same anchor as the desk + city
        // hole): unpositioned, the shell hugs the floor group's origin —
        // the board's NW corner — so its arc walls only the frame's left
        // and the backdrop loses all symmetry.
        studio.group.position.set(fractureBand + slabW / 2, 0, fractureBand + slabH / 2)
        floor.add(studio.group)
      } else if (world === 'workbench' && !controls) {
        // floor-local foot position and scale — see the two comments below
        const lampAt: [number, number, number] = [fractureBand + slabW * 0.46, deskY, fractureBand - 35]
        const lampScale = 0.5
        // the plan footprint: the smallest circle along the bearing over the
        // foot disc and the shade's disc (the pool lies between them)
        const [bx, bz] = LAMP_BEARING
        const footR = DESK_LAMP_FOOT_R * lampScale
        const shadeFar = (DESK_LAMP_SHADE_REACH + DESK_LAMP_SHADE_R) * lampScale
        const midAlong = (shadeFar - footR) / 2
        this.lampFoot = {
          x: x0 + lampAt[0] + bx * midAlong,
          z: y0 + lampAt[2] + bz * midAlong,
          r: (shadeFar + footR) / 2,
        }
        const lamp = buildDeskLamp({
          // parked past the board's TOP edge, near centre — the iso camera
          // (azimuth 40°) maps +x/−z to screen-right, so the old right-corner
          // anchor (slabW+260, −80) projected ~500 css px PAST the default
          // crop and the round-2 anchor (0.7·slabW, −200) kept the dome one
          // zoom-out step up-frame. Round-3's 0.5·slabW/−60 STILL beheaded
          // the dome at default framing and sank the base behind the right
          // panel (AAA round 4 sev6) — pulled off the panel (0.46·slabW)
          // and down-screen to the slab lip (−35 keeps the base disc ~8
          // units clear); the rest of the fix is the lamp itself: the
          // builder's gooseneck now hunches the dome LOW over the desk
          // (backgrounds.ts round-4 note), because no legal desk anchor
          // could fit the old straight-mast dome between the top toolbar
          // and the board edge — ref1's golden key is the lamp in shot
          // pouring its pool, not an off-stage glow.
          position: lampAt,
          // scaled UNDER 1 so the brass dome clears the frame-top ray: at
          // full size only the stand entered the crop and the dome — the
          // golden-key icon itself — stayed beheaded above the frame
          // (probe-verified; down-screen is (+x,+z) here, and more +z would
          // park the base ON the board).
          scale: lampScale,
          // shade + spot aim at the DESK around the lamp's own foot, off the
          // board (lamp pass 2026-10-10). Every aim ON the slab printed a
          // pool on the diagram: the old one (0.42·slabW, 0.18·slabH), from
          // a shade hung over the slab only 39 units above it, was the
          // critic's "hot spot just right of Event bus" (+8.5 % over the
          // board median, .probes/lamp) and reached the cards. The aim point
          // sits LAMP_AIM_DIST along LAMP_BEARING, between the foot and the
          // shade (which the builder hangs farther out along the same
          // bearing), so the dome tips back toward its stem and the camera.
          boardCenter: [lampAt[0] + bx * LAMP_AIM_DIST, deskY, lampAt[2] + bz * LAMP_AIM_DIST],
          makeMat,
        })
        floor.add(lamp.group)
        if (lamp.lamp) {
          // The spot is the PERSISTENT practical (see practicalSpot): only
          // its parameters change here, never the scene's light count. It
          // stays shadowless (the key light owns shadows) and every
          // parameter is the lamp spec's own (backgrounds.ts buildDeskLamp):
          // a physically decaying desk lamp that lights its corner of the
          // desk. History: loop 4 replaced a tight 6.2 / 0.4-rad cone (a
          // saturated disc beside Event bus) with a wide decay-0 gradient
          // (0.85 rad, penumbra 1, 1.8-2.3) "warm on the top of the board" —
          // which was still a pool ON the diagram, lighting half the slab at
          // full strength with no falloff (the critic's disc on the cards,
          // lamp pass 2026-10-10). The pool now belongs to the desk.
          const spot = this.practicalSpot
          if (spot) {
            spot.color.set(lamp.lamp.color)
            spot.intensity = lamp.lamp.intensity
            spot.distance = lamp.lamp.distance
            spot.angle = lamp.lamp.angle
            spot.penumbra = lamp.lamp.penumbra
            spot.decay = lamp.lamp.decay
            // the lamp spec is FLOOR-local (the old spot was a child of
            // `floor`); the persistent spot lives in the scene, so lift both
            // ends into world space by the floor's own offset
            spot.position.set(...lamp.lamp.position).add(floor.position)
            spot.target.position.set(...lamp.lamp.target).add(floor.position)
            // no prop stands in the pool (loop 4: a leaf inside it read as a
            // glowing orange smear): the lamp's footprint (lampFoot, above)
            // covers it — a desk-side `avoid` box would not, placement's
            // desk fast path skips `avoid` for clearance <= 3
            spot.updateMatrixWorld()
            spot.target.updateMatrixWorld()
          }
        }
      }
    }
  }

  /** Decorative terrain fragments around the slab (FloorSpec3D.scatter): one
   * instanced mesh, block-shaded faces baked as vertex colors, deterministic
   * placement (same board → same scatter), fading with the 2D↔3D morph.
   * `grid-fracture` uses shallow rectangular cells which begin flush with the
   * retracted slab and dissolve into sparse pieces. */
  private addVoxelScatter(
    floor: THREE.Group,
    w: number,
    h: number,
    sc: NonNullable<FloorSpec3D['scatter']>,
    fractureBand = 0,
  ): void {
    const count = sc.count ?? 64
    const size = sc.size ?? 8
    const spread = sc.spread ?? 120
    const rise = sc.rise ?? 46
    const ps = this.theme3d?.pixelSnap ?? 1
    const interactive = sc.interactive === true
    const pattern = sc.pattern ?? 'cubes'
    const fracturedGrid = pattern === 'grid-fracture'
    const palette = this.palette!

    // unit cube with the block shading law baked per face: top bright,
    // camera-facing walls mid, side walls dark (instance color multiplies)
    const geo = new THREE.BoxGeometry(1, 1, 1)
    const normals = geo.getAttribute('normal')
    const shades = new Float32Array(normals.count * 3)
    for (let i = 0; i < normals.count; i++) {
      const ny = normals.getY(i)
      const nx = normals.getX(i)
      const f = ny > 0.5 ? 1 : ny < -0.5 ? 0.45 : Math.abs(nx) > 0.5 ? 0.6 : 0.78
      shades[i * 3] = f
      shades[i * 3 + 1] = f
      shades[i * 3 + 2] = f
    }
    geo.setAttribute('color', new THREE.BufferAttribute(shades, 3))

    const mat = new THREE.MeshBasicMaterial({ vertexColors: true })
    this.regFloorFade(mat, 1)
    const mesh = new THREE.InstancedMesh(geo, mat, count)
    mesh.frustumCulled = false // instance transforms exceed the unit-cube bounds
    if (interactive) mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)

    // deterministic LCG — a rebuild reproduces the exact same scatter
    let seed = 0x8b17c0de
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const snap = (value: number) => Math.round(value / ps) * ps
    const edgeInset = fracturedGrid ? fractureBand : 0
    const coreW = w - edgeInset * 2
    const coreH = h - edgeInset * 2
    const clustered = fracturedGrid || interactive
    const clusterCount = clustered
      ? fracturedGrid
        ? Math.max(12, Math.min(20, Math.round(count / 6)))
        : Math.max(8, Math.min(16, Math.round(count / 6)))
      : 0
    const clusterRows = clusterCount ? Math.ceil(count / clusterCount) : 0
    const clusters = Array.from({ length: clusterCount }, (_, index) => ({
      side: index % 4,
      along: 0.06 + rand() * 0.88,
      span: size * (fracturedGrid ? 2.5 + rand() * 3.8 : 1.5 + rand() * 2.2),
    }))
    const fragments = new Map<string, VoxelFragment>()
    const voxelIds: string[] = []
    const tint = new THREE.Color()
    const terrainColors = [
      palette.floorBg,
      mixColors(palette.floorBg, palette.floorGrid, 0.42),
      mixColors(palette.floorBg, palette.floorBorder, 0.58),
    ]
    for (let i = 0; i < count; i++) {
      let side: number
      let along: number
      let t: number
      let dist: number
      let dimensions: THREE.Vector3
      let homeY: number
      let rotationY = 0
      if (fracturedGrid) {
        const cluster = clusters[i % clusterCount]
        const row = Math.floor(i / clusterCount)
        t = Math.pow(Math.min(1, (row + rand() * 0.55) / Math.max(1, clusterRows - 0.35)), 1.55)
        side = cluster.side
        const extent = side === 0 || side === 2 ? coreW : coreH
        const alongMin = edgeInset
        along = Math.max(
          alongMin - size,
          Math.min(
            alongMin + extent + size,
            snap(alongMin + cluster.along * extent + (rand() - 0.5) * cluster.span * (0.45 + 1.7 * t)),
          ),
        )

        // Rectangular cells stay broad beside the intact surface, then shrink
        // and separate as the grid loses cohesion. A one-pixel gutter keeps
        // neighbouring pieces visibly distinct even in the dense first row.
        const alongCells = 1 + Math.floor(rand() * (t < 0.28 ? 4 : t < 0.68 ? 3 : 2))
        const acrossCells = 1 + Math.floor(rand() * (t < 0.24 ? 3 : 2))
        const tileAlong = Math.max(ps, snap(alongCells * size - ps))
        const tileAcross = Math.max(ps, snap(acrossCells * size - ps))
        const thickness = Math.max(ps, snap(ps * (1 + Math.floor(rand() * 2))))
        dimensions =
          side === 0 || side === 2
            ? new THREE.Vector3(tileAlong, thickness, tileAcross)
            : new THREE.Vector3(tileAcross, thickness, tileAlong)
        const crossSize = side === 0 || side === 2 ? dimensions.z : dimensions.x
        const jitter = (rand() - 0.5) * size * (0.25 + 1.2 * t)
        dist = snap(crossSize / 2 + Math.max(0, t * t * (edgeInset + spread) + jitter))
        const lift = t < 0.45 ? 0 : snap(rand() * rise * Math.pow((t - 0.45) / 0.55, 2))
        // Top faces start exactly level with the slab; only the sparsest cells
        // lift slightly, preserving the broken-surface reading from the brief.
        homeY = lift - thickness / 2
      } else if (interactive) {
        const cluster = clusters[i % clusterCount]
        const row = Math.floor(i / clusterCount)
        t = Math.min(1, (row + rand() * 0.55) / Math.max(1, clusterRows - 0.35))
        side = cluster.side
        const extent = side === 0 || side === 2 ? w : h
        along = Math.max(
          -size,
          Math.min(
            extent + size,
            snap(cluster.along * extent + (rand() - 0.5) * cluster.span * (0.55 + 1.6 * t)),
          ),
        )
        // The first row straddles the slab edge; successive rows detach into a
        // tapered trail. This reads as missing terrain instead of a uniform halo.
        dist = snap(-size * 0.22 + t * t * spread + rand() * size * (0.25 + 0.6 * t))
        const cube = Math.max(ps, Math.round(((0.55 + rand() * 0.9) * size * (1.1 - 0.6 * t)) / ps) * ps)
        const float = t < 0.42 || rand() < 0.68 ? 0 : rand() * rise * (0.25 + 0.75 * t)
        dimensions = new THREE.Vector3(cube, cube, cube)
        homeY = float + cube / 2
      } else {
        side = Math.floor(rand() * 4)
        along = rand() * (side === 0 || side === 2 ? w : h)
        t = rand() * rand()
        dist = 8 + t * spread
        const cube = Math.max(ps, Math.round(((0.55 + rand() * 0.9) * size * (1.1 - 0.6 * t)) / ps) * ps)
        const float = t < 0.42 || rand() < 0.68 ? 0 : rand() * rise * (0.25 + 0.75 * t)
        dimensions = new THREE.Vector3(cube, cube, cube)
        homeY = float + cube / 2
      }
      const x =
        side === 0 || side === 2
          ? along
          : side === 1
            ? w - edgeInset + dist
            : edgeInset - dist
      const z = side === 0 ? edgeInset - dist : side === 2 ? h - edgeInset + dist : along
      const id = `floor-fragment-${i}`
      const home = new THREE.Vector3(x, homeY, z)
      const transient = this.voxelTransient.get(id)
      const position = home.clone()
      if (transient) position.add(new THREE.Vector3(transient.dx, 0, transient.dz))
      rotationY = transient?.rotationY ?? rotationY
      const outward =
        side === 0
          ? new THREE.Vector2(0, -1)
          : side === 1
            ? new THREE.Vector2(1, 0)
            : side === 2
              ? new THREE.Vector2(0, 1)
              : new THREE.Vector2(-1, 0)
      const interactionSize = Math.max(size, Math.min(Math.max(dimensions.x, dimensions.z), size * 2))
      const fragment: VoxelFragment = {
        id,
        index: i,
        size: interactionSize,
        dimensions,
        home,
        position,
        rotationY,
        outward,
      }
      fragments.set(id, fragment)
      voxelIds.push(id)
      this.voxelQuaternion.setFromAxisAngle(this.voxelUp, rotationY)
      this.voxelScale.copy(dimensions)
      this.voxelMatrix.compose(position, this.voxelQuaternion, this.voxelScale)
      mesh.setMatrixAt(i, this.voxelMatrix)
      const colorRoll = rand()
      const css = fracturedGrid
        ? colorRoll < 0.88
          ? terrainColors[Math.floor(rand() * terrainColors.length)]
          : mixColors(palette.floorBg, sc.colors[Math.floor(rand() * sc.colors.length)], palette.dark ? 0.36 : 0.28)
        : sc.colors[i % sc.colors.length]
      tint.setStyle(colorAlpha(css).color)
      mesh.setColorAt(i, tint)
    }
    for (const id of this.voxelTransient.keys()) if (!fragments.has(id)) this.voxelTransient.delete(id)
    mesh.instanceMatrix.needsUpdate = true
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
    mesh.userData.voxelScatter = count // dev-probe marker
    mesh.userData.voxelIds = voxelIds
    mesh.userData.voxelInteractive = interactive
    mesh.userData.voxelPattern = pattern
    this.voxelScatter = { mesh, floor, fragments, interactive }
    if (interactive) this.pickables.push(mesh)
    floor.add(mesh)
  }

  private updateVoxelFragment(fragment: VoxelFragment): void {
    const live = this.voxelScatter
    if (!live) return
    const hoverScale = this.hoveredVoxelId === fragment.id ? 1.1 : 1
    this.voxelQuaternion.setFromAxisAngle(this.voxelUp, fragment.rotationY)
    this.voxelScale.copy(fragment.dimensions).multiplyScalar(hoverScale)
    this.voxelMatrix.compose(fragment.position, this.voxelQuaternion, this.voxelScale)
    live.mesh.setMatrixAt(fragment.index, this.voxelMatrix)
    live.mesh.instanceMatrix.needsUpdate = true
  }

  /** The connection under the pointer: its label shows WHOLE while it rests
   * there — the way an abbreviated or hidden label is read. */
  private setConnLabelHover(id: string | null): void {
    if (id === this.connLabelHoverId) return
    this.connLabelHoverId = id
    const framed = this.framedLabels
    const changed = framed && framed.scalers === this.connLabelScalers && !this.labelHold
      ? this.showConnLabels(hoverLabel(framed.labels, framed.shows, id, LABEL_SCREEN_GAP_PX))
      : this.resolveConnLabelVisibility()
    if (changed) this.requestCameraRender()
  }

  /** What the labels of the cables show at the current framing while the
   * pointer is elsewhere. Resolving all of them again for each wire the
   * pointer crosses took 45 ms on 200 shapes (CPU profile, 2026-12-24). */
  private framedLabels: { scalers: unknown; labels: ScreenLabel[]; shows: Map<string, ScreenLabelShow> } | null = null

  private setVoxelHover(id: string | null): void {
    if (id === this.hoveredVoxelId) return
    const live = this.voxelScatter
    const previous = this.hoveredVoxelId
    this.hoveredVoxelId = id
    if (live && previous) {
      const fragment = live.fragments.get(previous)
      if (fragment) this.updateVoxelFragment(fragment)
    }
    if (live && id) {
      const fragment = live.fragments.get(id)
      if (fragment) this.updateVoxelFragment(fragment)
    }
    this.requestRender()
  }

  private animateVoxel(id: string, to: THREE.Vector3, toRotation: number, hop: number, duration: number): void {
    const fragment = this.voxelScatter?.fragments.get(id)
    if (!fragment) return
    if (this.rig.prefersReducedMotion()) {
      fragment.position.copy(to)
      fragment.rotationY = toRotation
      this.updateVoxelFragment(fragment)
      this.requestRender()
      return
    }
    this.voxelAnimations.set(id, {
      from: fragment.position.clone(),
      to: to.clone(),
      fromRotation: fragment.rotationY,
      toRotation,
      hop,
      start: performance.now(),
      duration,
    })
    this.requestRender()
  }

  private kickVoxel(id: string): void {
    const fragment = this.voxelScatter?.fragments.get(id)
    if (!fragment) return
    const current = this.voxelTransient.get(id) ?? {
      dx: fragment.position.x - fragment.home.x,
      dz: fragment.position.z - fragment.home.z,
      rotationY: fragment.rotationY,
    }
    const step = Math.max(this.theme3d?.pixelSnap ?? 1, fragment.size * 1.35)
    const next = {
      dx: current.dx + fragment.outward.x * step,
      dz: current.dz + fragment.outward.y * step,
      rotationY: current.rotationY + Math.PI / 2,
    }
    this.voxelTransient.set(id, next)
    this.animateVoxel(
      id,
      new THREE.Vector3(fragment.home.x + next.dx, fragment.home.y, fragment.home.z + next.dz),
      next.rotationY,
      fragment.size * 1.4,
      360,
    )
  }

  private settleVoxel(id: string): void {
    const fragment = this.voxelScatter?.fragments.get(id)
    if (!fragment) return
    const current = this.voxelTransient.get(id) ?? {
      dx: fragment.position.x - fragment.home.x,
      dz: fragment.position.z - fragment.home.z,
      rotationY: fragment.rotationY,
    }
    const quarterTurn = Math.PI / 2
    current.rotationY = Math.round(fragment.rotationY / quarterTurn) * quarterTurn
    this.voxelTransient.set(id, current)
    this.animateVoxel(
      id,
      new THREE.Vector3(fragment.home.x + current.dx, fragment.home.y, fragment.home.z + current.dz),
      current.rotationY,
      0,
      220,
    )
  }

  private stepVoxelFragments(now: number): boolean {
    if (this.voxelAnimations.size === 0) return false
    const live = this.voxelScatter
    if (!live) {
      this.voxelAnimations.clear()
      return false
    }
    for (const [id, animation] of this.voxelAnimations) {
      const fragment = live.fragments.get(id)
      if (!fragment) {
        this.voxelAnimations.delete(id)
        continue
      }
      const t = Math.min(1, (now - animation.start) / animation.duration)
      const eased = designEase(t)
      fragment.position.set(
        animation.from.x + (animation.to.x - animation.from.x) * eased,
        animation.from.y + (animation.to.y - animation.from.y) * eased + Math.sin(Math.PI * t) * animation.hop,
        animation.from.z + (animation.to.z - animation.from.z) * eased,
      )
      fragment.rotationY = animation.fromRotation + (animation.toRotation - animation.fromRotation) * eased
      this.updateVoxelFragment(fragment)
      if (t >= 1) this.voxelAnimations.delete(id)
    }
    return this.voxelAnimations.size > 0
  }

  // ── platforms (standard groups) ────────────────────────────────────────────

  private buildPlatform(g: Group, plat: number): void {
    const palette = this.palette!
    const skin = this.skin!
    const r = this.groupRect(g)
    const selected = this.selectedIds.has(g.id)
    const blueprint = this.style.groups === 'blueprint'
    const district = this.sky ? skyPalette(this.style.scenery, palette.dark) : null
    const ground = district ? withAlpha(district.finishes.walk, district.platformOpacity) : null
    const unit = new THREE.Group()
    unit.position.set(r.x, 0, r.y)
    unit.userData.topY = plat
    unit.userData.rect = { ...r } // built geometry — fast-path resize detection
    unit.userData.groupSelected = selected // dev-probe marker

    const fill = this.shapes.plate(r.w, r.h, this.shapes.radius(14), this.surface('platform', g.fillTransparent ? withAlpha(palette.platformFill, 0) : ground ?? palette.platformFill, { depthWrite: false }))
    fill.position.y = plat
    fill.userData.pick = { kind: 'group', id: g.id } satisfies PickTarget
    if (this.renderProfile === 'lit') fill.receiveShadow = true
    unit.add(fill)
    this.pickables.push(fill)

    // selected group = the 2D selection stroke, drawn thicker (2D parity)
    const border = this.shapes.ringPlate(
      r.w,
      r.h,
      this.shapes.radius(14),
      blueprint ? (selected ? 3 : 2.5) : selected ? 2.5 : 1.5,
      this.surface('platformRing', selected ? skin.selection.stroke : (g.borderColor ??
        (district?.finishes.timber ?? palette.platformStroke)), { depthWrite: false }),
    )
    if (blueprint && !selected) blueprintBoundary(border.material as THREE.Material, r.w, r.h)
    border.position.y = plat + 0.1
    unit.add(border)

    // bottom accent bar (2D renderGroupBottomBar: tags mode only — the deduped
    // tag colors of the group's members, along the platform's south edge)
    if (this.bottomTab === 'tags') {
      const members = this.data.objects.filter((o) => g.objectIds.includes(o.id))
      const colors = resolveGroupBottomBarColors(
        members,
        this.data.tags,
        skin,
        this.bottomTab,
        this.activeTagGroupId,
      )
      const bb = skin.bottomBar
      this.addAccentBar(unit, colors, {
        x: 0,
        w: r.w,
        zTop: r.h - bb.height,
        y: plat + 0.15,
        h: bb.height,
        r: this.shapes.radius(14),
        opacity: bb.opacity,
      })
    }

    // mono uppercase label riding the board just above the plate (kit style),
    // with the group's technology icon on its left when one is set (2D header)
    const groupIconTex = g.icon
      ? techIconTexture(g, () => this.requestRender(), this.resolvedTheme)
      : null
    if (groupIconTex) {
      const iconMesh = new THREE.Mesh(
        new THREE.PlaneGeometry(14, 14),
        new THREE.MeshBasicMaterial({ map: groupIconTex, transparent: true, depthWrite: false, toneMapped: false }),
      )
      iconMesh.userData.techIcon = g.icon // dev-probe marker
      iconMesh.rotation.x = -Math.PI / 2
      iconMesh.position.set(9, plat + 0.25, -12)
      unit.add(iconMesh)
    }
    const label = this.addText({
      text: g.name.toUpperCase(),
      font: 'mono600',
      size: 10,
      color: district?.groupInk ?? colorAlpha(skin.groups.label).color,
      letterSpacing: 0.16,
      anchorX: 'left',
      anchorY: 'bottom',
    })
    label.position.set(groupIconTex ? 20 : 2, plat + 0.2, -6)
    unit.add(label)

    this.groupPlates.set(g.id, unit)
    this.root.add(unit)
  }

  // ── cards (actor / system / app / component) ───────────────────────────────

  /** Lit cards read as FROSTED GLASS slabs: REAL transmission, not an alpha
   * fake — an opacity of ~0.82 still reads as opaque ceramic with the plinth
   * never ghosting through. Transmission renders the
   * scene behind the wall through the milky glass (the walnut plinth and the
   * board show through, refracted); depthWrite stays on for card-vs-card
   * occlusion. PERF NOTE: any visible transmissive material adds three's
   * whole-scene transmission pre-pass — the lit-perf e2e gate decides whether
   * this stays or falls back to a baked milky-gradient cheat. */
  private frostedWall(css: string): THREE.MeshPhysicalMaterial {
    const milky = new THREE.Color(mixColors(css, '#FFFFFF', 0.35))
    if (this.qualityTier !== 'high') {
      // medium/low (incl. the SwiftShader CI heuristic): the transmission
      // pre-pass re-renders the whole scene (3240 calls vs the 1900 budget
      // at 200 nodes), and even an alpha cheat's 200 transparent walls hug
      // the 45 ms frame budget with overdraw — so this tier keeps a fully
      // OPAQUE milky wall (the ghosting only reads on 'high' anyway).
      // setQualityTier rebuilds across the 'high' boundary so materials
      // always match the tier.
      return new THREE.MeshPhysicalMaterial({
        color: milky,
        roughness: 0.42,
        metalness: 0,
        clearcoat: 0.5,
        clearcoatRoughness: 0.25,
        envMapIntensity: 0.7,
      })
    }
    return new THREE.MeshPhysicalMaterial({
      color: milky,
      transmission: 0.75,
      thickness: 8,
      ior: 1.45,
      attenuationColor: new THREE.Color('#F3E4CB'),
      attenuationDistance: 90,
      roughness: 0.45,
      metalness: 0,
      clearcoat: 0.5,
      clearcoatRoughness: 0.25,
      envMapIntensity: 0.55,
    })
  }

  private hasAmbientMotion = false

  private isBuildingCard(o: C4Object): boolean {
    return !this.sky && this.renderProfile === 'lit' && (this.style.cards === 'building' || this.style.cards === 'curtain-wall') && !this.isPersonActor(o)
  }

  private hasFacadeSpace(o: C4Object): boolean {
    return o.size.width >= 80 && o.size.height >= 60
  }

  private cardDepth(o: C4Object): number {
    if (this.sky) return this.isPersonActor(o) ? PERSON_HEIGHT : CARD_HEIGHT
    if (this.style.cards === 'drawn') return this.preset === 'iso' ? 22 : 17
    if (this.isBuildingCard(o)) return BUILDING_HEIGHT
    return CAMERA_PRESETS[this.preset].depth
  }

  private buildCard(o: C4Object, baseY: number, presetDepth: number): THREE.Group {
    const skin = this.skin!
    const palette = this.palette!
    const objSkin = skin.objects[o.type]
    const selected = this.selectedIds.has(o.id)
    const external = o.scope === 'external'
    const w = o.size.width
    const h = o.size.height
    // C4 person figure (skin renderStyle.actorShape): the same silhouette as
    // the 2D canvas, extruded; the text sits in the body under the head.
    const person = this.isPersonActor(o) ? personGeometry(0, 0, w, h) : null

    let cardBg = external ? objSkin.fillExternal : objSkin.fill
    // under the sky the district draws the building (sky/district.ts); this
    // unit carries its lettering, its marks and its hit box
    const roof = this.sky ? this.skyRoof(o) : null
    // Theme node spec: sanitized overrides for this card.
    const spec = roof ? null : this.theme3d?.objectSpec({
      id: o.id,
      type: o.type,
      name: o.name,
      fill: cardBg,
      selected,
      external,
      zBase: baseY,
      zTop: baseY + presetDepth,
    }) ?? null
    const building = this.isBuildingCard(o)
    const detailed = building && this.hasFacadeSpace(o)
    const { cards, card: tones = {} } = this.style
    const curtain = cards === 'curtain-wall'
    const sketch = !roof && cards === 'drawn' && this.renderProfile === 'lit'
    const stone = !roof && this.renderProfile === 'lit' ? palette.nightStone : null
    if (stone) cardBg = external ? stone.external : stone.face
    cardBg = spec?.materials?.top ?? cardBg
    if (sketch) cardBg = (external ? tones.external : tones.face) ?? cardBg

    if (roof) cardBg = roof.css

    // pixel-snap themes read chunky: snapped depth, near-sharp corners
    const ps = roof ? null : this.theme3d?.pixelSnap ?? null
    // Buildings use the selection ring without stretching their facades.
    const lift = selected && !building && !roof ? SELECTED_LIFT : 0
    let depth = presetDepth * (spec?.depthScale ?? 1) + lift
    if (ps) depth = Math.max(ps * 2, Math.round(depth / ps) * ps)
    const radius = spec?.cornerRadius ?? (ps ? Math.min(3, ps) : CARD_RADIUS)

    const borderColor = selected ? objSkin.strokeSelected : sketch ? (palette.dark ? '#C9AB84' : '#563B2B') : (spec?.materials?.border ?? objSkin.stroke)
    const wallMix = this.env3d?.shading?.wallMix ?? 1
    const derived = nodeWallColors(palette, cardBg, selected, wallMix)
    const walls = {
      front: spec?.materials?.wallFront ?? derived.front,
      side: spec?.materials?.wallSide ?? derived.side,
    }

    const unit = new THREE.Group()
    unit.userData.topY = baseY + depth // anchor dots ride the lifted top face
    unit.userData.lodSize = w // projected-width proxy for decoration LOD
    if (spec?.bob) {
      this.motionUnits.push({
        obj: unit,
        bob: { ...spec.bob, phase: (o.id.charCodeAt(0) ?? 0) / 41 },
      })
    }

    // floor shadow (kit: inset 2, offset 10/12, opacity .55) — a rounded-rect
    // SDF matching the slab footprint, so it reads seated, not an oval blob
    const shadowSoft = 12
    // a person casts the body's shadow (the head's is a small, soft extra the
    // rounded-rect SDF cannot follow — a box shadow would darken the empty
    // corners beside the head)
    const sh = person
      ? { w: person.bodyW, h: person.bodyH, r: person.shoulderR, cz: person.bodyY + person.bodyH / 2 }
      : { w, h, r: radius + 1, cz: h / 2 }
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(sh.w + 2 * shadowSoft, sh.h + 2 * shadowSoft),
      shadowMaterial(sh.w, sh.h, sh.r, palette.shadowColor, (selected ? 0.7 : 0.55) * (this.renderProfile === 'lit' ? 0.4 : 1), shadowSoft),
    )
    shadow.userData.shadowShape = 'roundedRect' // dev-probe marker
    shadow.rotation.x = -Math.PI / 2
    shadow.position.set(w / 2 + (selected ? 13 : 10), baseY + 0.3, sh.cz + (selected ? 16 : 12))
    // Keep the type legible at overview scale by trading the soft
    // contact shadow for the extra text draw on small cards.
    shadow.userData.lod = LOD_PRIMARY
    if (!roof) unit.add(shadow)

    // theme custom body: a billboard/GLTF asset replaces the slab;
    // the name stays as a readable flat label riding the board in front
    if (spec?.geometry) {
      const assetTop = this.tryAssetBody(unit, o, spec, baseY)
      if (assetTop !== null) {
        unit.userData.topY = assetTop
        const label = this.addText({
          text: `${o.name}\n[${objectTypeBadgeLabel(o.type)}]`,
          align: 'center',
          font: 'inter600',
          size: NAME_SIZE,
          color: colorAlpha(external ? objSkin.textExternal : objSkin.text).color,
          anchorX: 'center',
        })
        label.userData.lod = LOD_PRIMARY
        label.userData.cardContentRole = 'title'
        label.position.set(w / 2, baseY + 0.45, h + 10)
        unit.add(label)
        // asset bodies have no top face — the affordance rides the floor
        this.addExpandGlyph(unit, o, baseY + 0.45, {
          x: w - 26,
          z: 2,
          bg: mixColors(cardBg, objSkin.icon, 0.14),
          fg: objSkin.icon,
        })
        return unit
      }
    }

    // extruded slab: cap = border color (the top cap doubles as the 1px border
    // layer under the inset fill), sides = kit wall mix
    const capMat = this.surface('cardCap', borderColor)
    const cardLighting = !roof && this.renderProfile === 'lit' ? this.lighting3d : null
    const facadeHeight = detailed ? depth - CARD_CAP_HEIGHT : 0
    if (detailed) {
      const opts = { w, h, depth: facadeHeight, radius, id: o.id, external, kind: o.type }
      const facade = buildArchitecture(opts, this.slabGeoCache, this.slabGeoUsed, this.sceneTime, palette.dark, curtain)
      facade.position.y = baseY
      this.hasAmbientMotion = true
      facade.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
      this.pickables.push(facade)
      unit.add(facade)
    }
    const sideMat = cardLighting
      ? sketch ? this.surface('cardCap', tones.side ?? cardBg)
        : this.frostedWall(walls.front)
      : wallMaterial(
          walls.front,
          walls.side,
          ps ? { h: Math.max(ps * 2, Math.round((depth * 0.25) / ps) * ps), depth } : undefined,
        )
    if (sketch) penFinish(sideMat, palette.dark, w, h, depth, true)
    if (detailed || curtain) finishStudioLip(sideMat, tones.lip ?? stone?.edge)
    const body = person
      ? this.slab(w, h, radius, depth, capMat, sideMat, { key: 'person', build: () => personShape(w, h) })
      : this.slab(w, h, radius, depth - facadeHeight, capMat, sideMat)
    body.position.y = baseY + facadeHeight
    if (cardLighting) {
      body.castShadow = true
      body.receiveShadow = true
      body.userData.frosted = true // dev-probe marker (ref1 glass anatomy)
    }
    if (roof) this.addSkyHitBox(unit, o, baseY, w, depth, h)
    else unit.add(body)

    if (cardLighting && !sketch) {
      // A sidewalk or walnut plinth wider than
      // the slab so the dark base rims the card and shows through the
      // frosted walls. Height 2.6 (an ink head pointing at a card on a
      // group platform rises over it: Scene3D.inkHeadLift).
      const plinthMat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(tones.plinth ?? stone?.edge ?? (detailed ? '#BDAD98' : '#4E3A28')),
        roughness: 0.5,
        metalness: 0,
        clearcoat: 0.25,
        clearcoatRoughness: 0.3,
        envMapIntensity: 0.5,
      })
      const plinth = person
        ? this.slab(w, h, radius, 2.6, plinthMat, plinthMat, { key: 'person+7', build: () => personShape(w, h, 7) })
        : this.slab(w + 14, h + 14, radius + 5, 2.6, plinthMat, plinthMat)
      // the person outline is already in the card frame (offset around it)
      if (person) plinth.position.set(0, baseY, 0)
      else plinth.position.set(-7, baseY, -7)
      plinth.castShadow = true
      plinth.receiveShadow = true
      plinth.userData.plinth = true // dev-probe marker
      // close-up garnish: at 200-node fit-all the +1 color and +1 depth draw
      // per card blew the lit perf gate — the LOD system culls it with the
      // other secondary dressing once the card projects under 140 css px
      plinth.userData.lod = LOD_SECONDARY
      unit.add(plinth)
    }

    const topY = baseY + depth
    const borderW = selected ? 2 : 1
    const fillMat = this.surface('cardFill', cardBg)
    let fillPlate: THREE.Mesh
    if (person) {
      const geo = new THREE.ShapeGeometry(personShape(w, h, -borderW))
      geo.rotateX(-Math.PI / 2)
      fillPlate = new THREE.Mesh(geo, fillMat)
      fillPlate.position.set(0, topY + 0.15, 0)
    } else {
      const insetRadius = Math.max(this.shapes.radius(1), radius - borderW)
      if (sketch) penFinish(fillMat, palette.dark, w - 2 * borderW, h - 2 * borderW, insetRadius)
      if (detailed) finishLabelPlate(fillMat, w - 2 * borderW, h - 2 * borderW, insetRadius, curtain)
      fillPlate = this.shapes.plate(w - 2 * borderW, h - 2 * borderW, insetRadius, fillMat)
      fillPlate.position.set(borderW, topY + 0.15, borderW)
    }
    fillPlate.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
    if (this.renderProfile === 'lit') fillPlate.receiveShadow = true
    if (roof) fillPlate.geometry.dispose()
    else {
      unit.add(fillPlate)
      this.pickables.push(fillPlate)
    }

    // theme card opacity (clamped ≥ 0.35 by the sanitizer)
    const specOpacity = spec?.materials?.opacity
    if (specOpacity !== undefined && specOpacity < 1) {
      for (const m of [capMat, fillMat]) {
        m.transparent = true
        m.opacity = specOpacity
      }
      if (sideMat instanceof THREE.ShaderMaterial) {
        ;(sideMat.uniforms.uOpacity as THREE.IUniform<number>).value = specOpacity
      } else {
        sideMat.opacity = specOpacity
      }
      sideMat.transparent = true
    }

    // theme edge glow: a thin bright rim riding the top face (neon signature)
    if (spec?.edgeGlow) {
      const gw = spec.edgeGlow.width ?? 1.5
      const glowMat = this.surface('glow', spec.edgeGlow.color, { depthWrite: false })
      const glow = person
        ? personRing(w, h, 1, 1 - gw, glowMat)
        : this.shapes.ringPlate(w + 2, h + 2, radius + 1, gw, glowMat)
      if (person) glow.position.set(0, topY + 0.22, 0)
      else glow.position.set(-1, topY + 0.22, -1)
      glow.userData.edgeGlow = true // dev-probe marker
      unit.add(glow)
    }

    // selection ring (kit: 4px accent @15% around the card)
    if (selected) {
      const ringCss = roof ? skyPalette(this.style.scenery).wires.signal : withAlpha(objSkin.strokeSelected, 0.15)
      const ringMat = this.surface('selectionRing', ringCss, { depthWrite: false })
      const ring = person
        ? personRing(w, h, 4, 0, ringMat)
        : this.shapes.ringPlate(w + 8, h + 8, this.shapes.radius(radius + 4), 4, ringMat)
      if (person) ring.position.set(0, topY + 0.1, 0)
      else ring.position.set(-4, topY + 0.1, -4)
      unit.add(ring)
    }

    const z = topY + 0.3 // content layer

    // Reserve space for the name before fitting secondary information.
    // On short cards fit the icon, name and type together as on a roof.
    const sub = this.data.detailsOnHover ? '' : objectShortDescription(o) ?? ''
    const textMaxW = Math.max(1, person ? personTextBox(person).width : w - 18)
    const firstTop = person
      ? 38 + personContentTop({ width: w, height: h, descriptionLines: 0, titleSize: NAME_SIZE * 3 })
      : Math.min(38, Math.max(6, h - 24))
    const lastBottom = Math.max(firstTop + 1, h - 31)
    const available = lastBottom - firstTop
    const title = fitTitle(o.name, textMaxW, available)
    const titleH = title.height * title.scale
    const remaining = available - titleH - DESCRIPTION_TO_TYPE_BADGE_GAP
    const describe = (maxLines: number, maxHeight?: number) => fitObjectDescription({
      text: roof || remaining >= 11 ? sub : '', maxWidth: textMaxW, measureText: inkWidth, maxHeight, maxLines, baseSize: DESCRIPTION_SIZE,
    })
    let fittedDescription = describe(roof || remaining < 24 ? 1 : 2, roof ? undefined : remaining)
    // on a roof a second line takes its room from the name
    if (roof && fittedDescription.truncated) fittedDescription = describe(2)
    const descriptionH = fittedDescription.lines.length * fittedDescription.lineHeight
    const rowHeight = Math.max(titleH, Math.min(titleH * 1.48, available - descriptionH - (descriptionH ? 3 : 0)))
    const free = Math.max(0, available - rowHeight - descriptionH - (descriptionH ? 3 : 0))
    const content = objectContentLayout({ x: 0, y: 0, width: w, height: h, contentTop: firstTop - 38 + free * .36 })
    const titleTop = content.titleTopY
    content.descriptionTopY = titleTop + rowHeight + 3
    // Give the type its own row at every title LOD. When the description
    // drops out, enlarge the badge only within the space the name can spare.
    const typeLabel = objectTypeBadgeLabel(o.type)
    const badgeRoom = (person ? person.bodyW : w) - CARD_PAD_X * 2
    const pillW = inkWidth(typeLabel, PILL_SIZE) + 14
    const fitRows = !!roof || h - firstTop < 49 || pillW > badgeRoom
    const pillX = (w - pillW) / 2
    const compactTop = person ? firstTop : Math.max(titleTop - 1, 6)
    const badgeBottom = content.typeBadgeTopY + PILL_H
    const compactScale = Math.max(1, Math.min(1.65, badgeRoom / pillW,
      (badgeBottom - compactTop - titleH - DESCRIPTION_TO_TYPE_BADGE_GAP) / PILL_H))
    const titleSpace: TitleSpace = {
      height: title.height, xRoom: textMaxW / title.width, baseScale: title.scale,
      top: titleTop, bottom: titleTop + rowHeight,
      compactTop,
      compactBottom: badgeBottom - PILL_H * compactScale - DESCRIPTION_TO_TYPE_BADGE_GAP,
    }
    const descriptionWidth = fitRows ? Math.max(0, ...fittedDescription.lines.map(line => inkWidth(line, fittedDescription.fontSize))) : 0
    const looks = !fitRows ? null : ROOF_STAGES.map((stage) => roofLook(
      stage,
      { top: person ? firstTop : 6, bottom: h - 7, width: textMaxW },
      { icon: !person, title, description: descriptionH, descriptionWidth, badge: PILL_H, badgeWidth: pillW },
    ))
    const spread = roofPlacer(looks, content.centerX)
    const onIcon = ({ icon }: RoofLook) => icon && { z: icon.z, sx: icon.size / 20 }
    const typeColor = roof ? roof.mark : external ? objSkin.iconExternal : objSkin.icon
    const techTex = o.icon ? this.objectIcon(o) : null
    // The 20-px icon tile is the base design at every framing (user decision
    // 2026-10-10: the grow/hide badge rule of pass "labels" is gone).
    unit.userData.hasTech = !!o.icon
    if (techTex) {
      const glyph = new THREE.Mesh(
        new THREE.PlaneGeometry(20, 20),
        new THREE.MeshBasicMaterial({ map: techTex, transparent: true, depthWrite: false, toneMapped: false }),
      )
      // a person carries its technology icon in its head (2D parity)
      const iconAt = person ? { x: person.headCx, z: person.headCy } : { x: content.centerX, z: content.iconCenterY }
      glyph.userData.techIcon = o.icon
      glyph.userData.cardContentRole = 'icon'
      glyph.userData.cardContentAnchor = iconAt
      glyph.userData.lod = LOD_PRIMARY
      glyph.rotation.x = -Math.PI / 2
      glyph.position.set(iconAt.x, z + 0.1, iconAt.z)
      if (person && roof) glyph.scale.setScalar(Math.max(1, (person.headR * 1.3) / 20))
      else spread(glyph, onIcon)
      unit.add(glyph)
    } else if (person) {
      // no type glyph — the figure is the icon
    } else if (o.type === 'actor') {
      const actorTex = iconTexture('user', typeColor)
      if (actorTex) {
        const glyph = new THREE.Mesh(
          new THREE.PlaneGeometry(20, 20),
          new THREE.MeshBasicMaterial({ map: actorTex, transparent: true, depthWrite: false, toneMapped: false }),
        )
        glyph.userData.cardContentRole = 'icon'
        glyph.userData.cardContentAnchor = { x: content.centerX, z: content.iconCenterY }
        glyph.userData.lod = LOD_PRIMARY
        glyph.rotation.x = -Math.PI / 2
        glyph.position.set(content.centerX, z + 0.1, content.iconCenterY)
        spread(glyph, onIcon)
        unit.add(glyph)
      }
    } else {
      const iconCircle = this.shapes.plate(20, 20, this.shapes.radius(10), this.surface('chrome', typeColor, { depthWrite: false }))
      iconCircle.userData.cardContentRole = 'icon'
      iconCircle.userData.cardContentAnchor = { x: content.centerX, z: content.iconCenterY }
      iconCircle.userData.lod = LOD_PRIMARY
      iconCircle.position.set(content.centerX - 10, z, content.iconCenterY - 10)
      spread(iconCircle, onIcon, { w: 20, h: 20 })
      unit.add(iconCircle)
      const iconLetters: Record<string, string> = { system: 'S', app: 'A', component: 'C' }
      const iconLetter = this.addText({
        text: iconLetters[o.type] ?? '?',
        font: 'inter600',
        size: 10,
        color: roof ? roof.css : colorAlpha(skin.connections.labelBg).color,
        anchorX: 'center',
        anchorY: 'middle',
      })
      iconLetter.userData.cardContentRole = 'iconLetter'
      iconLetter.userData.cardContentAnchor = { x: content.centerX, z: content.iconCenterY }
      iconLetter.userData.lod = LOD_PRIMARY
      iconLetter.position.set(content.centerX, z + 0.1, content.iconCenterY + 0.5)
      spread(iconLetter, onIcon)
      unit.add(iconLetter)
    }

    // name + sub (DS: name 13/650, sub 10.5 subtle; left of the tile)
    const nameInk = external ? objSkin.textExternal : objSkin.text
    const name = this.addText({
      text: title.text,
      font: roof && this.style.scenery === 'sketch' ? 'hand' : 'inter600',
      size: NAME_SIZE,
      color: roof ? roof.ink : sketch ? (palette.dark ? '#FFF6DD' : '#24130F') : ensureContrast(nameInk, cardBg, LIT_SMALL_INK_CONTRAST),
      anchorX: 'center',
      anchorY: 'middle',
      align: 'center',
      lineHeight: TITLE_STEP,
    })
    name.userData.cardContentRole = 'title'
    name.userData.cardContentAnchor = { x: content.centerX, z: content.titleTopY }
    name.userData.cardContentTruncated = title.abbreviated
    name.userData.titleSpace = titleSpace
    name.userData.lod = LOD_PRIMARY
    name.position.set(content.centerX, z, titleTop + titleH * .5)
    spread(name, (look) => look.title)
    unit.add(name)

    if (fittedDescription.lines.length) {
      // lit: the studio subtitle grey #9A958C is 2.98:1 on the #FFFFFF card
      // (WCAG formula, computed 2026-10-08) — floored at AAA
      // (LIT_SMALL_INK_CONTRAST) against the card fill; the AA floor still
      // read near-white on cream at 10.5 px (loop 4 r3 workbench-labels.png)
      const subCss = roof ? roof.quiet : external ? objSkin.descriptionExternal : objSkin.description
      const subColor = this.renderProfile === 'lit' && !roof
        ? ensureContrast(subCss, colorAlpha(cardBg).color, LIT_SMALL_INK_CONTRAST)
        : subCss
      const subText = this.addText({
        text: fittedDescription.lines.join('\n'),
        font: 'inter400',
        size: fittedDescription.fontSize,
        color: colorAlpha(subColor).color,
        anchorX: 'center',
        maxWidth: textMaxW,
        lineHeight: 1.15,
        align: 'center',
      })
      subText.userData.cardContentRole = 'description'
      subText.userData.cardContentAnchor = { x: content.centerX, z: content.descriptionTopY }
      subText.userData.cardContentLineCount = fittedDescription.lines.length
      subText.userData.cardContentFontSize = fittedDescription.fontSize
      subText.userData.cardContentTruncated = fittedDescription.truncated
      subText.userData.lod = LOD_SECONDARY
      subText.position.set(content.centerX, z, content.descriptionTopY)
      spread(subText, ({ description }) => description && { z: description.z - descriptionH * description.sx / 2, sx: description.sx })
      unit.add(subText)
    }

    // Compact shape-type badge. Technology stays represented by the icon and
    // perspective bars; this identity line is stable and localized like 2D.
    {
      const badgeLayout = { width: pillW, cx: content.centerX, bottom: badgeBottom, compactScale }
      const chip = roof ? roof.chip.bg : tones.badge ?? objSkin.badgeBg
      const pill = this.shapes.plate(pillW, PILL_H, this.shapes.radius(roof?.chip.radius ?? PILL_RADIUS), this.surface('chrome', chip, { depthWrite: false }))
      pill.userData.cardContentRole = 'typeBadge'
      pill.userData.cardContentAnchor = { x: content.centerX, z: content.typeBadgeTopY }
      pill.userData.badgeLayout = badgeLayout
      pill.userData.lod = LOD_PRIMARY
      pill.position.set(pillX, z, content.typeBadgeTopY)
      spread(pill, ({ badge }) => badge, { w: pillW, h: PILL_H })
      unit.add(pill)
      const pillText = this.addText({
        text: typeLabel,
        font: 'inter600',
        size: PILL_SIZE,
        // lit: floored on the pill it sits on (loop 4 r3: "the 'App' pill is
        // pale pink on cream" — #56524C on #F1EFEB is 6.9:1, the warm key
        // light lifts the pill further)
        color:
          roof ? roof.chip.text : this.renderProfile === 'lit'
            ? colorAlpha(ensureContrast(objSkin.badgeText, colorAlpha(chip).color, LIT_SMALL_INK_CONTRAST)).color
            : objSkin.badgeText,
        anchorX: 'center',
        anchorY: 'middle',
      })
      pillText.userData.cardContentRole = 'typeBadgeText'
      pillText.userData.cardContentAnchor = { x: content.centerX, z: content.typeBadgeTopY + PILL_H / 2 }
      pillText.userData.badgeLayout = badgeLayout
      pillText.userData.lod = LOD_PRIMARY
      pillText.position.set(content.centerX, z + 0.1, content.typeBadgeTopY + PILL_H / 2 + 0.5)
      spread(pillText, ({ badge }) => badge && { z: badge.z + 0.5 * badge.sx, sx: badge.sx })
      unit.add(pillText)
      // lit connection labels keep off the chip and the title (a floated
      // 'notifies' plate printed over Rollup worker's 'App' chip — view3d
      // quality loop 2, round 2, city-wide.png)
    }
    const titleW = Math.min(textMaxW, title.width * Math.max(title.scale, rowHeight / title.height))
    this.cardTextRects.set(o.id, [
      {
        x: content.centerX - pillW * compactScale / 2, y: badgeBottom - PILL_H * compactScale,
        w: pillW * compactScale, h: PILL_H * compactScale,
      },
      { x: content.centerX - titleW / 2, y: titleTop, w: titleW, h: rowHeight },
    ])

    // bottom accent bar — ONLY while a BottomBar "color by" tab is active, the
    // 2D engine's exact rule (no tab → no bar; deliberately no always-on tech
    // strip). Same shared color resolution (tags
    // segmented / technologies / status), same skin height + opacity.
    if (this.bottomTab) {
      const colors = resolveObjectBottomBarColors(
        o,
        this.data.tags,
        skin,
        this.bottomTab,
        this.activeTagGroupId,
      )
      const bb = skin.bottomBar
      // a person's spans its body (2D parity)
      this.addAccentBar(unit, colors, {
        x: (person ? person.bodyX : 0) + borderW,
        w: (person ? person.bodyW : w) - 2 * borderW,
        zTop: h - bb.height - borderW,
        y: z,
        h: bb.height,
        r: Math.max(0, (person ? person.footR : radius) - borderW),
        opacity: bb.opacity,
      })
    }

    // expand-into-lower-level affordance, mirroring the type tile top-right
    // (a person's top-right corner is empty air: it rides the right shoulder)
    this.addExpandGlyph(unit, o, z, {
      x: (person ? person.bodyX + person.bodyW : w) - CARD_PAD_X - 26,
      z: person ? person.bodyY + person.shoulderR * 0.5 : CARD_PAD_Y + 2,
      bg: mixColors(cardBg, typeColor, 0.14),
      fg: typeColor,
    })

    return unit
  }

  private objectIcon(o: C4Object) {
    const tile = !!this.sky && this.style.scenery === 'atlas'
    return techIconTexture(o, () => this.requestRender(), tile ? 'light' : this.resolvedTheme, tile)
  }

  /** Paint and lettering of a roof of the sky world. */
  private skyRoof(o: C4Object) {
    const theme = skyThemeKey(this.style.scenery)
    const role = o.id === this.skyHub ? 'api' : o.scope === 'external' ? 'guest' : 'roof'
    return roofPaint(theme, role, this.resolvedTheme === 'dark')
  }

  /** What the pointer meets of a building the district draws. It grows with
   * the floors that part, so that they never slip away from the pointer. */
  private addSkyHitBox(unit: THREE.Group, o: C4Object, baseY: number, w: number, height: number, d: number): void {
    const radius = o.type === 'store' ? drumRadius(o.size) : 0
    const geometry = radius ? new THREE.CylinderGeometry(radius, radius, height, 24) : new THREE.BoxGeometry(w, height, d)
    const box = new THREE.Mesh(geometry.translate(0, height / 2, 0), new THREE.MeshBasicMaterial({ visible: false }))
    box.position.set(w / 2, baseY, d / 2)
    box.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
    box.userData.skyBody = true // dev-probe marker
    unit.userData.skyBox = { box, baseY, height }
    unit.add(box)
    this.pickables.push(box)
  }

  /** A database has a round lid, with the same detail levels as a building. */
  private buildSkyDrum(o: C4Object, baseY: number): THREE.Group {
    const skin = this.skin!
    const { width: w, height: h } = o.size
    const cx = w / 2, cz = h / 2, top = baseY + DRUM_H
    const roof = this.skyRoof(o)
    const radius = drumRadius(o.size)
    const unit = new THREE.Group()
    unit.userData.topY = baseY + 0.6
    unit.userData.lodSize = w
    unit.userData.nodeKind = 'store'
    const techName = orderedTechnologyUsages(o.technologyUsages, o.technologyUsageOrder)[0]?.snapshot.name
    unit.userData.hasTech = !!o.icon || !!techName
    this.addSkyHitBox(unit, o, baseY, w, DRUM_H, h)
    const texture = o.icon ? this.objectIcon(o) : iconTexture('database', roof.mark)
    // a long name reads larger on two lines, a short one leaves the mark more room
    const caption = storeTagText(o)
    const title = lidTitle(caption, radius)
    const sub = fitObjectDescription({
      text: this.data.detailsOnHover ? '' : objectShortDescription(o) ?? '', maxWidth: radius * 1.58, measureText: inkWidth, maxLines: 2,
    })
    const summary = {
      width: Math.max(0, ...sub.lines.map(line => inkWidth(line, sub.fontSize))),
      height: sub.lineHeight * sub.lines.length,
    }
    const type = objectTypeBadgeLabel(o.type)
    // Less padding on the small circular face keeps the type legible.
    const chip = { width: inkWidth(type, PILL_SIZE) + 7, height: PILL_H - 3 }
    const looks = ROOF_STAGES.map(stage => lidDetails(stage, radius, title, summary, chip))
    const spread = roofPlacer(looks, cx, cz)
    if (texture) {
      const badge = new THREE.Mesh(
        new THREE.PlaneGeometry(20, 20),
        new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false, toneMapped: false }),
      )
      if (o.icon) badge.userData.techIcon = o.icon
      badge.userData.drumBadge = true // dev-probe marker (nodeFaces)
      badge.userData.lod = LOD_PRIMARY
      spread(badge, ({ icon }) => icon && { z: icon.z, sx: icon.size / 20 })
      badge.rotation.x = -Math.PI / 2
      badge.position.set(cx, top + 0.4, cz)
      unit.add(badge)
    }
    const text = this.addText({
      text: title.text, font: this.style.scenery === 'sketch' ? 'hand' : 'inter600', size: NAME_SIZE, color: roof.ink,
      anchorX: 'center', anchorY: 'middle', align: 'center', lineHeight: TITLE_STEP,
    })
    text.userData.storeTag = 'text'
    text.userData.lod = LOD_PRIMARY
    spread(text, look => look.title)
    text.position.set(cx, top + 0.4, cz)
    unit.add(text)
    if (sub.lines.length) {
      const note = this.addText({
        text: sub.lines.join('\n'), size: sub.fontSize, font: 'inter400', color: roof.quiet,
        anchorX: 'center', anchorY: 'middle', align: 'center', lineHeight: 1.15,
      })
      note.userData.cardContentRole = 'description'
      note.userData.lod = LOD_SECONDARY
      note.position.set(cx, top + 0.4, cz)
      spread(note, look => look.description)
      unit.add(note)
    }
    const pill = this.shapes.plate(chip.width, chip.height, this.shapes.radius(roof.chip.radius), this.surface('chrome', roof.chip.bg, { depthWrite: false }))
    pill.userData.cardContentRole = 'typeBadge'
    pill.userData.lod = LOD_PRIMARY
    pill.position.set(cx, top + 0.4, cz)
    spread(pill, look => look.badge, { w: chip.width, h: chip.height })
    unit.add(pill)
    const label = this.addText({
      text: type, size: PILL_SIZE, font: 'inter600', color: roof.chip.text, anchorX: 'center', anchorY: 'middle',
    })
    label.userData.cardContentRole = 'typeBadgeText'
    label.userData.lod = LOD_PRIMARY
    label.position.set(cx, top + 0.5, cz)
    spread(label, look => look.badge)
    unit.add(label)
    if (this.bottomTab) {
      const colors = resolveObjectBottomBarColors(o, this.data.tags, skin, this.bottomTab, this.activeTagGroupId)
      colors.forEach((color, i) => {
        const share = (Math.PI * 2) / colors.length
        const arc = new THREE.Mesh(
          new THREE.CylinderGeometry(radius + 1.4, radius + 1.4, 5, 48, 1, true, i * share, share),
          this.surface('drumBand', color, { side: THREE.DoubleSide }),
        )
        arc.position.set(cx, top - 3, cz)
        arc.userData.accentBar = color
        unit.add(arc)
      })
    }
    if (this.selectedIds.has(o.id)) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(radius + 0.5, radius + 4.5, 48),
        this.surface('selectionRing', skyPalette(this.style.scenery).wires.signal, { depthWrite: false }),
      )
      ring.rotation.x = -Math.PI / 2
      ring.position.set(cx, top + 0.2, cz)
      unit.add(ring)
    }
    this.addExpandGlyph(unit, o, baseY + 0.45, { x: cx + padRadius(o) * 0.62, z: cz - padRadius(o) * 0.62 - 26, bg: roof.chip.bg, fg: roof.chip.text })
    return unit
  }

  /** Segmented bottom accent bar (2D renderObjectBottomBar's geometry): equal
   * splits across the width, outer bottom corners rounded, laid flat on the
   * card face. Used by cards and group platforms; stores band the drum. */
  private addAccentBar(
    unit: THREE.Group,
    colors: string[],
    box: { x: number; w: number; zTop: number; y: number; h: number; r: number; opacity: number },
  ): void {
    if (colors.length === 0) return
    const segW = box.w / colors.length
    for (let i = 0; i < colors.length; i++) {
      const first = i === 0
      const last = i === colors.length - 1
      const mat = this.surface('accentBar', colors[i], { depthWrite: false })
      if (box.opacity < 1) {
        mat.transparent = true
        mat.opacity *= box.opacity
      }
      const seg = this.shapes.plate(
        last ? box.w - segW * i : segW,
        box.h,
        { tl: 0, tr: 0, br: last ? box.r : 0, bl: first ? box.r : 0 },
        mat,
      )
      seg.position.set(box.x + i * segW, box.y, box.zTop)
      seg.userData.accentBar = colors[i]
      seg.userData.lod = LOD_SECONDARY
      unit.add(seg)
    }
  }

  /** Corner expand glyph — the 3D twin of the 2D tile's Expand button
   * (Model Viewer drill affordance; only objects the host listed in
   * `expandableIds` get one, so the editor never shows it). Pickable: a
   * single click drills via PickTarget 'expand'. LOD tier PRIMARY — it hides
   * with the other small decorations (and an invisible glyph is
   * not clickable: pickClient skips invisible hits). */
  private addExpandGlyph(
    unit: THREE.Group,
    o: C4Object,
    y: number,
    at: { x: number; z: number; bg: string; fg: string },
  ): void {
    if (!this.expandableIds.has(o.id)) return
    const BTN = 26
    const plate = this.shapes.plate(BTN, BTN, this.shapes.radius(8), this.surface('chrome', at.bg, { depthWrite: false }))
    plate.position.set(at.x, y, at.z)
    plate.userData.pick = { kind: 'expand', id: o.id } satisfies PickTarget
    plate.userData.lod = LOD_PRIMARY
    plate.userData.expandGlyph = true // dev-probe marker (e2e)
    unit.add(plate)
    this.pickables.push(plate)
    const tex = iconTexture('expand', at.fg)
    if (tex) {
      const icon = new THREE.Mesh(
        new THREE.PlaneGeometry(15, 15),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false }),
      )
      icon.userData.lod = LOD_PRIMARY
      icon.rotation.x = -Math.PI / 2
      icon.position.set(at.x + BTN / 2, y + 0.1, at.z + BTN / 2)
      unit.add(icon)
    }
  }

  // ── standees (store → database drum) ───────────────────────────────────────

  private buildStandee(o: C4Object, baseY: number): THREE.Group {
    if (this.sky) return this.buildSkyDrum(o, baseY)
    const skin = this.skin!
    const radius = drumRadius(o.size)
    const padR = padRadius(o)
    const palette = this.palette!
    const objSkin = skin.objects.store
    const selected = this.selectedIds.has(o.id)
    const w = o.size.width
    const h = o.size.height
    const cx = w / 2
    const cz = h / 2
    const lift = selected ? SELECTED_LIFT * 0.5 : 0
    const techName = orderedTechnologyUsages(o.technologyUsages, o.technologyUsageOrder)[0]?.snapshot.name
    const { store: tones = {} } = this.style
    let drumTint = tones.ownFill ? (o.scope === 'external' ? objSkin.fillExternal : objSkin.fill)
      : techColor(skin, techName) ?? objSkin.icon

    // Theme node spec for the standee: tint + spin/bob.
    const spec = this.theme3d?.objectSpec({
      id: o.id,
      type: o.type,
      name: o.name,
      fill: drumTint,
      selected,
      external: o.scope === 'external',
      zBase: baseY,
      zTop: baseY + DRUM_H,
    }) ?? null
    drumTint = spec?.materials?.top ?? drumTint

    const unit = new THREE.Group()
    unit.userData.topY = baseY + 0.6 // anchors sit on the pad, not the drum
    unit.userData.lodSize = w // projected-width proxy for decoration LOD
    if (spec?.bob || spec?.spin) {
      this.motionUnits.push({
        obj: unit,
        ...(spec.bob ? { bob: { ...spec.bob, phase: (o.id.charCodeAt(0) ?? 0) / 41 } } : {}),
        // spinObj is attached below once the drum mesh exists
      })
    }

    // pixel-snap themes: the drum reads as a chunky low-poly OCTAGON standee —
    // flat-shaded facets (voxel look), every disc/ring matching its 8 sides.
    // theta0 keeps a facet centered toward the decal side (+Z), and the circle
    // geometries share the vertex set (circle t = drum t − 90°, both mod 45°).
    const pixel = this.theme3d?.pixelSnap != null
    const radial = pixel ? 8 : 48
    const theta0 = pixel ? -Math.PI / 8 : 0

    // footprint pad + shadow
    const pad = new THREE.Mesh(new THREE.CircleGeometry(padR, radial, theta0), this.surface('pad', palette.padFill, { depthWrite: false }))
    pad.rotation.x = -Math.PI / 2
    pad.position.set(cx, baseY + 0.2, cz)
    pad.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
    unit.add(pad)
    this.pickables.push(pad)
    const padRing = new THREE.Mesh(new THREE.RingGeometry(padR - 1, padR, radial, 1, theta0), this.surface('padRing', palette.padBorder, { depthWrite: false }))
    padRing.rotation.x = -Math.PI / 2
    padRing.position.set(cx, baseY + 0.25, cz)
    unit.add(padRing)
    if (this.renderProfile === 'lit') {
      // the drum's key-light shadow starts AT the drum: a pad that did not
      // receive cut the first 13 units of it (padR − radius) out of every
      // drum's shadow, which then began past a lit cream ring — the critic's
      // "drop shadows far from their casters" (lamp pass 2026-10-10)
      pad.receiveShadow = true
      padRing.receiveShadow = true
    }

    const sh = colorAlpha(palette.shadowColor)
    // lit profile: the REAL key-light shadow carries the drum — the SDF blob
    // only hints contact, so it shrinks and recenters (at full size it reads
    // as an oversized offset coffee stain)
    const litSdf = this.renderProfile === 'lit'
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(padR * (litSdf ? 1.7 : 2.2), padR * (litSdf ? 1.7 : 2.2)),
      new THREE.MeshBasicMaterial({ color: sh.color, transparent: true, opacity: sh.alpha * (litSdf ? 0.3 : 0.75), alphaMap: blobTexture(), depthWrite: false, toneMapped: false }),
    )
    shadow.rotation.x = -Math.PI / 2
    shadow.position.set(cx + (litSdf ? 3 : 7), baseY + 0.15, cz + (litSdf ? 3 : 7))
    unit.add(shadow)

    // theme custom body: replaces the drum, keeps pad + shadow +
    // a readable flat name label riding the board in front
    if (spec?.geometry) {
      const assetTop = this.tryAssetBody(unit, o, spec, baseY + lift)
      if (assetTop !== null) {
        const label = this.addText({
          text: o.name,
          font: 'inter600',
          size: 12,
          color: colorAlpha(objSkin.text).color,
          anchorX: 'center',
        })
        label.position.set(cx, baseY + 0.45, h + 10)
        unit.add(label)
        // asset bodies have no drum/pad face — the affordance rides the floor
        this.addExpandGlyph(unit, o, baseY + 0.45, {
          x: w - 26,
          z: 2,
          bg: mixColors(skin.connections.labelBg, drumTint, 0.2),
          fg: objSkin.icon,
        })
        return unit
      }
    }

    const drumLighting = this.renderProfile === 'lit' ? this.lighting3d : null
    let drum: THREE.Mesh
    if (drumLighting) {
      const shell = tones.ownFill ? drumTint : tones.shell ?? palette.nightStone?.face ?? '#62595a'
      drum = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, DRUM_H, 48, 1, true, theta0),
        litSurface('drum', shell, {}, drumLighting),
      )
      drum.castShadow = true
      drum.receiveShadow = true
    } else {
      // drum body — kit cos-law shading baked as vertex colors. Pixel-snap
      // themes get HARD facets instead: non-indexed triangles, each colored by
      // its facet's center angle (snapped to the 45° octagon steps), so the
      // shading posterizes into 8 flat faces rather than a smooth sweep.
      const drumContrast = this.env3d?.shading?.drumContrast ?? 1
      const drumGeo: THREE.BufferGeometry = pixel
        ? new THREE.CylinderGeometry(radius, radius, DRUM_H, radial, 1, true, theta0).toNonIndexed()
        : new THREE.CylinderGeometry(radius, radius, DRUM_H, radial, 1, true, theta0)
      const pos = drumGeo.getAttribute('position')
      const colors = new Float32Array(pos.count * 3)
      const c = new THREE.Color()
      if (pixel) {
        for (let i = 0; i < pos.count; i += 3) {
          const vx = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3
          const vz = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3
          const theta = Math.round(((Math.atan2(-vx, vz) * 180) / Math.PI) / 45) * 45
          c.setStyle(colorAlpha(drumFaceColor(palette, theta, drumContrast)).color)
          for (let k = i; k < i + 3; k++) {
            colors[k * 3] = c.r
            colors[k * 3 + 1] = c.g
            colors[k * 3 + 2] = c.b
          }
        }
      } else {
        for (let i = 0; i < pos.count; i++) {
          const vx = pos.getX(i)
          const vz = pos.getZ(i)
          const theta = (Math.atan2(-vx, vz) * 180) / Math.PI
          c.setStyle(colorAlpha(drumFaceColor(palette, theta, drumContrast)).color)
          colors[i * 3] = c.r
          colors[i * 3 + 1] = c.g
          colors[i * 3 + 2] = c.b
        }
      }
      drumGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
      drum = new THREE.Mesh(drumGeo, new THREE.MeshBasicMaterial({ vertexColors: true }))
    }
    drum.position.set(cx, baseY + lift + DRUM_H / 2, cz)
    drum.userData.pick = { kind: 'object', id: o.id } satisfies PickTarget
    unit.add(drum)
    this.pickables.push(drum)
    if (spec?.spin) {
      // spin the drum in place — the baked shading sweeping reads as sheen
      const entry = this.motionUnits[this.motionUnits.length - 1]
      if (entry && entry.obj === unit) {
        entry.spinObj = drum
        entry.spinSpeed = spec.spin.speed
      }
    }

    // bottom accent band ("color by" tab): the 2D engine clips the accent
    // stripe to the cylinder base — here it's a segmented band hugging the
    // drum's foot, one arc per color.
    if (this.bottomTab) {
      const colors = resolveObjectBottomBarColors(
        o,
        this.data.tags,
        skin,
        this.bottomTab,
        this.activeTagGroupId,
      )
      const bb = skin.bottomBar
      const bandH = Math.max(bb.height, 4)
      for (let i = 0; i < colors.length; i++) {
        const mat = this.surface('drumBand', colors[i], { side: THREE.DoubleSide })
        if (bb.opacity < 1) {
          mat.transparent = true
          mat.opacity *= bb.opacity
        }
        const arc = new THREE.Mesh(
          new THREE.CylinderGeometry(
            radius + 0.4,
            radius + 0.4,
            bandH,
            pixel ? Math.max(1, Math.ceil(radial / colors.length)) : 48,
            1,
            true,
            theta0 + (i / colors.length) * Math.PI * 2,
            (1 / colors.length) * Math.PI * 2,
          ),
          mat,
        )
        arc.position.set(cx, baseY + lift + bandH / 2 + 0.1, cz)
        arc.userData.accentBar = colors[i]
        unit.add(arc)
      }
    }

    // lid: tech-tinted disc + border ring (kit: mix(cyl 26%, surface)).
    // Lit profile: the 26% tech tint + flat ink ring reads as a cool decal
    // pasted on the porcelain — cap the tint on a warm
    // base and replace the ring with a real ceramic lip the light can catch.
    const surface = skin.connections.labelBg
    const lit = this.renderProfile === 'lit'
    const ceramic = tones.lid ?? palette.nightStone?.edge ?? '#EFE7D8'
    const lidCss = lit ? mixColors(ceramic, drumTint, 0.1) : mixColors(surface, drumTint, 0.26)
    const lid = new THREE.Mesh(new THREE.CircleGeometry(radius + 1, radial, theta0), this.surface('drumLid', lidCss))
    lid.rotation.x = -Math.PI / 2
    lid.position.set(cx, baseY + lift + DRUM_H + 0.2, cz)
    unit.add(lid)
    if (lit) {
      const housing = drumHousing(radius, DRUM_H, this.sceneTime)
      housing.position.set(cx, baseY + lift, cz)
      // The ribs separate charcoal stores from their shadows at fit-to-view.
      housing.userData.lod = LOD_PRIMARY
      unit.add(housing)
      this.hasAmbientMotion = true
      const lip = new THREE.Mesh(
        new THREE.TorusGeometry(radius + 0.4, 1.1, 8, 40),
        this.surface('drum', mixColors(ceramic, drumTint, 0.12)),
      )
      lip.rotation.x = Math.PI / 2
      lip.position.set(cx, baseY + lift + DRUM_H + 0.2, cz)
      lip.castShadow = true
      unit.add(lip)
    } else {
      const lidRing = new THREE.Mesh(
        new THREE.RingGeometry(radius - 0.5, radius + 1, radial, 1, theta0),
        this.surface('padRing', mixColors(palette.padBorder, drumTint, 0.45), { depthWrite: false }),
      )
      lidRing.rotation.x = -Math.PI / 2
      lidRing.position.set(cx, baseY + lift + DRUM_H + 0.3, cz)
      unit.add(lidRing)
    }

    // tech badge decal standing on the drum's front face (kit TechIconBadge).
    // obj.icon → the technology icon (image or generated badge); otherwise
    // the tinted first-letter plate. The base design (edfc9c6f7), restored
    // on the user's decision of 2026-10-10: quality loop 4 had laid it on the
    // lid, grown it with the zoom and printed the name on the face instead.
    unit.userData.nodeKind = 'store'
    unit.userData.hasTech = !!o.icon || !!techName
    const drumIconTex = o.icon
      ? techIconTexture(o, () => this.requestRender(), this.resolvedTheme)
      : null
    if (drumIconTex) {
      // The catalog paints the dark variant for a dark surface. Give
      // the icon a matching disk so white glyphs still read over the ribs.
      const z = cz + radius + (lit ? 2.2 : 1.2)
      if (lit) {
        const disk = tones.disk ?? (palette.nightStone && this.resolvedTheme === 'dark' ? objSkin.badgeBg : '#F7EAD9')
        const backing = new THREE.Mesh(new THREE.CircleGeometry(17, 36), this.surface('chrome', disk))
        backing.userData.lod = LOD_PRIMARY
        backing.position.set(cx, baseY + lift + DRUM_H / 2, z - .4)
        unit.add(backing)
      }
      const badge = new THREE.Mesh(
        new THREE.PlaneGeometry(26, 26),
        new THREE.MeshBasicMaterial({ map: drumIconTex, transparent: true, toneMapped: false }),
      )
      badge.userData.techIcon = o.icon // dev-probe marker
      badge.userData.drumBadge = true // dev-probe marker (nodeFaces)
      badge.userData.lod = LOD_PRIMARY
      badge.position.set(cx, baseY + lift + DRUM_H / 2, z)
      unit.add(badge)
    } else if (techName) {
      const badgeBg = drumTint
      const badge = new THREE.Group()
      const plateGeo = new THREE.PlaneGeometry(26, 26)
      const badgePlate = new THREE.Mesh(plateGeo, this.surface('chrome', badgeBg))
      badge.add(badgePlate)
      const letter = this.addText({
        text: (techName[0] ?? '?').toUpperCase(),
        font: 'inter600',
        size: 14,
        color: readableOn(badgeBg, '#1E1D1B', '#FFFFFF'),
        anchorX: 'center',
        anchorY: 'middle',
      })
      letter.rotation.x = Math.PI / 2 // undo the flat-on-board default: stand upright
      letter.position.z = 0.2
      badge.add(letter)
      badge.userData.drumBadge = true // dev-probe marker (nodeFaces)
      badge.userData.lod = LOD_PRIMARY
      badge.position.set(cx, baseY + lift + DRUM_H / 2, cz + radius + 1.2)
      unit.add(badge)
    }

    // name tag on the pad front (kit ed3c3__tag): the datastore NAME in
    // Inter 600 at SUB_SIZE, LOD_PRIMARY — the base design (edfc9c6f7). It
    // stands on the CAMERA side of the drum, clear of its pad (storeTagRect
    // has the measurement), its text held to the lit small-ink contrast floor
    // like the connection labels: the studio tag grey read faint on its plate
    // (tp2-final-dpr1/workbench-labels.png).
    const tagLabel = storeTagText(o)
    const tagRect = this.storeTagLocal.get(o.id) ?? storeTagRect(o, { x: 0, y: 0, w, h }, CAMERA_PRESETS[this.preset].rz, radius)
    if (tagRect) {
      const tagW = tagRect.w
      const tag = this.shapes.plate(tagW, STORE_TAG_H, this.shapes.radius(7), this.surface('tagPlate', palette.tagBg))
      tag.userData.lod = LOD_PRIMARY
      tag.userData.storeTag = 'plate'
      tag.position.set(tagRect.x, baseY + 0.4, tagRect.y)
      unit.add(tag)
      const tagBorder = this.shapes.ringPlate(tagW, STORE_TAG_H, this.shapes.radius(7), 1, this.surface('padRing', palette.padBorder, { depthWrite: false }))
      tagBorder.userData.lod = LOD_PRIMARY
      tagBorder.userData.storeTag = 'border'
      tagBorder.position.set(tagRect.x, baseY + 0.5, tagRect.y)
      unit.add(tagBorder)
      const tagInk =
        this.renderProfile === 'lit'
          ? ensureContrast(palette.tagText, colorAlpha(palette.tagBg).color, LIT_SMALL_INK_CONTRAST)
          : palette.tagText
      const tagText = this.addText({
        text: tagLabel,
        font: 'inter600',
        size: SUB_SIZE,
        color: colorAlpha(tagInk).color,
        anchorX: 'center',
        anchorY: 'middle',
      })
      tagText.userData.lod = LOD_PRIMARY
      tagText.userData.storeTag = 'text'
      tagText.userData.titleSpace = {
        xRoom: 1.16, height: SUB_SIZE, baseScale: 1, top: tagRect.y + 1, bottom: tagRect.y + 17,
        compactTop: tagRect.y + 1, compactBottom: tagRect.y + 17,
      } satisfies TitleSpace
      tagText.position.set(tagRect.x + tagW / 2, baseY + 0.6, tagRect.y + 9)
      const typeText = this.addText({
        text: objectTypeBadgeLabel(o.type), font: 'inter600', size: PILL_SIZE,
        color: colorAlpha(tagInk).color, anchorX: 'center', anchorY: 'middle',
      })
      typeText.userData.cardContentRole = 'typeBadgeText'
      typeText.position.set(tagRect.x + tagW / 2, baseY + 0.6, tagRect.y + 23)
      unit.add(tagText, typeText)
    }

    // selection ring around the pad
    if (selected) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(padR + 2, padR + 6, radial, 1, theta0),
        this.surface('selectionRing', withAlpha(objSkin.strokeSelected, 0.5), { depthWrite: false }),
      )
      ring.rotation.x = -Math.PI / 2
      ring.position.set(cx, baseY + 0.35, cz)
      unit.add(ring)
    }

    // expand-into-lower-level affordance riding the pad's top-right corner
    this.addExpandGlyph(unit, o, baseY + 0.45, {
      x: cx + padR * 0.62,
      z: cz - padR * 0.62 - 26,
      bg: mixColors(surface, drumTint, 0.2),
      fg: objSkin.icon,
    })

    return unit
  }

  // ── connections (flat ribbons on the board) ────────────────────────────────

  /**
   * `labels`: 'inline' starts the lit-label placement pass inside this call
   * with room to finish a small board's (a full rebuild: the decor built
   * right after keeps off the placed plates); 'sliced' (default) leaves it
   * to short slices after the frame (runLabelJob).
   *
   * CONNECT FREEZE (user report "quand je connecte deux shapes … ça gèle",
   * 2026-10-11): on the dev landscape's 67-connection diagram 0ob3fum the
   * placement pass alone measured 1072 ms of a 1187 ms connection build
   * (connLabelPerf, connect-freeze probe, DPR 1), and this method runs on
   * every pointermove of a connection edit, twice on its pointerup (the
   * handler, then the store echo) and again on the write flush's echo —
   * pointerup was ONE 2378 ms task (LoAF: CANVAS.onpointerup). The pass
   * placed labels for a framing the user is not even looking at during a
   * gesture; it now runs between frames and input.
   */
  private buildConnections(labels: 'inline' | 'sliced' = 'sliced'): void {
    // inside batch(): the closing full rebuild rebuilds connections too
    if (this.batchDepth > 0) {
      this.batchDirty = true
      return
    }
    const skin = this.skin
    if (!skin) return
    this.clearPlacementPreview()
    const connBuildT0 = performance.now()
    // a pending placement pass placed the labels this build disposes
    this.cancelLabelJob()
    // what each label shows now (the previous pass's result, or the one it
    // carried): kept on screen by a label whose own inputs did not change
    // until this build's pass commits — no flash of every label back to its
    // build spot, full text, on each pointermove of a drag
    const shownBefore = new Map<
      string,
      { sig: string; plate: THREE.Vector3; plateScale: THREE.Vector3; text: THREE.Vector3; textScale: THREE.Vector3; shown: LabelShow }
    >()
    for (const s of this.connLabelScalers) {
      shownBefore.set(s.connId, {
        sig: s.sig,
        plate: s.plate.position.clone(),
        plateScale: s.plate.scale.clone(),
        text: s.text.position.clone(),
        textScale: s.text.scale.clone(),
        shown: s.shown,
      })
    }
    this.releaseDetachedPlates()
    // reset layer (troika texts dispose through their own API, not traverse)
    const connTextSet = new Set<THREE.Object3D>(this.connTexts)
    const oldCables = this.cables
    this.cables = new Map()
    this.connLayer.traverse((obj) => {
      if (obj.userData.sharedAsset) return
      if (connTextSet.has(obj) || oldCables.get(obj.userData.pick?.id)?.mesh === obj) return
      const mesh = obj as THREE.Mesh
      if (mesh.geometry) mesh.geometry.dispose()
      // RETIRED, not disposed (retiredMaterials): every line shares ONE
      // program, and disposing all of its materials here destroyed it, so
      // the frame after EVERY connection build — each pointermove of an
      // endpoint drag, each store echo — re-linked it (getProgramInfoLog
      // 19-23 ms self in the reconnect frames, connect-freeze profile on
      // 0ob3fum, 2026-10-11). The first material of each program is KEPT
      // instead (keepConnProgram).
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined
      for (const m of Array.isArray(mat) ? mat : mat ? [mat] : []) if (!this.keepConnProgram(m)) this.retire(m)
    })
    // label texts are POOLED by what makeText was given: a label this build
    // draws with the same text, font, size and color takes its old Text back
    // (no new troika material, no re-layout). makeText was 57-75 ms of each
    // 67-label build on 0ob3fum (profiled, connect-freeze 2026-10-11); what
    // the build does not take back is disposed at its end.
    const textPool = new Map<string, Text[]>()
    for (const t of this.connTexts) {
      const key = t.userData.poolKey as string | undefined
      if (key === undefined) {
        t.dispose()
        continue
      }
      const bucket = textPool.get(key)
      if (bucket) bucket.push(t)
      else textPool.set(key, [t])
    }
    this.connTexts = []
    this.connLayer.clear()
    this.pickables = this.pickables.filter(
      (p) => !CONN_PICK_KINDS.has((p.userData.pick as PickTarget | undefined)?.kind as PickTarget['kind']),
    )
    this.connGeoms.clear()
    this.connLabelOffsets.clear()
    this.connLabelBoxes = []
    this.connLabelGrowth = { kWant: 1, labels: [] }
    this.connLines.clear()
    this.arrowDebug = []
    this.flowUnits = [] // meshes were in connLayer — already disposed above
    this.sceneryMotion = undefined
    this.editChrome = null // its meshes too
    this.selectHalo = null
    this.inkUniforms.uInkPhase.value = -1

    const rects = new Map<string, Rect>()
    for (const o of this.data.objects) rects.set(o.id, this.objectRect(o))
    for (const g of this.data.groups) rects.set(g.id, this.groupRect(g))
    const edit = this.connEdit
    // lit labels steer clear of cards and drums (and of each other — placed
    // labels are appended as they land); groups are NOT obstacles, labels
    // legitimately sit on a group platform. Everything carries its height:
    // connLabelPlacement tests a plate where it is SEEN at the lift it
    // floats at, and the text-bearing features are hard.
    const labelOccluders: Occluder[] = []
    // the preset's view direction (stable across orbit — connections are not
    // rebuilt per frame): labels prefer the camera side of their wire and
    // avoid what a node hides behind it and covers in front of it
    const presetPose = CAMERA_PRESETS[this.preset]
    const labelToward = {
      x: Math.sin((presetPose.rz * Math.PI) / 180),
      y: Math.cos((presetPose.rz * Math.PI) / 180),
    }
    // Printed traces sit just above the tray finish and group accents.
    // Only the arrow tip clears the receiving card's foot (inkHeadLift).
    const layerY = this.cableMode ? presetPose.plat + CONNECTION_LIFT : .7
    this.connLayer.position.y = layerY
    if (this.renderProfile === 'lit' || this.cableMode) {
      for (const o of this.data.objects) {
        const r = rects.get(o.id)!
        const unit = this.nodeGroups.get(o.id)
        const baseY = ((unit?.userData.baseY as number | undefined) ?? 0) - layerY
        if (o.type === 'store') {
          const cx = r.x + r.w / 2
          const cz = r.y + r.h / 2
          // the drum body, the flat pad ring, and the subtitle tag the
          // standee carries on its camera side (storeTagRect) — the tag is
          // text, so it is hard. The name printed on the drum rides the
          // drum's own box.
          const radius = drumRadius(o.size)
          labelOccluders.push({
            box: { x: cx - radius - 2, y: cz - radius - 2, w: 2 * radius + 4, h: 2 * radius + 4 },
            bottom: baseY,
            top: baseY + DRUM_H,
          })
          const padR = padRadius(o)
          labelOccluders.push({
            box: { x: cx - padR - 4, y: cz - padR - 4, w: 2 * padR + 8, h: 2 * padR + 8 },
            bottom: baseY,
            top: baseY + 0.5,
          })
          const tag = this.storeTag(o, r)
          if (tag) {
            labelOccluders.push({
              box: { x: tag.x - 3, y: tag.y - 3, w: tag.w + 6, h: tag.h + 6 },
              bottom: baseY + 0.4,
              top: baseY + 0.6,
              hard: true,
            })
          }
        } else {
          const topY = ((unit?.userData.topY as number | undefined) ?? baseY + layerY + presetPose.depth) - layerY
          // the slab (the lit plinth rims it by 7 px, 2.6 tall)
          labelOccluders.push({ box: { x: r.x - 4, y: r.y - 4, w: r.w + 8, h: r.h + 8 }, bottom: baseY, top: topY })
          labelOccluders.push({ box: { x: r.x - 7, y: r.y - 7, w: r.w + 14, h: r.h + 14 }, bottom: baseY, top: baseY + 2.6 })
          for (const t of this.cardTextRects.get(o.id) ?? []) {
            labelOccluders.push({
              box: { x: r.x + t.x - 3, y: r.y + t.y - 3, w: t.w + 6, h: t.h + 6 },
              bottom: topY,
              top: topY + 0.5,
              hard: true,
            })
          }
        }
      }
    }

    // 2D focus parity: ANY selection enters focus mode; a connection is
    // highlighted when it is selected itself or leaves a selected shape/group
    // (isConnectionHighlighted — object and group sources are both "fromId is
    // selected"). Highlighted → highlight stroke + focus animation; the rest
    // dim to 15%, exactly the flat engine's numbers (the lit ink: 42 %,
    // inkLine.INK_DIM_OPACITY has the measurement).
    const focusMode = this.selectedIds.size > 0
    const styleArmed = this.connAnimationsEnabled && this.sceneMotion && this.highlightStyle !== 'none' && !this.rig.prefersReducedMotion()
    const palette = resolveConnectionAnimation(skin)
    const motion = this.theme3d?.connectionMotion
    const objectById = new Map(this.data.objects.map((object) => [object.id, object]))
    const groupById = new Map(this.data.groups.map((group) => [group.id, group]))
    // In flat mode the lit profile prints a casing and core on the board.
    const lit = this.renderProfile === 'lit'
    const inkSet = lit && !this.cableMode ? this.inkSet() : null
    const { cable: wire = {}, captions } = this.style
    const socket = (id: string, object: C4Object | undefined) => {
      const unit = this.nodeGroups.get(id)
      if (!unit) return { top: presetPose.plat - layerY, y: presetPose.plat + 4 - layerY }
      const base: number = unit.userData.baseY ?? 0
      if (this.sky) {
        const low = object && object.type !== 'store' && this.cardDepth(object) < 1.1 * SKY_UNIT
        const y = base + (low ? SKY_PIPE_LOW : SKY_PIPE_Y) - layerY
        return { top: y, y }
      }
      const height = object?.type === 'store' ? DRUM_H : unit.userData.topY - base
      return { top: base + height - layerY, y: base + Math.min(18, Math.max(5, height * 0.48)) - layerY }
    }
    const inks: { halo: THREE.Mesh | null; casing: THREE.Mesh | null; core: THREE.Mesh; highlighted: boolean }[] = []
    // the ONE selected connection wears the selection halo (2D isSelected)
    const singleSelected = this.singleSelectedConnId()
    // 'Point mobile' on a lit ink line is a bead painted in the core (no
    // mesh): never under reduced motion — the static selected look is whole
    const beadOn = styleArmed && this.highlightStyle === 'traveling-dot' && !this.rig.prefersReducedMotion()

    const signals: SignalRoute[] = []
    for (const [index, conn] of this.data.connections.entries()) {
      const fromObject = objectById.get(conn.fromId)
      const toObject = objectById.get(conn.toId)
      const managed = this.activeManagedPerspective()
      const managedInteraction = managed ? this.managedPerspectiveInteractions[managed] : null
      const hiddenState = (object: C4Object | undefined) => object
        ? managed && managedInteraction
          ? resolveHiddenFacetState(object, managed, managedInteraction.hiddenIds, managedInteraction.hoveredId)
          : this.bottomTab === 'tags'
            ? resolveHiddenTagState(object, this.hiddenTagIds, this.hoveredTagId)
            : { hidden: false, temporarilyRevealed: false }
        : null
      const connectionHidden = managed && managedInteraction
        ? resolveHiddenFacetState(conn, managed, managedInteraction.hiddenIds, managedInteraction.hoveredId)
        : this.bottomTab === 'tags'
          ? resolveHiddenTagState(conn, this.hiddenTagIds, this.hoveredTagId)
          : { hidden: false, temporarilyRevealed: false }
      const fromHidden = hiddenState(fromObject)
      const toHidden = hiddenState(toObject)
      if (connectionHidden.hidden || fromHidden?.hidden || toHidden?.hidden) continue
      const focusedPerspectiveId = this.activeFocusedPerspectiveId()
      const connectionMatchesFocus = Boolean(
        focusedPerspectiveId
        && (managed
          ? facetValues(conn, managed).some((value) => value.id === focusedPerspectiveId)
          : conn.tagAssignments?.[focusedPerspectiveId]),
      )
      if (
        focusedPerspectiveId
        && this.tagFocusResolved
        && !connectionMatchesFocus
        && !this.tagFocusObjectIds.has(conn.fromId)
        && !this.tagFocusObjectIds.has(conn.toId)
      ) continue
      const fromRect = rects.get(conn.fromId)
      const toRect = rects.get(conn.toId)
      if (!fromRect || !toRect) continue
      const isLower = conn.kind === 'lower'
      const highlighted = this.selectedIds.has(conn.id) || this.selectedIds.has(conn.fromId)
      const anim = highlighted && styleArmed ? signalPalette(palette, motion, (fromObject ?? toObject)?.type) : palette
      const perspectiveTag = this.bottomTab === 'tags'
        ? resolveConnectionPerspectiveTag(
          fromObject ?? groupById.get(conn.fromId),
          toObject ?? groupById.get(conn.toId),
          this.data.tags,
          this.activeTagGroupId,
          {
            hoveredTagId: this.hoveredTagId,
            focusedTagId: this.focusedTagId,
            pinnedTagIds: this.pinnedTagIds,
          },
          conn,
        )
        : null
      const perspectiveFacet = managed && managedInteraction
        ? resolveConnectionPerspectiveFacet(fromObject, toObject, managed, managedInteraction, conn)
        : null
      const perspectiveColor = perspectiveTag
        ? resolveTagColor(perspectiveTag.tagId, this.data.tags, skin)
        : perspectiveFacet && managed ? resolveFacetColor(managed, perspectiveFacet, skin) : null
      const strokeCss = highlighted
        ? skin.connections.highlight
        : perspectiveColor ?? (isLower ? skin.connections.lower : skin.connections.normal)
      const hiddenPreviewAlpha = connectionHidden.temporarilyRevealed
        || fromHidden?.temporarilyRevealed
        || toHidden?.temporarilyRevealed
        ? 0.4
        : 1
      const alpha = (focusMode && !highlighted ? 0.15 : 1) * hiddenPreviewAlpha
      /** Focus-dim a decal material (ribbon/arrow/label) — transparent pass,
       * over the (opaque, depth-written) floor slab, so layering stays sound. */
      const dim = <M extends THREE.Material & { opacity: number }>(mat: M): M => {
        if (alpha < 1) {
          mat.transparent = true
          mat.opacity *= alpha
        }
        return mat
      }

      // in-flight bend drag routes through the working copy (committed on pointerup)
      const effConn =
        edit?.mode === 'waypoint' && edit.connId === conn.id ? { ...conn, waypoints: edit.working } : conn
      // Flat lines leave room for the arrowhead. Cables run wall to wall.
      const geom = this.cableMode
        ? cablePath(effConn, fromRect, toRect, fromObject?.type === 'store' ? drumRadius(fromObject.size) : undefined, toObject?.type === 'store' ? drumRadius(toObject.size) : undefined)
        : connectionPath(effConn, fromRect, toRect)
      this.connGeoms.set(conn.id, geom)
      const pts = samplePath(geom, 24)
      const a = geom.arrowTip
      let width: number
      let labelProfile: CableProfile | null = null
      if (this.cableMode) {
        const seed = fnv1a(conn.id)
        const district = this.sky ? skyPalette(this.style.scenery) : null
        const dash: [number, number] | null = conn.type === 'dashed' ? [10, 6] : conn.type === 'dotted' ? [3, 5] : null
        const signal = highlighted || isLower || perspectiveColor
          ? colorAlpha(strokeCss).color
          : district ? district.wires.signal
          : wire.signal ?? colorAlpha(skin.connections.highlight).color
        const from = socket(conn.fromId, fromObject)
        const to = socket(conn.toId, toObject)
        const options: CableOptions = {
          pts, clock: this.sparkTime, phase: seed / 0x100000000, signal, dash, opacity: alpha,
          fromY: from.y, toY: to.y, fromTop: from.top, toTop: to.top,
          supportY: district ? SKY_PIPE_Y - layerY : (this.data.groups.length ? presetPose.plat : 0) - layerY,
          jacket: district?.wires.casing ?? wire.jacket ?? colorAlpha(strokeCss).color,
          lit, sketch: wire.finish === 'drawn' && district === null, sky: this.sky ? this.wireFor(this.sky) : undefined, highlighted, compact: !highlighted && this.data.connections.length > 96,
        }
        const old = oldCables.get(conn.id)
        const cable = old && sameCable(old.options, options) ? old : buildCable(options)
        if (!cable) continue
        if (old === cable) oldCables.delete(conn.id)
        this.cables.set(conn.id, cable)
        if (highlighted && styleArmed) {
          signals.push({
            line: cable.line, phase: seed / 0x100000000, radius: cable.radius, strength: alpha, color: signal,
            index, colors: motion ? anim : undefined,
          })
        }
        this.connLines.set(conn.id, cable.line)
        cable.mesh.userData.pick = { kind: 'connection', id: conn.id } satisfies PickTarget
        this.connLayer.add(cable.mesh)
        this.pickables.push(cable.mesh)
        this.arrowDebug.push({
          connId: conn.id, toId: conn.toId, kind: 'cable', head: cable.head,
          triangle: cable.triangle, length: cable.arrowLength, halfW: cable.halfW, target: toRect,
          dash, highlighted, alpha, strokeCss: signal, ink: null,
        })
        width = cable.radius * 2
        labelProfile = cable.profile
      } else if (inkSet) {
        labelProfile = cableProfileFor(0, 0, 0, pathLength(pts))
        // LIT: Clean's flat ribbon and flat 2D arrowhead, inked for the
        // board (inkLine.ts has the measurement): casing + core, one mesh
        // each with the head merged in, plus an invisible pick strip
        const ink = inkStyle({
          set: inkSet,
          highlighted,
          lower: isLower,
          perspectiveCss: perspectiveColor,
          highlightCss: skin.connections.highlight,
          focusDimmed: focusMode && !highlighted,
          previewAlpha: hiddenPreviewAlpha,
          selected: conn.id === singleSelected,
        })
        width = ink.width
        const dash = conn.type === 'dashed' ? INK_DASHED : conn.type === 'dotted' ? INK_DOTTED : null
        // a drum is a circle in its rect: the line meets its pad circle at
        // both ends, the 2D route kept up to there (inkHeadOnDisc)
        const padOf = (o: C4Object | undefined, r: Rect): InkDisc | null =>
          o?.type === 'store' ? { x: r.x + r.w / 2, z: r.y + r.h / 2, r: padRadius(o) } : null
        const toDisc = padOf(toObject, toRect)
        const fromDisc = padOf(fromObject, fromRect)
        let head: InkHead = { x: a.x, z: a.y, angle: a.angle, y: this.inkHeadLift(conn.toId) }
        let route = fromDisc ? inkStartOnDisc(pts, fromDisc) : pts
        if (toDisc) ({ pts: route, head } = inkHeadOnDisc(route, head, toDisc))
        // the route as drawn: closed straight into its head (inkRouteToHead)
        const inkPts = inkRouteToHead(route, head)
        this.connLines.set(
          conn.id,
          inkPts.map((p) => ({ x: p.x, y: 0, z: p.y })),
        )
        const bead = highlighted && beadOn
        const packet = bead && motion
          ? { phase: { value: 0 }, color: anim.color, rim: motion.rim, trail: motion.trail }
          : undefined
        const made = this.addInkLine(conn.id, inkPts, head, ink, dash, bead, packet)
        if (made) inks.push({ ...made, highlighted })
        this.arrowDebug.push({
          connId: conn.id,
          toId: conn.toId,
          kind: 'flat',
          head,
          direction: made ? [made.core.geometry, ...(made.casing ? [made.casing.geometry] : [])] : undefined,
          length: INK_HEAD_LEN,
          halfW: INK_HEAD_HALF_W,
          target: toRect,
          dash,
          highlighted,
          alpha: ink.opacity,
          strokeCss,
          ink,
        })
        // focus animation on the highlighted (source/selected) connection:
        // 'Point mobile' is the bead the core paints (addInkLine) — its unit
        // only drives the phase; the other styles keep their port
        if (bead) this.addInkBead(conn.id, geom, inkPts, made?.beadKs ?? [], index, packet)
        else if (highlighted && styleArmed && this.highlightStyle !== 'traveling-dot')
          this.buildFlowEffect(geom, pts, width, anim, { coreCss: ink.core, rimCss: INK_SETS[inkSet].rim }, index)
      } else {
        width = highlighted
          ? Math.max(2.6, skin.connections.strokeWidthHighlight * 1.2)
          : Math.max(2.2, skin.connections.strokeWidth * 1.2)
        this.connLines.set(
          conn.id,
          pts.map((p) => ({ x: p.x, y: 0, z: p.y })),
        )
        const dash: [number, number] | null = conn.type === 'dashed' ? [5, 4] : conn.type === 'dotted' ? [2, 3] : null
        const body = buildRibbon(pts, width, dash)
        if (body) {
          // DoubleSide — the strip's winding follows the path direction, so a
          // single-sided material would cull (and un-pick) half the connections
          const mesh = new THREE.Mesh(body, dim(this.surface('ribbon', strokeCss, { depthWrite: false, side: THREE.DoubleSide })))
          mesh.userData.pick = { kind: 'connection', id: conn.id } satisfies PickTarget
          this.connLayer.add(mesh)
          this.pickables.push(mesh)
        }

        // focus animation on the highlighted (source/selected) connection
        if (highlighted && styleArmed) this.buildFlowEffect(geom, pts, width, anim, null, index)

        // arrowhead (engine: 14px, at the target edge point)
        const arrowGeo = new THREE.BufferGeometry()
        const ax = a.x
        const ay = a.y
        const cosA = Math.cos(a.angle)
        const sinA = Math.sin(a.angle)
        const bx = ax - 14 * cosA
        const by = ay - 14 * sinA
        const nx = -sinA * 5
        const ny = cosA * 5
        arrowGeo.setAttribute(
          'position',
          new THREE.BufferAttribute(new Float32Array([ax, 0, ay, bx + nx, 0, by + ny, bx - nx, 0, by - ny]), 3),
        )
        arrowGeo.setIndex([0, 2, 1])
        const arrow = new THREE.Mesh(arrowGeo, dim(this.surface('ribbon', strokeCss, { depthWrite: false, side: THREE.DoubleSide })))
        arrow.userData.connId = conn.id
        arrow.userData.arrow = true
        this.connLayer.add(arrow)
        this.arrowDebug.push({
          connId: conn.id,
          toId: conn.toId,
          kind: 'flat',
          head: { x: ax, z: ay, angle: a.angle, y: 0 },
          length: 14,
          halfW: 5,
          target: toRect,
          dash: null,
          highlighted,
          alpha,
          strokeCss,
          ink: null,
        })
      }
      // Both cables and ink expose a profile for label clearance.
      const labelLineR = width / 2

      // label plate + SDF text (kit: h17 r5 plate, 10.5 muted text). Offset is
      // applied along the path normal — the 2D engine's label placement — and
      // the plate is pickable so grabbing it starts the label-slide gesture.
      const labelSize = labelProfile ? CONN_LABEL_SIZE_LIT : SUB_SIZE
      const caption = boardCaption(this.connectionCaption(conn) ?? '', labelSize)
      if (caption) {
        const draggingLabel = edit?.mode === 'label' && edit.connId === conn.id
        const t = draggingLabel ? edit.t : (conn.labelPosition ?? 0.5)
        const rawOffset = draggingLabel ? edit.offset : (conn.labelOffset ?? 0)
        const offset = Math.max(-40, Math.min(40, rawOffset))
        const pt = pathPoint(geom, t)
        const tan = pathTangent(geom, t)
        // lit profile: a larger label (the flat kit's 10.5 px read ~6 css px
        // at the iso framing of a 9-node board — illegible at 1600x1000
        // DPR 1, view3d quality loop 2026-10-08) on a taller plate
        const { w: lw, h: plateH } = connLabelPlate(caption, labelSize)
        // lit profile: the label sits ON its line, clear of the cards, drums
        // and other labels (connLabelPlacement.ts has the measurement); flat
        // profile: on the line, the 2D rule
        let mid = { x: pt.x - tan.y * offset, y: pt.y + tan.x * offset }
        let labelLift = 0
        if (labelProfile) {
          const placed = litLabelPlacement({
            sample: (s) => ({ pt: pathPoint(geom, s), tan: pathTangent(geom, s) }),
            t,
            offset,
            plateW: lw,
            plateH,
            cableR: labelLineR,
            profile: labelProfile,
            occluders: labelOccluders,
            polarDeg: presetPose.rx,
            toward: labelToward,
            dragging: draggingLabel,
          })
          mid = { x: placed.x, y: placed.y }
          labelLift = placed.lift
          this.connLabelOffsets.set(conn.id, { t: placed.appliedT, offset: placed.appliedOffset })
          // later labels avoid this one too (it is text: hard), and so does
          // the decor
          labelOccluders.push({
            box: { x: mid.x - lw / 2 - 3, y: mid.y - plateH / 2 - 3, w: lw + 6, h: plateH + 6 },
            bottom: labelLift,
            top: labelLift + 0.6,
            hard: true,
          })
          this.connLabelBoxes.push({ x: mid.x - lw / 2, y: mid.y - plateH / 2, w: lw, h: plateH })
        }
        // OPAQUE plate (view3d quality loop 2, round 2: the 'App' chip and
        // the 'Event bus' tag printed through 'notifies' / 'consumes'). The
        // plate was opaque in color but drew in the OPAQUE pass without
        // writing depth (lit decals never do — litSurface: the half-res AO
        // reads depth-writing decals as geometry and draws ghost halos), so
        // whatever decal or text drew after it — the card chip, the troika
        // text in the transparent pass — printed on top. It now draws in the
        // transparent pass AFTER every card/tag decal and text (renderOrder),
        // at full opacity: depth-tested against the slabs and cables, so a
        // plate behind a card still hides, and nothing beneath shows through.
        // The flat profile keeps the 2D rule (the skin's plate, on the line).
        const paint = this.sky ? labelPaint(skyThemeKey(this.style.scenery), this.resolvedTheme === 'dark') : null
        const plateR = this.shapes.radius(paint?.radius ?? 5)
        const labelBg = paint?.bg ?? (labelProfile
          ? colorAlpha(this.palette && (this.palette.nightStone || captions === 'drawn') ? this.palette.tagBg : skin.connections.labelBg).color
          : skin.connections.labelBg)
        const plateMat = this.surface('connLabel', labelBg)
        if (labelProfile) plateMat.transparent = true
        const plate = this.shapes.plate(lw, plateH, plateR, plateMat)
        if (captions === 'drawn') {
          // Let the ink pass see the solid paper instead of outlining a
          // hidden cable through the middle of its caption.
          plateMat.depthWrite = true
          plate.userData.fitPen = penLabel(plateMat, !!this.palette?.dark, lw, plateH)
        }
        dim(plate.material as THREE.MeshBasicMaterial)
        if (labelProfile) plate.renderOrder = CONN_LABEL_PLATE_ORDER
        plate.position.set(mid.x - lw / 2, labelLift + 0.4, mid.y - plateH / 2)
        plate.userData.pick = { kind: 'connLabel', id: conn.id } satisfies PickTarget
        this.connLayer.add(plate)
        this.pickables.push(plate)
        // lit: the studio skin's muted label grey #8C877F is 2.86:1 on its
        // #E7E6E2 plate (WCAG formula, computed 2026-10-08) — floored at
        // AAA (LIT_SMALL_INK_CONTRAST) against the plate it sits on: at AA
        // it read "light grey on cream" (loop 4 r3 workbench-labels.png)
        const labelCss = paint?.text ?? (labelProfile
          ? ensureContrast(skin.connections.labelText, labelBg, LIT_SMALL_INK_CONTRAST)
          : skin.connections.labelText)
        const textSpec = {
          text: caption,
          font: labelProfile ? ('inter600' as const) : ('inter400' as const),
          size: labelSize,
          align: 'center' as const,
          lineHeight: CONN_LABEL_LINE_HEIGHT,
          color: colorAlpha(labelCss).color,
          anchorX: 'center' as const,
          anchorY: 'middle' as const,
        }
        const poolKey = `${textSpec.text}|${textSpec.font}|${textSpec.size}|${textSpec.color}`
        let label = textPool.get(poolKey)?.pop()
        if (label) {
          // back to what makeText made (showConnLabel may have abbreviated
          // it, the scaler grown or hidden it)
          this.connTexts.push(label)
          if (String(label.text) !== textSpec.text) {
            label.text = textSpec.text
            label.sync(() => this.requestRender())
          }
          label.visible = true
          label.scale.setScalar(1)
          label.renderOrder = 0
        } else {
          label = this.addText(textSpec, this.connTexts)
          label.userData.poolKey = poolKey
        }
        label.fillOpacity = alpha
        if (labelProfile) label.renderOrder = CONN_LABEL_PLATE_ORDER + 1
        label.position.set(mid.x, labelLift + 0.55, mid.y)
        this.connLayer.add(label)
        // lit: the label may GROW at far framings (labelLegibility.ts) —
        // never while it is being dragged (the gesture reads its plate)
        if (lit && labelProfile && !draggingLabel) {
          // it grows about its wire point (connLabelPlacement.wireAnchor):
          // the wire stays under the plate at every scale
          const at = this.connLabelOffsets.get(conn.id)?.t ?? t
          const anchor = wireAnchor(mid, lw, plateH, pathPoint(geom, at))
          const applied = this.connLabelOffsets.get(conn.id)
          const profile = labelProfile
          const sample = (s: number) => ({ pt: pathPoint(geom, s), tan: pathTangent(geom, s) })
          const sig = `${this.preset}|${labelLift}|${caption}|${t}|${offset}|${labelLineR}|${pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(';')}`
          this.connLabelScalers.push({
            plate,
            text: label,
            cx: mid.x,
            cz: mid.y,
            w: lw,
            h: plateH,
            anchor,
            kFree: 1,
            k: 1,
            connId: conn.id,
            boxIndex: this.connLabelBoxes.length - 1,
            t: applied?.t ?? t,
            offset: applied?.offset ?? offset,
            tPref: t,
            side: offset !== 0 ? Math.sign(offset) : cameraSide(pathTangent(geom, t), labelToward),
            sample,
            placeAt: (s, off) => {
              const p = litLabelPlacement({
                sample,
                t: s,
                offset: off,
                plateW: lw,
                plateH,
                cableR: labelLineR,
                profile,
                dragging: true,
              })
              return { x: p.x, y: p.y, lift: p.lift, t: p.appliedT, offset: p.appliedOffset }
            },
            cableR: labelLineR,
            fullText: caption,
            shown: { state: 'full', text: caption },
            fullGeo: plate.geometry,
            plateR,
            spots: [],
            lift: labelLift,
            sig,
          })
          const before = shownBefore.get(conn.id)
          if (before && before.sig === sig) {
            const s = this.connLabelScalers[this.connLabelScalers.length - 1]
            plate.position.copy(before.plate)
            plate.scale.copy(before.plateScale)
            label.position.copy(before.text)
            label.scale.copy(before.textScale)
            this.showConnLabel(s, before.shown)
          }
        }
      }
    }

    // the ink lines' draw order: per connection its casing, then its core,
    // in loop order with the highlighted ones last (on top)
    if (inks.length > 0) {
      const ordered = [...inks.filter((k) => !k.highlighted), ...inks.filter((k) => k.highlighted)]
      const step = INK_ORDER_SPAN / (2 * ordered.length)
      ordered.forEach((k, i) => {
        // the selection halo under its rim (above the previous line's core)
        if (k.halo) k.halo.renderOrder = Math.max(0.25, INK_ORDER_BASE + (2 * i - 0.5) * step)
        if (k.casing) k.casing.renderOrder = INK_ORDER_BASE + 2 * i * step
        k.core.renderOrder = INK_ORDER_BASE + (2 * i + 1) * step
      })
    }

    for (const { mesh } of oldCables.values()) {
      mesh.geometry.dispose()
      if (!this.keepConnProgram(mesh.material)) this.retire(mesh.material)
    }
    this.followSignals(signals)
    if (motion?.scenery && (signals.length || this.flowUnits.length)) {
      this.sceneryMotion = buildSceneryMotion(this.connLayer, motion.scenery, this.contentBounds())
    }
    this.updateBoardFocus()
    // label texts this build did not take back
    for (const bucket of textPool.values()) for (const t of bucket) t.dispose()

    if (this.connLabelScalers.length > 0) {
      const job = this.connLabelLayout(rects, presetPose, labelToward)
      this.runLabelJob(job, labels === 'inline')
    } else if (inks.length > 0) this.resolveConnLabelVisibility()

    // edit chrome for the single selected connection (write mode only)
    const selectedConnId = this.singleSelectedConnId()
    if (!this.readonly_ && selectedConnId) this.buildConnEditHandles(selectedConnId, rects)
    // lit: what the layer draws over the lines (the flow effect, the edit
    // chrome — default order 0, which the ink lines' 1-21 would paint over)
    if (inks.length > 0) this.liftOverInk(this.connLayer)
    const connBuildMs = performance.now() - connBuildT0
    this.connLabelPerf.connBuildMs = connBuildMs
    this.connLabelPerf.connBuildMaxMs = Math.max(this.connLabelPerf.connBuildMaxMs, connBuildMs)
    this.connLabelPerf.connBuilds++
    // a full rebuild's own compile gate covers the layer
    if (labels === 'sliced') this.scheduleConnCompile()
    this.requestRender()
  }

  /** Pick contrasting 2D ink for the active tray finish and appearance.
   * The dark walnut and slate finishes have a lower albedo than their base tiles. */
  private inkSet(): InkSetId {
    const tray = this.trayStyle()
    const base = tray === 'paper-grid' ? (this.palette?.dark ? '#273847' : '#F3EDE0')
      : tray ? (this.palette?.dark ? { wood: '#684025', museum: '#48505C', clay: '#773921' }[tray] : TRAY_BASE_CSS[tray])
      : colorAlpha(this.palette!.floorBg).color
    return inkSetFor(base).id
  }

  /** Layer-local height of a flat head pointing at `toId`: the lit card's
   * plinth rims the slab 7 px out and 2.6 tall, and the 2D tip lands on the
   * slab's edge — inside that rim. A head the rim would cover (a card on a
   * group platform, its rim above the layer) rises just over it. */
  private inkHeadLift(toId: string): number {
    const o = this.data.objects.find((x) => x.id === toId)
    if (!o || o.type === 'store') return 0
    const baseY = (this.nodeGroups.get(toId)?.userData.baseY as number | undefined) ?? 0
    return Math.max(0, baseY + 2.6 + 0.3 - this.connLayer.position.y)
  }

  /** One lit connection's ink: its casing (when it has one) and its core,
   * each ONE mesh with the head merged in, and an invisible pick strip. The
   * material is the unlit 'connInk' role patched by inkLine.patchInkMaterial
   * — one program for every ink mesh, the per-line colour and opacity are
   * uniforms. Flat printed ink: no shadow cast or received. */
  private addInkLine(
    connId: string,
    pts: { x: number; y: number }[],
    head: InkHead,
    ink: InkStyle,
    dash: readonly [number, number] | null,
    bead = false,
    packet?: InkPacket,
  ): { halo: THREE.Mesh | null; casing: THREE.Mesh | null; core: THREE.Mesh; beadKs: THREE.IUniform<number>[] } | null {
    const shape = { pts, head, inlineDirection: true, width: ink.width, minCss: ink.minCss, maxCss: ink.maxCss, headCap: ink.headCap, screen: ink.screen }
    const coreGeo = buildInkGeometry({ ...shape, casing: 0, casingMinCss: 0, dash, bead })
    if (!coreGeo) return null
    const material = (css: string, opacity: number) => this.inkMaterial(css, opacity, packet)
    let casing: THREE.Mesh | null = null
    if (ink.casing && ink.casing.opacity > 0) {
      const g = buildInkGeometry({
        ...shape,
        casing: ink.casing.width,
        casingMinCss: ink.casing.minCss,
        casingMaxCss: ink.casing.maxCss,
        dash,
      })
      if (g) {
        casing = new THREE.Mesh(g, material(ink.casing.css, ink.casing.opacity))
        casing.userData.connId = connId
        casing.userData.ink = 'casing'
        casing.name = 'ink-casing'
        this.connLayer.add(casing)
      }
    }
    // the selection halo: the rim's outline grown by a soft band (css),
    // undashed — a selected dashed line glows along its whole run
    let halo: THREE.Mesh | null = null
    if (ink.select && ink.select.opacity > 0) {
      const g = buildInkGeometry({
        ...shape,
        casing: ink.casing?.width ?? 0,
        casingMinCss: ink.casing?.minCss ?? 0,
        casingMaxCss: ink.casing?.maxCss ?? 0,
        soft: ink.select.widthCss,
        // the dark board's glow brightens round the bead (INK_PACKET.glintCss)
        bead: bead && this.inkSet() === 'lightInk',
        dash: null,
      })
      if (g) {
        const hm = material(ink.select.css, ink.select.opacity)
        halo = new THREE.Mesh(g, hm)
        halo.userData.connId = connId
        halo.userData.ink = 'halo'
        halo.name = 'ink-select-halo'
        this.connLayer.add(halo)
        // hovering the head or the target knob brightens it (+20 %, §4.2)
        this.selectHalo = { mat: hm, base: ink.select.opacity }
        if (this.handleUniforms.uHoverId.value === 1) hm.opacity = ink.select.opacity * 1.2
      }
    }
    const core = new THREE.Mesh(coreGeo, material(ink.core, ink.opacity))
    core.userData.ink = 'core'
    core.userData.connId = connId
    core.name = 'ink-core'
    this.connLayer.add(core)
    // the bead's fade, set per frame on every mesh that paints it
    const beadKs = bead ? [core, halo].filter((m): m is THREE.Mesh => !!m).map((m) => inkBeadUniform(m.material as THREE.Material)) : []
    return { halo, casing, core, beadKs }
  }

  /** The unlit 'connInk' role patched by inkLine.patchInkMaterial: ONE
   * program for every ink mesh (lines, halos, the drag preview), colour and
   * opacity per material. */
  private inkMaterial(css: string, opacity: number, packet?: InkPacket): THREE.MeshBasicMaterial {
    const m = this.surface('connInk', css) as THREE.MeshBasicMaterial
    m.transparent = true
    m.opacity = opacity
    m.depthWrite = false
    m.depthTest = true
    m.side = THREE.DoubleSide
    m.polygonOffset = true
    m.polygonOffsetFactor = -2
    m.polygonOffsetUnits = -2
    patchInkMaterial(m, this.inkUniforms, packet)
    return m
  }

  /** 'Point mobile' on a lit ink line: the bead its core paints
   * (INK_FRAGMENT_COLOR) uses a phase per route for themed packets.
   * This unit advances it and reports where the
   * bead is, for the probe. Its fade (uInkBeadK on the meshes that paint it)
   * is set per frame from the screen (updateInkBeads). */
  private addInkBead(connId: string, geom: PathGeometry, inkPts: { x: number; y: number }[], beadKs: THREE.IUniform<number>[], index: number, packet?: InkPacket): void {
    let total = 0
    for (let i = 1; i < inkPts.length; i++) total += Math.hypot(inkPts[i].x - inkPts[i - 1].x, inkPts[i].y - inkPts[i - 1].y)
    const unit: FlowUnit = { kind: 'traveling-dot', geom, tick: () => {}, bead: { connId, ks: beadKs, fade: 0, clearPx: 0 } }
    unit.tick = (now) => {
      const motion = this.theme3d?.connectionMotion
      const t = motion ? signalPhase(now / 1000, index, motion) : (now % INK_PACKET.cycleMs) / INK_PACKET.cycleMs
      if (packet) packet.phase.value = t
      unit.lastT = t
      this.inkUniforms.uInkPhase.value = t
      let left = t * total
      for (let i = 1; i < inkPts.length; i++) {
        const l = Math.hypot(inkPts[i].x - inkPts[i - 1].x, inkPts[i].y - inkPts[i - 1].y)
        if (l >= left || i === inkPts.length - 1) {
          const k = l > 0 ? Math.min(1, left / l) : 0
          unit.pos = { x: inkPts[i - 1].x + (inkPts[i].x - inkPts[i - 1].x) * k, z: inkPts[i - 1].y + (inkPts[i].y - inkPts[i - 1].y) * k }
          break
        }
        left -= l
      }
    }
    unit.tick(performance.now())
    this.flowUnits.push(unit)
    this.requestRender()
  }

  private inkView(): InkView {
    return { layer: this.connLayer, cam: this.rig.camera, canvas: this.canvas, arrows: this.arrowDebug, lines: this.connLines }
  }

  /** Lift what `root` holds at the default order 0 over the ink lines
   * (flow effects, edit chrome — the label plates keep their own order). */
  private liftOverInk(root: THREE.Object3D): void {
    root.traverse((o) => {
      if (o.userData.ink || o.renderOrder !== 0 || this.connTexts.includes(o as Text)) return
      o.renderOrder = INK_ORDER_OVER
    })
  }

  /** The shared ink uniforms for the frame about to render: the canvas
   * height (css px) the projected floors are measured in, and the world px
   * per css px at the orbit target (the dash rhythm's scale). */
  private updateInkUniforms(): void {
    const vp = this.rig.getViewport()
    const pose = this.rig.getPose()
    this.inkUniforms.uInkViewH.value = vp.height
    this.inkUniforms.uInkViewW.value = vp.width
    this.inkUniforms.uInkWppTarget.value = (2 * pose.distance * Math.tan((pose.fov * Math.PI) / 360)) / Math.max(1, vp.height)
  }

  private arrowheadProbe(): Scene3dArrowhead[] {
    this.scene.updateMatrixWorld()
    const plates = this.connLabelScalers.filter((s) => s.plate.visible).map((s) => s.plate)
    return arrowheadProbe(this.inkView(), {
      nodes: this.nodeGroups.values(), plates,
      solids: this.nodeSolids(),
      padRadii: new Map(this.data.objects.filter(o => o.type === 'store').map(o => [o.id, padRadius(o)])),
      wppTarget: this.inkUniforms.uInkWppTarget.value,
    })
  }

  /**
   * Hidden stand-ins, built with every FULL rebuild, for the connection-layer
   * materials only a SELECTION draws: the focus-dimmed variant of each
   * opaque material (dim(): transparent), the selected cable's flow effect
   * and its edit chrome as an endpoint drag shows it (dots, dashed preview,
   * anchor rings). The full rebuild's compile gate links their programs
   * (three's compile walks invisible objects, warmDraw draws them) — a
   * click on a cable then links nothing: it added three programs (the
   * dimmed cable's transparent physical variant and two basic ones) and
   * their first use was a 119-133 ms task (reconnect-select on the test
   * board, tp5-connect3d, DEV shader checks). They live in `root`, so
   * clearRoot retires them with the build they belong to.
   */
  private buildConnProgramWarmers(): void {
    const skin = this.skin
    const first = this.data.connections.find((c) => this.connGeoms.has(c.id))
    if (!skin || !first) return
    const warm = new THREE.Group()
    warm.name = 'conn-program-warmers'
    warm.visible = false
    warm.position.copy(this.connLayer.position)
    // 1) the dimmed variant of every opaque connection-layer material
    const seen = new Set<THREE.Material>()
    this.connLayer.traverse((o) => {
      const mesh = o as THREE.Mesh
      if (!mesh.isMesh || this.connTexts.includes(o as Text)) return
      const m = mesh.material as THREE.Material
      if (!m || Array.isArray(m) || m.transparent || seen.has(m)) return
      seen.add(m)
      const c = m.clone()
      c.transparent = true
      c.opacity *= 0.15
      const w = new THREE.Mesh(mesh.geometry, c)
      // the geometry is the layer's, not the warmer's
      w.userData.sharedGeometry = true
      w.castShadow = mesh.castShadow
      w.receiveShadow = mesh.receiveShadow
      warm.add(w)
    })
    // 2) a selected connection's flow effect and edit chrome, built by the
    // code that draws them, into the hidden group
    const layer = this.connLayer
    const pickables = this.pickables.length
    const flowUnits = this.flowUnits
    const edit = this.connEdit
    const chrome = this.editChrome
    const pressId = this.handleUniforms.uPressId.value
    try {
      this.connLayer = warm
      this.flowUnits = []
      const geom = this.connGeoms.get(first.id)!
      if (this.connAnimationsEnabled && this.highlightStyle !== 'none' && !this.cableMode) {
        const width = Math.max(2.6, skin.connections.strokeWidthHighlight * 1.2)
        this.buildFlowEffect(geom, samplePath(geom, 24), width, resolveConnectionAnimation(skin), null)
      }
      if (!this.readonly_) {
        const rects = new Map<string, Rect>()
        for (const o of this.data.objects) rects.set(o.id, this.objectRect(o))
        for (const g of this.data.groups) rects.set(g.id, this.groupRect(g))
        this.connEdit = { mode: 'endpoint', connId: first.id, end: 'target', preview: { x: geom.toEdge.x, y: geom.toEdge.y }, hoverShapeId: first.toId }
        this.buildConnEditHandles(first.id, rects)
      }
    } finally {
      this.connLayer = layer
      this.pickables.length = pickables
      this.flowUnits = flowUnits
      this.connEdit = edit
      this.editChrome = chrome
      this.handleUniforms.uPressId.value = pressId
    }
    this.root.add(warm)
  }

  /**
   * Keep `m` (never disposed while the scene lives) when it is the first
   * connection-layer material seen with its program: a program dies with
   * the last material using it, and a selection's programs (the
   * focus-dimmed cables' variant, the flow effect, the edit chrome) are
   * used by nothing else on the board — each deselect destroyed them and
   * each selection linked them again (65-133 ms first-use tasks on the test
   * board, reconnect-select, tp5-connect3d, DEV shader checks). One
   * material per program: a few dozen at most. True when kept.
   */
  private keepConnProgram(m: THREE.Material): boolean {
    const key = (this.renderer.properties.get(m) as { currentProgram?: { cacheKey?: string } }).currentProgram?.cacheKey
    if (!key || this.connProgramKeepers.has(key)) return false
    this.connProgramKeepers.set(key, m)
    return true
  }
  private connProgramKeepers = new Map<string, THREE.Material>()

  /** Drop a pending placement pass (a newer build replaces what it placed,
   * or the scene is going away). */
  private cancelLabelJob(): void {
    if (!this.labelJob) return
    this.labelJob = null
    this.labelHold = false
    this.labelSliceFn = null
    this.connLabelPerf.jobsCancelled++
  }

  /**
   * Run placement pass `gen` in slices of LABEL_SLICE_MS, one per frame
   * (postLabelSlice). `inline` (a full rebuild) runs a first slice of
   * LABEL_INLINE_MS inside this call — a small board's whole pass (25-29 ms
   * on the 9-node test board, me-tp4 labelPerf), so its decor still keeps
   * off the placed plates; a pass that outruns it (1008 ms on 0ob3fum, in a
   * quality-tier rebuild, profiled) finishes sliced and refreshes the decor
   * when it commits. Each step of the pass is a label, a relocation or a
   * candidate spot, so a slice overruns its budget by one step at most.
   */
  private runLabelJob(gen: Generator<void, void, void>, inline: boolean): void {
    const job = { gen, t0: performance.now(), cpuMs: 0, slices: 0, maxSliceMs: 0 }
    this.labelJob = job
    this.labelHold = true
    const step = (budget: number) => {
      if (this.labelJob !== job || this.disposed) return
      // Let a pending layout finish after cancellation. A drop with new
      // positions will replace the job when it rebuilds the routes.
      if (this.preview) {
        this.postLabelSlice(() => step(LABEL_SLICE_MS))
        return
      }
      const s0 = performance.now()
      let done: boolean
      try {
        do done = job.gen.next().done === true
        while (!done && performance.now() - s0 < budget)
      } catch (err) {
        // never leave the labels frozen behind a pass that threw
        this.labelJob = null
        this.labelHold = false
        throw err
      }
      const ms = performance.now() - s0
      job.cpuMs += ms
      job.slices++
      job.maxSliceMs = Math.max(job.maxSliceMs, ms)
      if (!done) {
        this.postLabelSlice(() => step(LABEL_SLICE_MS))
        return
      }
      this.labelJob = null
      this.connLabelPerf.buildMs = job.cpuMs
      this.connLabelPerf.jobSlices = job.slices
      this.connLabelPerf.jobMaxSliceMs = job.maxSliceMs
      this.connLabelPerf.jobWallMs = performance.now() - job.t0
      // a full rebuild's pass done in its inline slice: the decor is built
      // right after it, around the placed plates, and the build renders
      this.skyReplant = true
      if (inline && job.slices === 1) return
      this.replantSky()
      // else the decor keeps off the PLACED plates: one built while the pass
      // was pending (a full rebuild whose pass outran its inline slice), or
      // around plates the pass has since moved, is refreshed
      if (this.decorBuild && labelBoxesSig(this.connLabelBoxes) !== this.decorAvoidSig) this.scheduleDecorRefresh()
      // the plates moved / re-scaled / re-texted: a camera frame (plates and
      // label text cast no shadow)
      this.requestCameraRender()
    }
    // a full rebuild starts its pass inside the build (its decor needs the
    // placed plates); any other build leaves the whole pass to the slices
    // after its frame — the task that rebuilt (a pointermove, the pointerup,
    // the store echo) pays the geometry only
    if (inline) step(LABEL_INLINE_MS)
    else this.postLabelSlice(() => step(LABEL_SLICE_MS))
  }

  /** Queue the next slice of the placement pass right AFTER the next frame
   * (a frame callback posts it as a task): one slice per frame. Slices
   * posted back to back starved the frames instead — 12-13 slices of 8 ms
   * ran between two frames, long animation frames of 117-150 ms (LoAF,
   * connect-freeze on 0ob3fum), and the frame-pacing governor read those as
   * slow frames and dropped the quality tier, whose full rebuild was a
   * 1530-ms task (profiled). A timer stands in for the frame callback in a
   * hidden tab (no frames there; the pass must still finish). Measured
   * after: headless Chrome still showed ~10 slices inside one long
   * animation frame on 0ob3fum (why it frames them so is not established),
   * each slice an 8-13 ms task — input runs between them (blockingMs 0 on
   * those frames). */
  private postLabelSlice(fn: () => void): void {
    if (!this.labelChannel) {
      const ch = new MessageChannel()
      ch.port1.onmessage = () => {
        const f = this.labelSliceFn
        this.labelSliceFn = null
        f?.()
      }
      this.labelChannel = ch
    }
    this.labelSliceFn = fn
    const ch = this.labelChannel
    let posted = false
    const post = () => {
      if (posted) return
      posted = true
      cancelAnimationFrame(raf)
      clearTimeout(timer)
      ch.port2.postMessage(0)
    }
    const raf = requestAnimationFrame(post)
    const timer = setTimeout(post, 100)
  }

  /** Prepare the node obstacles, let the layout pass yield between frames,
   * then apply the result to all plates together. A rebuild cancels the job. */
  private *connLabelLayout(
    rects: Map<string, Rect>,
    presetPose: (typeof CAMERA_PRESETS)[CameraPresetId],
    labelToward: { x: number; y: number },
  ): Generator<void, void, void> {
    const obstacles: { x: number; y: number; w: number; h: number; strict?: boolean }[] = []
    // a TALL body also hides the board behind it, as seen from the preset
    // camera: its footprint is stretched away from the camera by
    // height x tan(polar) (loop3-r2-fix-e: 'reads' grew in behind the Log
    // store drum and was cut by it on screen)
    const behind = Math.tan((presetPose.rx * Math.PI) / 180)
    /** The footprint swept away from the camera by height x tan(polar),
     * as a chain of footprint copies — a diagonal band, not its bounding
     * box (one box over-claimed: 'searches' froze beside the Log store
     * drum in loop3-r2-fix-h with nothing on screen in its way). */
    const tall = (b: { x: number; y: number; w: number; h: number }, height: number) => {
      const dx = -labelToward.x * height * behind
      const dz = -labelToward.y * height * behind
      const steps = 6
      return Array.from({ length: steps + 1 }, (_, i) => ({ ...b, x: b.x + (dx * i) / steps, y: b.y + (dz * i) / steps }))
    }
    for (const o of this.data.objects) {
      const r = rects.get(o.id)!
      if (o.type === 'store') {
        const cx = r.x + r.w / 2
        const cz = r.y + r.h / 2
        const tag = this.storeTag(o, r)
        // NOT the drum's pad ring: it is a 0.5-tall disk flat on the board
        // — a plate floating over its rim hides nothing that reads, and as
        // a hard limit it froze 'searches' and 'reads' at k = 1 beside the
        // Log store (loop4-r1 legibility.labels: 5.8 / 6.0 px)
        // strict: a label already tucked partly behind it must not grow
        // further in (it would be cut by the drum on screen)
        const radius = drumRadius(o.size)
        for (const s of tall({ x: cx - radius, y: cz - radius, w: 2 * radius, h: 2 * radius }, DRUM_H)) obstacles.push({ ...s, strict: true })
        if (tag) obstacles.push(tag)
      } else obstacles.push(...tall({ x: r.x - 7, y: r.y - 7, w: r.w + 14, h: r.h + 14 }, this.cardDepth(o)))
    }

    const { kWant, settled, moved, boxes, spotLists } = yield* layoutConnectionLabels({
      labels: this.connLabelScalers,
      obstacles,
      offsets: this.connLabelOffsets,
      labelBoxes: this.connLabelBoxes,
      routes: this.connGeoms,
      ink: this.inkView(),
      hasCable: (id) => this.cables.has(id),
      sky: !!this.sky,
      framing: () => {
        const pose = this.defaultFramingPose()
        return { pose, capPx: this.connLabelCapPx(pose) }
      },
      viewport: () => this.rig.getViewport(),
      nodeSolids: () => this.nodeSolids(),
    })

    // COMMIT, in one step: every plate shows its state from here on
    this.labelHold = false
    this.connLabelGrowth = {
      kWant,
      labels: this.connLabelScalers.map((s, i) => ({ connId: s.connId, kFree: settled[i], moved: moved.has(i) })),
    }
    this.connLabelScalers.forEach((s, i) => {
      s.kFree = settled[i]
      // the decor keeps off the label at its LARGEST size too
      if (s.kFree > 1) this.connLabelBoxes.push(scaleAbout(boxes[i], s.kFree, s.anchor))
      s.spots = spotLists[i]
      // home, at k = 1 (a carried plate showed the previous pass's spot
      // and scale): applyConnLabelScale grows it, the resolve below moves
      // it to the spot it shows at
      s.k = 1
      s.plate.position.set(s.cx - s.w / 2, s.lift + 0.4, s.cz - s.h / 2)
      s.plate.scale.set(1, 1, 1)
      s.text.position.set(s.cx, s.lift + 0.55, s.cz)
      s.text.scale.setScalar(1)
    })
    this.applyConnLabelScale()
    // whole, abbreviated or hidden at the current framing
    this.resolveConnLabelVisibility()
  }

  /** Projected cap height (css px) of a k = 1 lit connection label at the
   * target of `pose` (orthographic estimate: the view-centre scale, the
   * glyph's up axis foreshortened by the polar/azimuth). */
  private connLabelCapPx(pose: { distance: number; fov: number; azimuth: number; polar: number }): number {
    const pxPerWorld = this.pixelsPerWorld(pose)
    const az = (pose.azimuth * Math.PI) / 180
    const polar = (Math.max(0.5, pose.polar) * Math.PI) / 180
    const upFore = Math.hypot(Math.sin(az), Math.cos(az) * Math.cos(polar))
    return CONN_LABEL_SIZE_LIT * INTER_CAP_EM * pxPerWorld * upFore
  }

  /** The scale a lit label needs at the board's DEFAULT framing — the pose
   * fit-to-screen lands on, clear of the floating chrome (showcaseView's
   * framing), else the bare preset pose — what buildConnections finds room
   * for. (The bare preset pose alone frames ~2x closer than fit-to-screen
   * with both panels open: it asked for k = 1 while the fit shot read
   * 4.7-7.2 px, loop4 fix2.) buildConnections derives the wanted label
   * scale from it (legibleScale of connLabelCapPx) and checks every plate
   * against the cards through a camera at it. */
  private defaultFramingPose(): CameraPose {
    const bounds = this.contentBounds()
    const points = this.safeAreaProvider ? this.nodeFitBoxes().flatMap((b) => b.corners) : []
    // Fit the diagram itself. The scenery around the perimeter can extend
    // underneath the panels, leaving more pixels for distant roofs.
    const vp = this.rig.getViewport()
    let pose = this.rig.presetPoseFor(this.preset, bounds)
    if (points.length > 0 && vp.width > 1 && vp.height > 1) {
      const m = this.chromeInsets()
      pose = this.rig.fitPoseFor(this.preset, bounds, points, {
        left: m.left ?? 0,
        right: m.right ?? 0,
        top: Math.max(m.top ?? 0, this.sky ? vp.height * skyHeadroom(this.data.objects.length) : 0),
        bottom: Math.max(m.bottom ?? 0, this.sky && !this.readonly_ ? Math.min(SKY_BARS, vp.height * 0.25) : 0),
      })
    }
    return pose
  }

  /** Grow each lit connection label toward MIN_CAP_PX of projected cap
   * height, within the room `buildConnections` measured for it (kFree).
   * Called when the camera settles (updateNodeLod) and after a rebuild. */
  private applyConnLabelScale(): boolean {
    // a pending placement pass owns the plates until it commits
    if (this.connLabelScalers.length === 0 || this.labelHold) return false
    const capPx = this.connLabelCapPx(this.rig.getPose())
    let changed = false
    for (const s of this.connLabelScalers) {
      const k = legibleScale(capPx, s.kFree)
      if (Math.abs(k - s.k) < 1e-3) continue
      s.k = k
      const grown = scaleAbout({ x: s.cx - s.w / 2, y: s.cz - s.h / 2, w: s.w, h: s.h }, k, s.anchor)
      s.text.scale.setScalar(k)
      s.text.position.x = grown.x + grown.w / 2
      s.text.position.z = grown.y + grown.h / 2
      s.plate.scale.set(k, 1, k)
      s.plate.position.x = grown.x
      s.plate.position.z = grown.y
      changed = true
    }
    return changed
  }

  /** What each lit connection label SHOWS at the current framing (quality
   * pass "labels", connLabelPlacement.resolveScreenLabels has the
   * measurement): whole when its plate, as drawn at the scale it wears, is
   * clear on screen of every card, drum, drum tag and every plate already
   * drawn; else its longest abbreviation that is; else hidden. The hovered
   * connection and the selected ones show whole. Runs when the camera
   * settles (updateNodeLod), after a connection build and when the hovered
   * connection changes — a handful of projections per label and node, no
   * material and no light, so no program is ever linked by it. True when a
   * label changed. */
  private resolveConnLabelVisibility(): boolean {
    const ink = !this.cableMode && this.renderProfile === 'lit' && this.arrowDebug.length > 0
    if ((!ink && !this.connLabelScalers.length) || this.labelHold) return false
    // At a distance, suppress verbose captions but keep known protocols
    // when the diagram is in details-on-hover mode.
    if (this.sky && !this.data.detailsOnHover && !this.skyNamesShow()) {
      this.framedLabels = null
      return this.showConnLabels(new Map(this.connLabelScalers.map((s) => [s.connId, { state: 'hidden', text: null, spot: 0 }])))
    }
    const resolveT0 = performance.now()
    const vp = this.rig.getViewport()
    if (vp.width <= 1 || vp.height <= 1) return false
    const cam = this.rig.camera
    cam.updateMatrixWorld()
    this.connLayer.updateWorldMatrix(true, false)
    const layerM = this.connLayer.matrixWorld
    const v = new THREE.Vector3()
    const screen = (x: number, y: number, z: number, local: boolean) => {
      v.set(x, y, z)
      if (local) v.applyMatrix4(layerM)
      // what lies behind the camera projects upside down over the whole view:
      // close up on a large board, buildings nobody saw hid every name
      if (v.applyMatrix4(cam.matrixWorldInverse).z > -cam.near) return { ...BEHIND }
      v.applyMatrix4(cam.projectionMatrix)
      return { x: ((v.x + 1) / 2) * vp.width, y: ((1 - v.y) / 2) * vp.height }
    }
    const solids: ReturnType<typeof this.nodeSolids> = []
    const obstacles: { x: number; y: number }[][] = []
    for (const solid of this.nodeSolids()) {
      const pts = solid.pts.map((p) => screen(p.x, p.y, p.z, false))
      if (pts.some((p) => p.x === BEHIND.x)) continue
      solids.push(solid)
      obstacles.push(convexHull(pts))
    }
    const forced = new Set<string>(this.selectedIds)
    if (ink && this.connLabelHoverId) forced.add(this.connLabelHoverId)
    const spotsOf = this.connLabelSpots
    const labels: ScreenLabel[] = this.connLabelScalers.map((s) => {
      const spots = spotsOf(s)
      // Project the full plate once per spot. An abbreviation can lose
      // whole rows, so inset both axes around the same centre.
      const corners: { x: number; y: number }[][] = []
      const cornersAt = (j: number) => {
        let c = corners[j]
        if (!c) {
          const sp = spots[j]
          const g = scaleAbout({ x: sp.x - s.w / 2, y: sp.z - s.h / 2, w: s.w, h: s.h }, s.k, sp.anchor)
          const y = sp.lift + 0.4
          c = [
            screen(g.x, y, g.y, true),
            screen(g.x + g.w, y, g.y, true),
            screen(g.x + g.w, y, g.y + g.h, true),
            screen(g.x, y, g.y + g.h, true),
          ]
          corners[j] = c
        }
        return c
      }
      return {
        id: s.connId,
        text: s.fullText,
        forced: forced.has(s.connId) && !this.data.detailsOnHover,
        protocol: this.data.detailsOnHover,
        spots: spots.length,
        hullFor: (shown: string, j: number) => {
          const [a, b, c, d] = cornersAt(j)
          if (shown === s.fullText) return convexHull([a, b, c, d])
          const { w, h } = connLabelPlate(shown)
          const u = (1 - w / s.w) / 2
          const v = (1 - h / s.h) / 2
          const lerp = (p: { x: number; y: number }, q: { x: number; y: number }, f: number) => ({ x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f })
          const topLeft = lerp(a, b, u), topRight = lerp(b, a, u)
          const bottomLeft = lerp(d, c, u), bottomRight = lerp(c, d, u)
          return convexHull(v === 0 ? [topLeft, topRight, bottomRight, bottomLeft] : [
            lerp(topLeft, bottomLeft, v), lerp(topRight, bottomRight, v),
            lerp(bottomRight, topRight, v), lerp(bottomLeft, topLeft, v),
          ])
        },
      }
    })
    // the heads stand first (fixed at their target edges): every label
    // keeps clear of them on screen
    const heads = inkHeadHulls(this.connLayer, this.arrowDebug, cam, vp.height, (p) => screen(p.x, p.y, p.z, true))
    // in the sky a name is whole or away: "lit e…" on a plate told nothing,
    // and the tooltip names the cable under the pointer
    let shows = resolveScreenLabels(labels, obstacles, this.sky ? 0 : LABEL_SCREEN_GAP_PX, this.sky ? Infinity : undefined, heads)
    this.framedLabels = ink ? null : { scalers: this.connLabelScalers, labels, shows }
    if (!ink) shows = hoverLabel(labels, shows, this.connLabelHoverId, LABEL_SCREEN_GAP_PX)
    let changed = false
    if (ink) {
      // An endpoint sits ABOVE the short plinth. Its silhouette would
      // otherwise trigger two visible heads on the near side of the card.
      solids.forEach((solid, i) => {
        if (solid.kind === 'card') {
          obstacles[i] = convexHull(solid.pts.slice(0, 8).map(p => screen(p.x, p.y, p.z, false)))
        }
      })
      for (const label of labels) {
        const show = shows.get(label.id)
        if (show?.text) obstacles.push([...label.hullFor(show.text, show.spot)])
      }
      const find = inkDirectionFinder(obstacles, vp.width, vp.height)
      this.arrowDebug.forEach((arrow, i) => {
        if (!arrow.direction) return
        const mark = find(heads[i], this.connLines.get(arrow.connId) ?? [], head =>
          inkHeadAt(this.connLayer, { ...arrow, head }, cam, vp.height).tri.map(p => screen(p.x,p.y,p.z,true)))
        for (const geo of arrow.direction) if (setInkDirection(geo, mark)) changed = true
      })
    }
    const resolveMs = performance.now() - resolveT0
    this.connLabelPerf.resolveMs = resolveMs
    this.connLabelPerf.resolveMaxMs = Math.max(this.connLabelPerf.resolveMaxMs, resolveMs)
    this.connLabelPerf.resolves++
    return this.showConnLabels(shows) || changed
  }

  /** Whether most roofs are large enough on screen for the cables to be named. */
  private skyNamesShow(): boolean {
    const pose = this.rig.getPose()
    const pxPerWorld = this.pixelsPerWorld(pose)
    let shown = 0
    for (const unit of this.nodeGroups.values()) {
      if (((unit.userData.lodSize as number | undefined) ?? 200) * pxPerWorld >= SKY_CABLE_NAME_PX) shown++
    }
    return shown * 2 >= this.nodeGroups.size
  }

  private connLabelSpots = (s: RenderedLabel) =>
    s.spots.length > 0 ? s.spots : [{ x: s.cx, z: s.cz, lift: s.lift, t: s.t, offset: s.offset, anchor: s.anchor }]

  /** Draw each label as decided. True when one changed. */
  private showConnLabels(shows: ReadonlyMap<string, ScreenLabelShow>): boolean {
    let changed = false
    for (const s of this.connLabelScalers) {
      const show = shows.get(s.connId)
      if (!show) continue
      const sp = this.connLabelSpots(s)[show.spot]
      if (show.text !== null && this.placeConnLabel(s, sp)) changed = true
      if (show.state === s.shown.state && show.text === s.shown.text) continue
      this.showConnLabel(s, show)
      changed = true
    }
    return changed
  }

  /** Draw label `s` at on-wire spot `sp` at the scale it wears (its home,
   * `cx`/`cz`, is left alone — the next framing may bring it back there).
   * True when it moved. */
  private placeConnLabel(
    s: RenderedLabel,
    sp: LabelPosition,
  ): boolean {
    const g = scaleAbout({ x: sp.x - s.w / 2, y: sp.z - s.h / 2, w: s.w, h: s.h }, s.k, sp.anchor)
    const y = sp.lift + 0.4
    const p = s.plate.position
    const cable = this.cables.get(s.connId)
    if (cable) {
      const { pt } = s.sample(sp.t)
      const dx = Math.max(0, Math.abs(pt.x - (g.x + g.w / 2)) - g.w / 2)
      const dz = Math.max(0, Math.abs(pt.y - (g.y + g.h / 2)) - g.h / 2)
      const cableY = cableYAt(cable.profile, sp.t)
      const detached = Math.hypot(dx, dz) > s.cableR || y - cableY > s.cableR + s.h
      if (s.leader) s.leader.visible = detached
      if (detached) {
        if (!s.leader) {
          const material = new THREE.MeshBasicMaterial({
            color: this.style.cable?.leader ?? '#B7AAA3',
            transparent: true, opacity: cable.options.opacity,
          })
          s.leader = new THREE.Mesh(new THREE.CylinderGeometry(.95, .95, 1, 6), material)
          this.connLayer.add(s.leader)
        }
        const root = new THREE.Vector3(pt.x, cableY, pt.y)
        const delta = new THREE.Vector3(g.x + g.w / 2, y - 1, g.y + g.h / 2).sub(root)
        s.leader.position.copy(root).addScaledVector(delta, .5)
        s.leader.scale.y = delta.length()
        s.leader.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), delta.normalize())
      }
    }
    if (Math.abs(p.x - g.x) < 1e-6 && Math.abs(p.y - y) < 1e-6 && Math.abs(p.z - g.y) < 1e-6) return false
    p.set(g.x, y, g.y)
    s.text.position.set(g.x + g.w / 2, sp.lift + 0.55, g.y + g.h / 2)
    // a grab starts from where it is drawn
    this.connLabelOffsets.set(s.connId, { t: sp.t, offset: sp.offset })
    return true
  }

  /** Put `show` on label `s`: hidden, or its text and a plate as wide as
   * that text, centred where the whole plate is (so it stays on its wire). */
  private showConnLabel(s: RenderedLabel, show: LabelShow): void {
    s.shown = show
    if (show.text === null) {
      if (s.leader) s.leader.visible = false
      s.plate.visible = false
      s.text.visible = false
      return
    }
    s.plate.visible = true
    s.text.visible = true
    if (String(s.text.text) !== show.text) {
      s.text.text = show.text
      s.text.sync(() => this.requestRender())
    }
    const want = show.state === 'full' ? s.fullGeo : null
    if (want && s.plate.geometry === want) return
    if (!want && s.plate.userData.plateText === show.text) return
    if (s.plate.geometry !== s.fullGeo) s.plate.geometry.dispose()
    if (want) {
      s.plate.geometry = want
      s.plate.userData.fitPen?.(s.w, s.h)
      s.plate.userData.plateText = s.fullText
      return
    }
    const { w, h } = connLabelPlate(show.text)
    const geo = new THREE.ShapeGeometry(this.shapes.outline(w, h, s.plateR))
    geo.rotateX(-Math.PI / 2)
    geo.translate((s.w - w) / 2, 0, (s.h - h) / 2)
    s.plate.geometry = geo
    s.plate.userData.fitPen?.(w, h)
    s.plate.userData.plateText = show.text
  }

  /** Attach the effect to the current layer (also used for shader warm-up).
   * The scene owns its clock and clears the units with their layer. */
  private buildFlowEffect(
    geom: PathGeometry,
    pts: { x: number; y: number }[],
    width: number,
    anim: ResolvedConnectionAnimation,
    guard: { coreCss: string; rimCss: string } | null = null,
    index = 0,
  ): void {
    const unit = buildFlowEffect(
      { layer: this.connLayer, style: this.highlightStyle, dark: this.palette!.dark, blobTexture,
        motion: this.theme3d?.connectionMotion, index },
      geom, pts, width, anim, guard,
    )
    this.flowUnits.push(unit)
    this.requestRender()
  }

  /** Exactly one item selected AND it is a connection — the 2D engine's
   * gate for showing endpoint/bend edit handles. */
  private singleSelectedConnId(): string | null {
    if (this.selectedIds.size !== 1) return null
    const id: string = this.selectedIds.values().next().value!
    return this.data.connections.some((c) => c.id === id) ? id : null
  }

  private rectOf(id: string): Rect | null {
    const o = this.data.objects.find((x) => x.id === id)
    if (o) return this.objectRect(o)
    const g = this.data.groups.find((x) => x.id === id)
    return g ? this.groupRect(g) : null
  }

  /** Accent endpoint dots, bend dots, the dashed endpoint-drag preview and the
   * hovered shape's 12 anchor dots — the 3D mirror of the 2D edit chrome.
   * Anchor dots render at the shape's LIFTED top face: floor-level dots would
   * hide under neighbouring slabs and steal pointerdowns. */
  private buildConnEditHandles(connId: string, rects: Map<string, Rect>): void {
    // the lit ink line wears the redesigned chrome (editHandle.ts); the
    // unlit skins keep their board-decal dots unchanged
    if (this.connLines.has(connId) && this.arrowDebug.some((a) => a.connId === connId && (a.ink || a.kind === 'cable'))) {
      this.buildInkEditHandles(connId, rects)
      return
    }
    const skin = this.skin!
    const conn = this.data.connections.find((c) => c.id === connId)
    const geom = this.connGeoms.get(connId)
    if (!conn || !geom) return
    const edit = this.connEdit
    const accent = skin.connections.highlight
    const paper = skin.connections.labelBg

    const dot = (x: number, y: number, r: number, fill: string, ring: string, pick?: PickTarget, lift = 0.8) => {
      const disc = new THREE.Mesh(new THREE.CircleGeometry(r, 24), this.surface('handle', fill, { depthWrite: false }))
      disc.rotation.x = -Math.PI / 2
      disc.position.set(x, lift, y)
      if (pick) {
        disc.userData.pick = pick
        this.pickables.push(disc)
      }
      this.connLayer.add(disc)
      const band = new THREE.Mesh(new THREE.RingGeometry(r, r + 1.5, 24), this.surface('handle', ring, { depthWrite: false }))
      band.rotation.x = -Math.PI / 2
      band.position.set(x, lift + 0.1, y)
      this.connLayer.add(band)
    }
    // Endpoint dots ride their shape's TOP rim (the lifted-face rule): at floor
    // level the far-side dot hides behind its own slab and can't be grabbed.
    const liftFor = (shapeId: string) => {
      const unit = this.nodeGroups.get(shapeId) ?? this.groupPlates.get(shapeId)
      return ((unit?.userData.topY as number | undefined) ?? 0) + 0.6 - this.connLayer.position.y
    }

    // endpoint handles — the dragged end is replaced by the dashed preview
    const draggingEnd = edit?.mode === 'endpoint' && edit.connId === connId ? edit.end : null
    if (draggingEnd !== 'source')
      dot(geom.fromEdge.x, geom.fromEdge.y, 6, accent, paper, { kind: 'connEndpoint', id: connId, end: 'source' }, liftFor(conn.fromId))
    if (draggingEnd !== 'target')
      dot(geom.toEdge.x, geom.toEdge.y, 6, accent, paper, { kind: 'connEndpoint', id: connId, end: 'target' }, liftFor(conn.toId))

    // bend dots (working copy while dragging)
    const waypoints = edit?.mode === 'waypoint' && edit.connId === connId ? edit.working : (conn.waypoints ?? [])
    waypoints.forEach((wp, i) => dot(wp.x, wp.y, 5, paper, accent, { kind: 'connWaypoint', id: connId, index: i }))

    if (edit?.mode === 'endpoint' && edit.connId === connId && edit.preview) {
      // dashed re-route preview from the fixed edge to the cursor
      const fixedEdge = edit.end === 'source' ? geom.toEdge : geom.fromEdge
      const ribbon = buildRibbon(endpointDragPreview(fixedEdge, edit.preview), 2, [4, 4])
      if (ribbon) {
        const mesh = new THREE.Mesh(ribbon, this.surface('handle', accent, { depthWrite: false, side: THREE.DoubleSide }))
        mesh.position.y = 0.7
        this.connLayer.add(mesh)
      }
      // hovered drop shape: all 12 anchors on its top face, nearest enlarged
      if (edit.hoverShapeId) {
        const rect = rects.get(edit.hoverShapeId)
        const unitOfShape = this.nodeGroups.get(edit.hoverShapeId) ?? this.groupPlates.get(edit.hoverShapeId)
        if (rect) {
          const yLocal = ((unitOfShape?.userData.topY as number | undefined) ?? 0) + 0.4 - this.connLayer.position.y
          const snapped = edit.snap ?? nearestAnchorIndex(rect, edit.preview.x, edit.preview.y)
          for (let i = 0; i < ANCHOR_COUNT; i++) {
            const a = anchorPoint(rect, i)
            const r = i === snapped ? 5 : 3.5
            const disc = new THREE.Mesh(new THREE.CircleGeometry(r, 20), this.surface('handle', accent, { depthWrite: false }))
            disc.rotation.x = -Math.PI / 2
            disc.position.set(a.x, yLocal, a.y)
            this.connLayer.add(disc)
            const band = new THREE.Mesh(new THREE.RingGeometry(r, r + 1.2, 20), this.surface('handle', paper, { depthWrite: false }))
            band.rotation.x = -Math.PI / 2
            band.position.set(a.x, yLocal + 0.1, a.y)
            this.connLayer.add(band)
          }
        }
      }
    }
  }

  /**
   * The lit board's edit chrome for the selected connection (selected spec
   * v1 §4): screen-aligned billboard handles of constant css size
   * (editHandle.ts) ON the drawn line at its own height — the source handle
   * on the line's first point, the target KNOB on the head's tip (shown per
   * frame: updateEditHandles), bends at their waypoints — the dashed drag
   * preview as an ink line, and the hovered drop shape's 12 anchors on its
   * top face. Front + x-ray meshes share one geometry; both draw above the
   * label plates (order 40+, CONN_LABEL_PLATE_ORDER is 30).
   */
  private buildInkEditHandles(connId: string, rects: Map<string, Rect>): void {
    const skin = this.skin!
    const conn = this.data.connections.find((c) => c.id === connId)
    const line = this.connLines.get(connId)
    const arrow = this.arrowDebug.find((a) => a.connId === connId)
    if (!conn || !line || line.length < 2 || !arrow) return
    const edit = this.connEdit
    const dark = this.palette?.dark === true
    const coral = skin.connections.highlight
    setHandleAppearance(this.handleUniforms, dark, coral)
    type H = NonNullable<typeof this.editChrome>['items'][number]
    const handles: H[] = []
    const draggingEnd = edit?.mode === 'endpoint' && edit.connId === connId ? edit.end : null
    if (draggingEnd !== 'source') {
      handles.push({ role: 'source', kind: 'endpoint', id: 0, x: line[0].x, y: line[0].y, z: line[0].z, visible: true, pick: { kind: 'connEndpoint', id: connId, end: 'source' } })
    }
    if (draggingEnd !== 'target') {
      // shown / hidden every frame (updateEditHandles): visibility is camera-dependent
      handles.push({ role: 'knob', kind: 'endpoint', id: 1, x: arrow.head.x, y: arrow.head.y, z: arrow.head.z, visible: false, pick: { kind: 'connEndpoint', id: connId, end: 'target' } })
    }
    const waypoints = edit?.mode === 'waypoint' && edit.connId === connId ? edit.working : (conn.waypoints ?? [])
    const profile = this.cables.get(connId)?.profile
    waypoints.forEach((wp, i) => {
      const y = profile ? cableYAt(profile, (i + 1) / (waypoints.length + 1)) + 4 : 0
      handles.push({ role: 'bend', kind: 'bend', id: 2 + i, x: wp.x, y, z: wp.y, visible: true, pick: { kind: 'connWaypoint', id: connId, index: i } })
    })
    // pressed: the dragged end (it rides the cursor) or the dragged bend
    let pressId = -1
    if (edit?.mode === 'waypoint' && edit.connId === connId) pressId = 2 + edit.index
    if (edit?.mode === 'endpoint' && edit.connId === connId && edit.preview) {
      pressId = 100
      // the dashed re-route preview: a coral ink line, 2 css px, no rim,
      // from the fixed end's handle to the cursor, under the handles
      const geom = this.connGeoms.get(connId)
      const face = edit.end === 'source' ? geom?.toEdge.face : geom?.fromEdge.face
      const fixed = edit.end === 'source' ? { x: arrow.head.x, y: arrow.head.z } : { x: line[0].x, y: line[0].z }
      const route = face ? endpointDragPreview({ ...fixed, face }, edit.preview) : [fixed, edit.preview]
      // dash 6 / 4 css px: world lengths at the orbit target's scale (the
      // camera holds still during a drag; the layer rebuilds on every move)
      this.updateInkUniforms()
      const wppT = this.inkUniforms.uInkWppTarget.value
      const dashCss: [number, number] = [INK_DASHED[0] * wppT, INK_DASHED[1] * wppT]
      const g = buildInkGeometry({ pts: route, head: null, width: 0, minCss: 2, maxCss: 2, casing: 0, casingMinCss: 0, dash: dashCss })
      if (g) {
        const m = new THREE.Mesh(g, this.inkMaterial(coral, 0.9))
        m.userData.ink = 'preview'
        m.name = 'ink-drag-preview'
        m.renderOrder = 38
        this.connLayer.add(m)
      }
      handles.push({ role: 'drag', kind: 'endpoint', id: 100, x: edit.preview.x, y: 0, z: edit.preview.y, visible: true, pick: null })
      // the hovered drop shape: its 12 anchors on its top face
      if (edit.hoverShapeId) {
        const rect = rects.get(edit.hoverShapeId)
        const unitOfShape = this.nodeGroups.get(edit.hoverShapeId) ?? this.groupPlates.get(edit.hoverShapeId)
        if (rect) {
          const yLocal = ((unitOfShape?.userData.topY as number | undefined) ?? 0) + 0.4 - this.connLayer.position.y
          const snapped = edit.snap ?? nearestAnchorIndex(rect, edit.preview.x, edit.preview.y)
          for (let i = 0; i < ANCHOR_COUNT; i++) {
            const a = anchorPoint(rect, i)
            handles.push({ role: 'anchor', kind: i === snapped ? 'anchorSnapped' : 'anchor', id: 200 + i, x: a.x, y: yLocal, z: a.y, visible: true, pick: null })
          }
        }
      }
    }
    this.handleUniforms.uPressId.value = pressId
    if (handles.length === 0) return
    const geo = buildHandleGeometry(handles, dark, coral)
    // x-ray first (the ghost behind a card), then the front pass over it
    const xray = new THREE.Mesh(geo, createHandleMaterial(this.inkUniforms, this.handleUniforms, true))
    xray.renderOrder = 40
    xray.name = 'edit-handles-xray'
    xray.userData.sharedGeometry = true
    const front = new THREE.Mesh(geo, createHandleMaterial(this.inkUniforms, this.handleUniforms, false))
    front.renderOrder = 41
    front.name = 'edit-handles'
    this.connLayer.add(xray, front)
    this.editChrome = { connId, geo, items: handles }
    this.updateEditHandles()
  }

  /**
   * Place the target KNOB for this frame's camera (selected spec §4.2):
   * on the head's tip (the 2D destination dot) — and apply the short-line
   * rules (editHandleVisibility) and the occlusion by its own target.
   */
  private updateEditHandles(): void {
    const chrome = this.editChrome
    if (!chrome) return
    const knobIndex = chrome.items.findIndex((h) => h.role === 'knob')
    const srcIndex = chrome.items.findIndex((h) => h.role === 'source')
    const arrow = this.arrowDebug.find((a) => a.connId === chrome.connId)
    const line = this.connLines.get(chrome.connId)
    if (!arrow || !line) return
    const cam = this.rig.camera
    const vp = this.rig.getViewport()
    cam.updateMatrixWorld()
    this.connLayer.updateWorldMatrix(true, false)
    const layerM = this.connLayer.matrixWorld
    const v = new THREE.Vector3()
    const screen = (x: number, y: number, z: number) => {
      v.set(x, y, z).applyMatrix4(layerM).project(cam)
      return { x: ((v.x + 1) / 2) * vp.width, y: ((1 - v.y) / 2) * vp.height }
    }
    const tip = screen(arrow.head.x, arrow.head.y, arrow.head.z)
    // ON the tip, as the 2D canvas draws its destination dot on toEdge: the
    // design spec's knob 5 css px behind the head's base left a gap the user
    // read as "le dot est avant" the arrow (2026-10-12)
    const knob = { x: arrow.head.x, z: arrow.head.z }
    const src = line[0]
    const s0 = screen(src.x, src.y, src.z)
    let linePx = 0
    let prev = tip
    for (let i = line.length - 1; i >= 0; i--) {
      const s = screen(line[i].x, line[i].y, line[i].z)
      linePx += Math.hypot(s.x - prev.x, s.y - prev.y)
      prev = s
    }
    const vis = editHandleVisibility({ knobToSourcePx: Math.hypot(tip.x - s0.x, tip.y - s0.y), linePx })
    const dark = this.palette?.dark === true
    if (knobIndex >= 0) {
      const h = chrome.items[knobIndex]
      // behind its OWN target (the camera beyond a drum): the head is hidden
      // there too, and the x-ray ghost of a knob with no head beside it read
      // as a stray decal on the drum wall (design review round 2,
      // workbench-arrows-selected-line.png, 'ships' into Log store) — the
      // knob hides with its head. Behind any other shape it ghosts (§6).
      const hiddenByTarget = this.occludedByNode(arrow.toId, new THREE.Vector3(knob.x, arrow.head.y, knob.z).applyMatrix4(layerM))
      chrome.knobOccluded = hiddenByTarget
      const show = vis.knob && !hiddenByTarget
      const d = show ? handleStyle(h.kind, dark).diameter : 0
      h.x = knob.x
      h.y = arrow.head.y
      h.z = knob.z
      if (h.visible !== show || show) {
        h.visible = show
        setHandleAnchor(chrome.geo, knobIndex, h.x, h.y, h.z, d)
      }
    }
    if (srcIndex >= 0 && chrome.items[srcIndex].visible !== vis.source) {
      const h = chrome.items[srcIndex]
      h.visible = vis.source
      setHandleAnchor(chrome.geo, srcIndex, h.x, h.y, h.z, vis.source ? handleStyle(h.kind, dark).diameter : 0)
    }
  }

  private occRay = new THREE.Raycaster()
  /** Does node `id`'s SOLID body (depth-written, visible meshes — not its
   * soft shadow decals) stand between the camera and world point `w`? */
  private occludedByNode(id: string, w: THREE.Vector3): boolean {
    const group = this.nodeGroups.get(id)
    if (!group) return false
    const cam = this.rig.camera
    const from = cam.getWorldPosition(new THREE.Vector3())
    const dir = w.clone().sub(from)
    const d = dir.length()
    this.occRay.set(from, dir.normalize())
    this.occRay.far = d - 0.6
    return this.occRay.intersectObject(group, true).some((hit) => {
      for (let n: THREE.Object3D | null = hit.object; n; n = n.parent) if (!n.visible) return false
      const m = (hit.object as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined
      return !!m && !Array.isArray(m) && m.depthWrite && !this.connTexts.includes(hit.object as Text)
    })
  }

  /** The drawn diameter (css px) of edit handle `h` this frame: hovered or
   * pressed grow to HANDLE_D_HOT. */
  private handleDrawnDiameter(h: { kind: EditHandleKind; id: number }): number {
    const u = this.handleUniforms
    const hot = h.id === u.uPressId.value ? 1 : h.id === u.uHoverId.value ? u.uHoverT.value : 0
    return handleStyle(h.kind, this.palette?.dark === true).diameter * (1 + (HANDLE_D_HOT / 10 - 1) * hot)
  }

  /**
   * The flow bead's fade for this frame (selected spec §5, acceptance "never
   * within 12 css px of a handle or the head"): its centre projected, its
   * clearance measured ON SCREEN to the line's start (the source handle's
   * edge when shown), every other drawn handle's edge and the drawn head
   * triangle, and inkPacketFade of it written to the meshes that paint it.
   */
  private updateInkBeads(): void {
    if (this.inkUniforms.uInkPhase.value < 0) return
    const units = this.flowUnits.filter((u) => u.bead && u.pos)
    if (units.length === 0) return
    const cam = this.rig.camera
    const vp = this.rig.getViewport()
    cam.updateMatrixWorld()
    this.connLayer.updateWorldMatrix(true, false)
    const layerM = this.connLayer.matrixWorld
    const v = new THREE.Vector3()
    const screen = (x: number, y: number, z: number) => {
      v.set(x, y, z).applyMatrix4(layerM).project(cam)
      return { x: ((v.x + 1) / 2) * vp.width, y: ((1 - v.y) / 2) * vp.height }
    }
    for (const u of units) {
      const b = u.bead!
      const line = this.connLines.get(b.connId)
      const arrow = this.arrowDebug.find((a) => a.connId === b.connId)
      if (!line || line.length < 2 || !arrow) continue
      const c = screen(u.pos!.x, line[0].y, u.pos!.z)
      const discs: { x: number; y: number; r: number }[] = []
      const chrome = this.editChrome?.connId === b.connId ? this.editChrome : null
      const src = chrome?.items.find((h) => h.role === 'source' && h.visible)
      discs.push({ ...screen(line[0].x, line[0].y, line[0].z), r: src ? this.handleDrawnDiameter(src) / 2 : 0 })
      for (const h of chrome?.items ?? []) {
        if (!h.visible || h === src) continue
        discs.push({ ...screen(h.x, h.y, h.z), r: this.handleDrawnDiameter(h) / 2 })
      }
      let clear = Infinity
      for (const d of discs) clear = Math.min(clear, Math.hypot(c.x - d.x, c.y - d.y) - d.r)
      const tri = inkHeadAt(this.connLayer, arrow, cam, vp.height).tri.map((q) => screen(q.x, q.y, q.z))
      clear = Math.min(clear, discTriangleGap(c, 0, tri))
      b.clearPx = clear
      b.fade = inkPacketFade(clear)
      for (const k of b.ks) k.value = b.fade
    }
  }

  /** The lit edit handle under client point (x, y), picked on SCREEN (§7):
   * within max(radius + 4, 9) css px of a drawn handle's centre — or, for
   * the target end, anywhere in the selected line's drawn head (the head is
   * part of the target grip). Null otherwise. */
  private editHandleAt(clientX: number, clientY: number): { target: PickTarget; point: THREE.Vector3; id: number } | null {
    const chrome = this.editChrome
    if (!chrome) return null
    const rect = this.canvas.getBoundingClientRect()
    const cam = this.rig.camera
    cam.updateMatrixWorld()
    this.connLayer.updateWorldMatrix(true, false)
    const layerM = this.connLayer.matrixWorld
    const dark = this.palette?.dark === true
    let best: { target: PickTarget; point: THREE.Vector3; id: number; d: number } | null = null
    for (const h of chrome.items) {
      if (!h.visible || !h.pick) continue
      const w = new THREE.Vector3(h.x, h.y, h.z).applyMatrix4(layerM)
      const p = w.clone().project(cam)
      if (p.z < -1 || p.z > 1) continue
      const sx = rect.left + ((p.x + 1) / 2) * rect.width
      const sy = rect.top + ((1 - p.y) / 2) * rect.height
      const d = Math.hypot(sx - clientX, sy - clientY)
      if (d <= handleHitRadius(handleStyle(h.kind, dark).diameter) && (!best || d < best.d)) best = { target: h.pick, point: w, id: h.id, d }
    }
    if (best) return best
    // the head: the target grip
    const arrow = this.arrowDebug.find((a) => a.connId === chrome.connId)
    if (!arrow || chrome.knobOccluded || !chrome.items.some((h) => h.role === 'knob')) return null
    const tri = inkHeadAt(this.connLayer, arrow, cam, rect.height).tri.map((q) => {
      const w = new THREE.Vector3(q.x, q.y, q.z).applyMatrix4(layerM)
      const p = w.clone().project(cam)
      return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height, w }
    })
    const side = (a: { x: number; y: number }, b: { x: number; y: number }) => (b.x - a.x) * (clientY - a.y) - (b.y - a.y) * (clientX - a.x)
    const s1 = side(tri[0], tri[1])
    const s2 = side(tri[1], tri[2])
    const s3 = side(tri[2], tri[0])
    if ((s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)) {
      return { target: { kind: 'connEndpoint', id: chrome.connId, end: 'target' }, point: tri[0].w, id: 1 }
    }
    return null
  }

  // ── picking & pointer interaction ──────────────────────────────────────────

  private ndc(e: PointerEvent | WheelEvent): THREE.Vector2 {
    const rect = this.canvas.getBoundingClientRect()
    return new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    )
  }

  private pickClient(
    clientX: number,
    clientY: number,
    kinds?: ReadonlySet<PickTarget['kind']>,
  ): { target: PickTarget; point: THREE.Vector3 } | null {
    // the lit edit handles draw above everything on the layer (plates
    // included) and pick first, on screen (selected spec §7)
    if (!this.readonly_ && (!kinds || kinds.has('connEndpoint') || kinds.has('connWaypoint'))) {
      const h = this.editHandleAt(clientX, clientY)
      if (h && (!kinds || kinds.has(h.target.kind))) return { target: h.target, point: h.point }
    }
    const rect = this.canvas.getBoundingClientRect()
    this.raycaster.setFromCamera(
      new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1),
      this.rig.camera,
    )
    // Meshes created by a rebuild carry identity matrixWorld until the next
    // rendered frame — a fast follow-up click (dblclick) would raycast THROUGH
    // them and hit whatever sits behind. Refresh matrices before picking.
    this.scene.updateMatrixWorld()
    const hits = this.raycaster.intersectObjects(this.pickables, false)
    // a lit ink line is picked on screen (inkLineAt); what the ray meets
    // before the line's plane — a card, a label plate — still wins (the
    // ray's distance to the line's own height, not to its centreline: a
    // click a few px nearer the camera than the line meets a platform under
    // it nearer than the centreline point)
    const line = !kinds || kinds.has('connection') ? inkLineAt(this.inkView(), clientX, clientY) : null
    const lineHit = line ? { target: { kind: 'connection', id: line.id } satisfies PickTarget, point: line.point } : null
    const lineDist = line ? (this.raycaster.ray.distanceToPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -line.point.y)) ?? line.distance) : 0
    const decorHit = () => {
      if (kinds || this.floorAlpha < .95 || !this.decorBuild?.group.visible) return null
      const piece = this.tabletop.pick(this.raycaster.ray)
      return piece ? { target: { kind: 'decor', id: piece.id } satisfies PickTarget, point: piece.point } : null
    }
    for (const hit of hits) {
      // Raycaster does NOT skip invisible meshes — an LOD-hidden decoration
      // (e.g. the expand glyph on a far-away card) must not swallow the click.
      if (!hit.object.visible) continue
      const pick = hit.object.userData.pick as PickTarget | undefined
      // A printed line is closer to its platform than the usual pick tolerance.
      if (lineHit && lineDist < hit.distance - (pick?.kind === 'group' ? 0 : 0.5)) return lineHit
      const voxelIds = hit.object.userData.voxelIds as string[] | undefined
      if (voxelIds && hit.instanceId !== undefined) {
        const id = voxelIds[hit.instanceId]
        const target: PickTarget | undefined = id ? { kind: 'voxel', id } : undefined
        if (target && (!kinds || kinds.has(target.kind))) return { target, point: hit.point }
      }
      if (pick?.kind === 'group' && !lineHit) {
        const piece = decorHit()
        if (piece && piece.point.y > hit.point.y) return piece
      }
      if (pick && (!kinds || kinds.has(pick.kind))) return { target: pick, point: hit.point }
    }
    return lineHit ?? decorHit()
  }

  private pick(e: PointerEvent): { target: PickTarget; point: THREE.Vector3 } | null {
    return this.pickClient(e.clientX, e.clientY)
  }

  /** Intersect the pointer ray with the horizontal plane at `y`. */
  private floorPoint(e: PointerEvent, y: number): THREE.Vector3 | null {
    this.raycaster.setFromCamera(this.ndc(e), this.rig.camera)
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -y)
    const out = new THREE.Vector3()
    return this.raycaster.ray.intersectPlane(plane, out)
  }

  private preview: ReturnType<typeof placementPreview> = null

  private clearPlacementPreview(): void {
    if (!this.preview) return
    this.preview(null)
    this.preview = null
    this.stepSignals()
    this.requestRender()
  }

  private cancelPlacementDrag(): void {
    const p = this.pointer
    if (p.mode !== 'dragNode' && p.mode !== 'dragGroup') return
    this.clearPlacementPreview()
    p.mode = 'idle'
    p.id = null
    p.lastPos = null
    p.groupDrag = null
    this.clearSmartGuides(true)
    this.setGridDragging(false)
    this.rig.hold(false)
    this.canvas.style.cursor = 'default'
  }

  private releaseDeck(cancel: boolean) {
    const drag = this.deckDrag
    const { id, moved } = this.pointer
    if (!drag || !id) return
    this.pointer.mode = 'idle'
    this.pointer.id = null
    this.deckDrag = null
    this.canvas.style.cursor = 'default'
    if (cancel && moved) this.tabletop.returnTo(id, drag.startX, drag.startZ)
    this.requestRender()
  }

  private attach(): void {
    const canvas = this.canvas
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ) => {
      // every canvas handler is attributed in slowFrameLog as `on:<type>`
      // (a gesture's first pick can be the hitch, not the frame)
      const timed = (e: Event) => this.timedTask(`on:${type}`, () => fn(e as HTMLElementEventMap[K]))
      canvas.addEventListener(type, timed, opts)
      this.detachFns.push(() => canvas.removeEventListener(type, timed))
    }

    // GL context resilience: three's own handlers run first (registered
    // when the WebGLRenderer was constructed) — preventDefault + GL re-init.
    // Ours then pause the on-demand loop while lost and, on restore, force a
    // FULL cache-backed rebuild: the scene graph is recreated so every
    // geometry, canvas texture and troika SDF re-uploads into the new context,
    // and the render kick un-blacks the board (we render on demand, so without
    // it a restored context would just stay blank).
    const onContextLost = (e: Event) => {
      e.preventDefault() // signal the context is restorable (three does too — belt & braces)
      this.contextLost = true
      if (this.raf) {
        cancelAnimationFrame(this.raf)
        this.raf = 0
      }
      this.releaseGraphics()
    }
    const onContextRestored = () => {
      this.contextLost = false
      this.contextRestores++
      this.applyEnvironment(true)
      this.buildSignature = '' // bust the signature → rebuild() does the full pass
      this.rebuild()
    }
    canvas.addEventListener('webglcontextlost', onContextLost, false)
    canvas.addEventListener('webglcontextrestored', onContextRestored, false)
    this.detachFns.push(() => {
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
    })

    on('pointerdown', (e) => {
      if (this.deckDrag) return
      this.boardTooltip.hide()
      this.publishDetail()
      this.cancelPlacementDrag()
      canvas.setPointerCapture(e.pointerId)
      const p = this.pointer
      p.lastX = e.clientX
      p.lastY = e.clientY
      p.moved = false
      p.button = e.button
      p.lastPos = null
      p.groupDrag = null
      this.clearSmartGuides(true)
      if (e.button === 1 || e.button === 2) {
        p.mode = 'pan'
        return
      }
      const hit = this.pick(e)
      if (hit?.target.kind === 'decor') {
        const id = hit.target.id
        const layout = this.tableLayout()
        const start = this.tabletop.position(id)
        if (layout && start) {
          p.mode = 'dragDecor'
          p.id = id
          p.grabDX = hit.point.x - start.x
          p.grabDZ = hit.point.z - start.z
          this.deckDrag = { pointer: e.pointerId, x: e.clientX, y: e.clientY, plane: hit.point.y, startX: start.x, startZ: start.z, layout }
          canvas.style.cursor = 'grabbing'
          this.requestRender()
          return
        }
      }
      if (hit?.target.kind === 'voxel') {
        const live = this.voxelScatter
        const fragment = live?.fragments.get(hit.target.id)
        if (live && fragment) {
          p.mode = 'dragVoxel'
          p.id = fragment.id
          this.voxelAnimations.delete(fragment.id)
          const world = live.floor.localToWorld(fragment.position.clone())
          const fp = this.floorPoint(e, fragment.home.y)
          p.grabDX = (fp?.x ?? world.x) - world.x
          p.grabDZ = (fp?.z ?? world.z) - world.z
          this.setVoxelHover(fragment.id)
          canvas.style.cursor = 'grabbing'
          return
        }
      }
      // connection-edit gestures (2D parity; handles only exist in write mode)
      if (hit && !this.readonly_) {
        const t = hit.target
        this.connGrabY = hit.point.y
        if (t.kind === 'connEndpoint') {
          p.mode = 'connEdit'
          this.connEdit = { mode: 'endpoint', connId: t.id, end: t.end, preview: null, hoverShapeId: null }
          // pressed: coral-800 (the lit handles)
          this.handleUniforms.uPressId.value = t.end === 'source' ? 0 : 1
          this.requestRender()
          return
        }
        if (t.kind === 'connWaypoint') {
          const conn = this.data.connections.find((c) => c.id === t.id)
          this.handleUniforms.uPressId.value = 2 + t.index
          this.requestRender()
          p.mode = 'connEdit'
          this.connEdit = {
            mode: 'waypoint',
            connId: t.id,
            index: t.index,
            working: (conn?.waypoints ?? []).map((w) => ({ ...w })),
          }
          return
        }
        if (t.kind === 'connLabel') {
          const conn = this.data.connections.find((c) => c.id === t.id)
          if (conn) {
            // grabbing a label selects its connection (2D behavior) + starts the slide
            if (!this.selectedIds.has(t.id)) this.callbacks.onConnectionSelect(t.id)
            p.mode = 'connEdit'
            this.connEdit = {
              mode: 'label',
              connId: t.id,
              // start from where the label is DRAWN: a lit label may have
              // slid along its wire (or nudged across it) to miss a card, so
              // its stored (t, offset) is not where the pointer grabbed it
              t: this.connLabelOffsets.get(t.id)?.t ?? conn.labelPosition ?? 0.5,
              offset: Math.max(-40, Math.min(40, this.connLabelOffsets.get(t.id)?.offset ?? conn.labelOffset ?? 0)),
            }
          }
          return
        }
        if (t.kind === 'connection' && t.id === this.singleSelectedConnId()) {
          // press on the selected line arms a bend insert — materialized only
          // once the cursor moves, so a plain click doesn't add one
          const geom = this.connGeoms.get(t.id)
          const fp = this.floorPoint(e, this.connGrabY)
          if (geom && fp) {
            p.mode = 'connEdit'
            this.connEdit = {
              mode: 'pending',
              connId: t.id,
              index: nearestSegmentIndex(geom, fp.x, fp.z),
              start: { x: fp.x, y: fp.z },
            }
            return
          }
        }
      }
      if (hit && !this.readonly_ && (hit.target.kind === 'object' || hit.target.kind === 'group')) {
        p.mode = hit.target.kind === 'object' ? 'dragNode' : 'dragGroup'
        p.id = hit.target.id
        const rect =
          hit.target.kind === 'object'
            ? this.objectRect(this.data.objects.find((o) => o.id === hit.target.id)!)
            : this.groupRect(this.data.groups.find((g) => g.id === hit.target.id)!)
        const baseY = this.nodeGroups.get(hit.target.id)?.userData.baseY ?? 0
        const fp = this.floorPoint(e, baseY)
        p.grabDX = (fp?.x ?? rect.x) - rect.x
        p.grabDZ = (fp?.z ?? rect.y) - rect.y
        if (hit.target.kind === 'object') {
          this.captureSmartGuideCandidates(new Set([hit.target.id]))
        }
        if (hit.target.kind === 'group') {
          // capture start positions: dragging a platform carries its members
          // by the same delta (the 2D group-drag contract)
          const grp = this.data.groups.find((g) => g.id === hit.target.id)
          p.groupDrag = startGroupDrag(grp, rect, this.data.groups, this.data.objects, this.objectIdsOnScene())
          this.captureSmartGuideCandidates(new Set(grp?.objectIds ?? []), new Set([hit.target.id]))
        }
      } else if (hit && this.readonly_ && hit.target.kind !== 'connection') {
        p.mode = 'orbit' // read-only: shapes aren't draggable, orbit instead
        p.id = hit.target.id
      } else {
        p.mode = 'orbit'
        p.id = hit?.target.kind === 'connection' ? hit.target.id : null
      }
    })

    on('pointermove', (e) => {
      const p = this.pointer
      const dx = e.clientX - p.lastX
      const dy = e.clientY - p.lastY
      if (p.mode === 'idle') {
        const hit = this.pick(e)
        const kind = hit?.target.kind
        if (this.sky || this.clouds) this.hoverSky(e, hit?.target.kind === 'object' ? hit.target.id : null)
        this.setVoxelHover(hit?.target.kind === 'voxel' ? hit.target.id : null)
        this.setConnLabelHover(hit && (hit.target.kind === 'connection' || hit.target.kind === 'connLabel') ? hit.target.id : null)
        // a lit edit handle (or the selected head, the target grip): glow +
        // grow — the head and the knob light together (id 1)
        const ht = hit?.target
        this.publishDetail(ht)
        if (ht?.kind === 'decor') {
          this.boardTooltip.point(canvas, e, 'decor:' + ht.id, () => i18n.t('canvasViewChrome.camera.dragProp'))
        } else if (this.data.detailsOnHover) {
          this.boardTooltip.hide()
        } else if (ht?.kind === 'object' && !this.sky) {
          this.boardTooltip.point(canvas, e, 'node:' + ht.id, () => this.data.objects.find(o => o.id === ht.id)?.name)
        } else if (ht?.kind === 'connection') {
          // Hover normally reveals the entire plate. Only an overview
          // that still hides it needs the screen-space reading aid.
          this.boardTooltip.point(canvas, e, 'edge:' + ht.id, () =>
            this.connLabelScalers.find(s => s.connId === ht.id)?.shown.state === 'hidden'
              ? this.data.connections.find(c => c.id === ht.id)?.label : undefined)
        } else this.boardTooltip.hide()
        this.setHandleHover(
          this.editChrome && ht
            ? ht.kind === 'connEndpoint'
              ? ht.end === 'source'
                ? 0
                : 1
              : ht.kind === 'connWaypoint'
                ? 2 + ht.index
                : null
            : null,
        )
        canvas.style.cursor =
          !this.readonly_ && (kind === 'connEndpoint' || kind === 'connWaypoint')
            ? 'crosshair'
            : (!this.readonly_ && kind === 'connLabel') || kind === 'voxel' || kind === 'decor'
              ? 'grab'
              : hit
                ? 'pointer'
                : 'default'
        return
      }
      if (p.mode === 'dragDecor') {
        const drag = this.deckDrag
        if (!drag || e.pointerId !== drag.pointer || !p.id) return
        p.moved ||= Math.hypot(e.clientX - drag.x, e.clientY - drag.y) >= 4
        if (!p.moved) return
        const fp = this.floorPoint(e, drag.plane)
        if (fp && this.tabletop.slide(p.id, fp.x - p.grabDX, fp.z - p.grabDZ, drag.layout)) {
          canvas.style.cursor = 'grabbing'
          this.requestRender()
        } else canvas.style.cursor = 'not-allowed'
        return
      }
      if (Math.abs(dx) + Math.abs(dy) > 1) p.moved = true
      // Accumulate sub-threshold motion from the grab point on slow drags.
      if (!p.moved && (p.mode === 'dragNode' || p.mode === 'dragGroup')) return
      p.lastX = e.clientX
      p.lastY = e.clientY
      switch (p.mode) {
        case 'orbit':
          this.rig.hold(true)
          this.rig.orbitBy(dx, dy)
          break
        case 'pan':
          this.rig.panBy(dx, dy)
          break
        case 'dragVoxel': {
          const live = this.voxelScatter
          const fragment = p.id ? live?.fragments.get(p.id) : null
          if (!live || !fragment) break
          const fp = this.floorPoint(e, fragment.home.y)
          if (!fp) break
          const localX = fp.x - p.grabDX - live.floor.position.x
          const localZ = fp.z - p.grabDZ - live.floor.position.z
          fragment.position.set(
            localX,
            fragment.home.y + Math.max(this.theme3d?.pixelSnap ?? 1, fragment.size * 0.34),
            localZ,
          )
          fragment.rotationY += dx * 0.025
          this.voxelTransient.set(fragment.id, {
            dx: localX - fragment.home.x,
            dz: localZ - fragment.home.z,
            rotationY: fragment.rotationY,
          })
          this.updateVoxelFragment(fragment)
          this.requestRender()
          break
        }
        case 'dragNode':
        case 'dragGroup': {
          if (!p.id) break
          this.setGridDragging(true)
          const baseY = this.nodeGroups.get(p.id)?.userData.baseY ?? 0
          const fp = this.floorPoint(e, baseY)
          if (!fp) break
          const rawPos = { x: fp.x - p.grabDX, y: fp.z - p.grabDZ }
          const movingRect = p.mode === 'dragNode'
            ? (() => {
              const object = this.data.objects.find((entry) => entry.id === p.id)
              return object
                ? { id: object.id, x: rawPos.x, y: rawPos.y, width: object.size.width, height: object.size.height }
                : null
            })()
            : p.groupDrag
              ? { id: p.id, x: rawPos.x, y: rawPos.y, width: p.groupDrag.rect.w, height: p.groupDrag.rect.h }
              : null
          const correction = movingRect ? this.updateSmartGuides(movingRect) : { dx: 0, dy: 0 }
          const pos = { x: rawPos.x + correction.dx, y: rawPos.y + correction.dy }
          p.lastPos = pos
          this.preview ??= placementPreview(p.id, p.groupDrag, {
            nodes: this.nodeGroups, plates: this.groupPlates, connections: this.data.connections,
            layer: this.connLayer, labels: this.connLabelScalers, offsets: this.connLabelOffsets,
            moveSky: (id, x, baseY, z) => this.sky?.move(id, x, baseY, z),
          })
          this.preview?.(pos)
          this.requestRender()
          break
        }
        case 'connEdit': {
          const edit = this.connEdit
          if (!edit) break
          const fp = this.floorPoint(e, edit.mode === 'endpoint' ? this.connLayer.position.y : this.connGrabY)
          if (!fp) break
          const wp = { x: fp.x, y: fp.z }
          if (edit.mode === 'endpoint') {
            const drop = this.pickClient(e.clientX, e.clientY, CONN_DROP_KINDS)
            // Draw the preview under the cursor on the connection plane. Snap
            // to the actual hit on the elevated face, even on a tall tower.
            edit.preview = wp
            edit.hoverShapeId = drop?.target.id ?? null
            const rect = drop && this.rectOf(drop.target.id)
            edit.snap = drop && rect ? nearestAnchorIndex(rect, drop.point.x, drop.point.z) : undefined
          } else if (edit.mode === 'waypoint') {
            edit.working[edit.index] = wp
          } else if (edit.mode === 'pending') {
            // materialize the armed bend only after real movement (2D: 3 world units)
            if (Math.hypot(wp.x - edit.start.x, wp.y - edit.start.y) <= 3) break
            const conn = this.data.connections.find((c) => c.id === edit.connId)
            const working = (conn?.waypoints ?? []).map((w) => ({ ...w }))
            working.splice(edit.index, 0, wp)
            this.connEdit = { mode: 'waypoint', connId: edit.connId, index: edit.index, working }
            canvas.style.cursor = 'crosshair'
          } else {
            const geom = this.connGeoms.get(edit.connId)
            if (geom) {
              // project onto the path: t along it, clamped perpendicular offset
              const t = nearestTOnPath(geom, wp.x, wp.y)
              const pt = pathPoint(geom, t)
              const tan = pathTangent(geom, t)
              edit.t = t
              edit.offset = Math.max(-40, Math.min(40, (wp.x - pt.x) * -tan.y + (wp.y - pt.y) * tan.x))
            }
          }
          this.buildConnections()
          break
        }
      }
    })

    on('pointerup', (e) => {
      if (this.deckDrag) {
        if (this.deckDrag.pointer === e.pointerId) this.releaseDeck(false)
        return
      }
      const p = this.pointer
      if (p.mode === 'dragVoxel') {
        const id = p.id
        const clicked = !p.moved
        p.mode = 'idle'
        p.id = null
        canvas.style.cursor = 'grab'
        if (id) {
          if (clicked) this.kickVoxel(id)
          else this.settleVoxel(id)
        }
        return
      }
      // connection-edit commit (2D parity: working state → one store write)
      if (p.mode === 'connEdit') {
        const edit = this.connEdit
        p.mode = 'idle'
        this.connEdit = null
        const buildsBefore = this.connLabelPerf.connBuilds
        if (edit && p.moved) {
          if (edit.mode === 'endpoint') {
            if (edit.preview && edit.hoverShapeId) {
              const rect = this.rectOf(edit.hoverShapeId)
              if (rect) {
                this.callbacks.onConnectionAnchorMove?.(
                  edit.connId,
                  edit.end,
                  edit.hoverShapeId,
                  edit.snap ?? nearestAnchorIndex(rect, edit.preview.x, edit.preview.y),
                )
              }
            }
          } else if (edit.mode === 'waypoint') {
            this.callbacks.onConnectionWaypointsChange?.(
              edit.connId,
              edit.working.map((w) => ({ ...w })),
            )
          } else if (edit.mode === 'label') {
            // the offset as DRAWN (a lit plate stays on its wire: the drag
            // clamps it to the nudge — connLabelPlacement), not the pointer's
            this.callbacks.onConnectionLabelMove?.(edit.connId, edit.t, this.connLabelOffsets.get(edit.connId)?.offset ?? edit.offset)
          }
          this.callbacks.onDragEnd?.()
        }
        // drop in-flight overrides; store echo re-syncs — unless the echo
        // already arrived inside the callbacks above (the store writes
        // synchronously, and its setData rebuilt the layer from the new data
        // with connEdit cleared): building the same data twice put two
        // connection builds and two label first-slices in the pointerup task
        // (connBuildMs 14-15 ms each on 0ob3fum, connect-freeze 2026-10-11)
        if (this.connLabelPerf.connBuilds === buildsBefore) this.buildConnections()
        return
      }
      const wasDrag = p.mode === 'dragNode' || p.mode === 'dragGroup'
      const wasNode = p.mode === 'dragNode'
      const wasCamera = p.mode === 'orbit' || p.mode === 'pan'
      const dragId = p.id
      const clicked = !p.moved
      // An orbit / pan moves the camera IMMEDIATELY (rig.orbitBy / panBy, no
      // tween), so the frameTick settle edge never fires for it: the camera
      // has settled when the pointer is released. Without this the LOD and
      // the connection labels' whole / abbreviated / hidden reading
      // stayed those of the framing the orbit started from: with it removed,
      // a real-pointer orbit to polar 14 still read 4 whole / 6 hidden
      // (reports/view3d-quality/tp4-labels-mutB) against 9 / 1 with it
      // (tp4-labels-5, workbench).
      if (wasCamera && p.moved) this.updateNodeLod()
      this.rig.hold(false)
      p.mode = 'idle'
      p.id = null
      this.clearPlacementPreview()
      if (wasDrag && !clicked) {
        // Drop-snap to the half-grid (the 2D engine's gridSize 20 / 2 = 10):
        // the shape clips to the dot lattice exactly like the flat canvas.
        if (dragId && p.lastPos) {
          const snap = 10
          this.lastDropGuideSnap = { ...this.smartGuideSnap }
          const snapTo = (v: { x: number; y: number }) => ({
            x: this.smartGuideSnap.x ? v.x : Math.round(v.x / snap) * snap,
            y: this.smartGuideSnap.y ? v.y : Math.round(v.y / snap) * snap,
          })
          if (wasNode) {
            this.callbacks.onPlacementsCommit?.({ objects: [{ id: dragId, position: snapTo(p.lastPos) }], groups: [] })
          } else if (p.groupDrag) {
            const moves = groupDragMoves(dragId, p.groupDrag, p.lastPos, snapTo)
            this.callbacks.onPlacementsCommit?.({
              objects: moves.objects.map(([id, position]) => ({ id, position })),
              groups: moves.groups.map(([id, position]) => ({ id, position })),
            })
          }
        }
        this.callbacks.onDragEnd?.()
      }
      p.lastPos = null
      p.groupDrag = null
      this.clearSmartGuides(true)
      this.setGridDragging(false)
      if (!clicked) return
      // click semantics: select what was under the pointer, clear on background
      const hit = this.pick(e)
      if (!hit) {
        this.callbacks.onObjectSelect(null, false)
        return
      }
      switch (hit.target.kind) {
        case 'object':
          this.callbacks.onObjectSelect(hit.target.id, e.ctrlKey || e.metaKey || e.shiftKey)
          break
        case 'expand':
          // The corner expand glyph: a single click drills into the lower
          // level (the 2D tile button's contract). Falls back to select when
          // no drill host is wired.
          if (this.callbacks.onObjectOpen) this.callbacks.onObjectOpen(hit.target.id)
          else this.callbacks.onObjectSelect(hit.target.id, false)
          break
        case 'group':
          this.callbacks.onGroupSelect(hit.target.id)
          break
        case 'connection':
        case 'connLabel':
        case 'connEndpoint':
        case 'connWaypoint':
          this.callbacks.onConnectionSelect(hit.target.id)
          break
      }
    })

    on('lostpointercapture', (e) => {
      if (this.deckDrag?.pointer === e.pointerId) this.releaseDeck(true)
      this.cancelPlacementDrag()
    })

    on('pointercancel', (e) => {
      if (this.deckDrag) {
        if (this.deckDrag.pointer === e.pointerId) this.releaseDeck(true)
        return
      }
      const p = this.pointer
      this.cancelPlacementDrag()
      p.mode = 'idle'
      p.id = null
      p.lastPos = null
      p.groupDrag = null
      this.clearSmartGuides(true)
      this.setGridDragging(false)
      this.handleUniforms.uPressId.value = -1
      if (this.connEdit) {
        this.connEdit = null
        this.buildConnections()
      }
      canvas.style.cursor = 'default'
    })

    on('wheel', (e) => {
      this.boardTooltip.hide()
      this.publishDetail()
      e.preventDefault()
      // wheel dolly never sets pointer.mode — hold the showcase drift explicitly
      if (this.showcase) this.showcaseHoldUntil = performance.now() + SHOWCASE_RESUME_MS
      this.rig.dollySmooth(Math.exp((e.deltaY / 100) * 0.18))
      // Dolly is immediate (no tween) so the settle-edge in frameTick never
      // fires — without this, labels hidden by the projected-size LOD stayed
      // hidden after wheel-zooming in until something else forced a rebuild
      // (text would only appear after clicking a shape).
      this.updateNodeLod()
    }, { passive: false })

    on('contextmenu', (e) => e.preventDefault())

    // the pointer left the board: no connection is hovered any more
    on('pointerleave', () => {
      this.boardTooltip.hide()
      this.publishDetail()
      this.hoverSky(null, null)
      this.setConnLabelHover(null)
      this.setHandleHover(null)
    })

    on('dblclick', (e) => {
      const hit = this.pick(e as unknown as PointerEvent)
      if (hit?.target.kind === 'decor') {
        if (this.tabletop.reset(hit.target.id)) this.requestRender()
        return
      }
      // double-click a bend dot removes that bend (2D behavior)
      if (hit && hit.target.kind === 'connWaypoint' && !this.readonly_) {
        const t = hit.target
        const conn = this.data.connections.find((c) => c.id === t.id)
        this.callbacks.onConnectionWaypointsChange?.(
          t.id,
          (conn?.waypoints ?? []).filter((_, i) => i !== t.index),
        )
        return
      }
      if (hit && hit.target.kind === 'object') {
        if (this.callbacks.onObjectOpen) {
          this.callbacks.onObjectOpen(hit.target.id)
          return
        }
        const o = this.data.objects.find((x) => x.id === hit.target.id)
        if (!o) return
        const pose = this.rig.getPose()
        this.rig.tweenTo({
          ...pose,
          targetX: o.position.x + o.size.width / 2,
          targetZ: o.position.y + o.size.height / 2,
          distance: pose.distance * 0.65,
        })
      }
    })
  }
}

// ── shared generated textures ───────────────────────────────────────────────

const sharedTextures = new Map<string, THREE.CanvasTexture>()

/** Vertical two-stop gradient for the environment background (sRGB, cached). */
function gradientTexture(top: string, bottom: string): THREE.CanvasTexture {
  const key = `grad|${top}|${bottom}`
  const cached = sharedTextures.get(key)
  if (cached) return cached
  const canvas = document.createElement('canvas')
  canvas.width = 2
  canvas.height = 256
  const ctx = canvas.getContext('2d')!
  const g = ctx.createLinearGradient(0, 0, 0, 256)
  g.addColorStop(0, top)
  g.addColorStop(1, bottom)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 2, 256)
  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  sharedTextures.set(key, tex)
  return tex
}

/** Soft radial blob (white→transparent) used as alphaMap for every shadow. */
function blobTexture(): THREE.CanvasTexture {
  const cached = sharedTextures.get('blob')
  if (cached) return cached
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const g = ctx.createRadialGradient(size / 2, size / 2, size * 0.1, size / 2, size / 2, size * 0.5)
  g.addColorStop(0, 'rgba(255,255,255,1)')
  g.addColorStop(0.65, 'rgba(255,255,255,0.55)')
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, size, size)
  const tex = new THREE.CanvasTexture(canvas)
  sharedTextures.set('blob', tex)
  return tex
}

/** A comparable form of the label boxes the decor keeps off (0.01 px). */
function labelBoxesSig(boxes: readonly { x: number; y: number; w: number; h: number }[]): string {
  return boxes.map((b) => `${b.x.toFixed(2)},${b.y.toFixed(2)},${b.w.toFixed(2)},${b.h.toFixed(2)}`).join(';')
}
