/**
 * Pocket Studio project format, version 1.
 *
 * A project is a folder:
 *   project.json          ProjectFile
 *   scenes/*.json         SceneFile, one per scene
 *   objects/*.json        ObjectFile, one per object type
 *   events/*.json         EventSheetFile, game logic (usually one per scene)
 *   tilesets/*.json       TilesetFile, an image cut into tiles for tile layers
 *   art/, audio/, ...     assets referenced by relative path
 *   .engine/              caches (never read by the loader, ignored by Git)
 *
 * Everything is referenced by stable `id`, never by name or file name,
 * so renaming never breaks references.
 */

export const FORMAT_VERSION = 4;

export type Id = string;
export type VarValue = number | string | boolean;
/** CSS-style hex colour: #rgb, #rrggbb or #rrggbbaa. */
export type HexColor = string;

export interface ProjectFile {
  formatVersion: number;
  name: string;
  /** Logical game resolution in pixels. The view is scaled to fit the window. */
  resolution: { width: number; height: number };
  startScene: Id;
  /** Pixel art mode: nearest-neighbour sampling and integer scaling. */
  pixelArt: boolean;
  /** Colour shown outside the scene (letterbox bars). */
  backgroundColor: HexColor;
  /** Global variables and their starting values (score, lives…). Shared by every scene. */
  globals: Record<string, VarValue>;
}

export interface SceneFile {
  id: Id;
  name: string;
  width: number;
  height: number;
  backgroundColor: HexColor;
  /** Id of the event sheet that runs in this scene. */
  eventSheet?: Id;
  /** Drawn back to front. */
  layers: LayerData[];
}

export interface LayerData {
  id: Id;
  name: string;
  /** 1 = moves with the camera, 0 = fixed to the screen. */
  parallaxX: number;
  parallaxY: number;
  visible: boolean;
  instances: InstanceData[];
  /** Present on tile layers: a grid of tiles drawn under this layer's instances. */
  tiles?: TileLayerData;
}

/**
 * A grid of tiles, top-left at (0, 0), cells the size of the tileset's tiles.
 * One string per row so Git diffs show which rows changed: tile numbers
 * separated by spaces, "." for an empty cell, e.g. "0 1 1 2 . . 16".
 * Trailing empty cells and rows are left out.
 */
export interface TileLayerData {
  tileset: Id;
  rows: string[];
}

export type TileSolidity = 'solid' | 'oneWay';

/** An image cut into a grid of tiles, numbered left to right, top to bottom from 0. */
export interface TilesetFile {
  id: Id;
  name: string;
  /** Project-relative path to the image. */
  image: string;
  tileWidth: number;
  tileHeight: number;
  /** Per-tile settings, by tile number. Tiles not listed are decoration (not solid). */
  tiles?: Record<string, { solid?: TileSolidity }>;
  /** Auto-tiling: paint the terrain and the right edge/corner tiles are picked for you. */
  terrains?: TerrainData[];
}

/**
 * A terrain picks a tile from which of the 4 neighbours are the same terrain:
 * `tiles[mask]` where mask = up 1 + right 2 + down 4 + left 8. So tiles[0] is a
 * lone cell, tiles[15] is surrounded, tiles[14] (right+down+left) has open
 * sky above: a grass top.
 */
export interface TerrainData {
  id: Id;
  name: string;
  /** 16 tile numbers, indexed by neighbour mask. */
  tiles: number[];
}

export interface InstanceData {
  id: Id;
  /** Id of an ObjectFile. */
  object: Id;
  x: number;
  y: number;
  /** Degrees, clockwise. */
  angle?: number;
  scaleX?: number;
  scaleY?: number;
  /** Overrides of the object type's default variables. */
  variables?: Record<string, VarValue>;
}

export interface BehaviorData {
  /** Behavior type name, e.g. "bounce", "eightDirection". */
  type: string;
  props: Record<string, VarValue>;
}

interface ObjectBase {
  id: Id;
  name: string;
  /** Pivot point as a fraction of the size: 0.5, 0.5 = centre. */
  originX: number;
  originY: number;
  behaviors: BehaviorData[];
  variables?: Record<string, VarValue>;
  /** Optional state machine: each copy of the object is always in exactly one state. */
  stateMachine?: StateMachineData;
}

/**
 * A state machine, drawn as boxes (states) and arrows (transitions).
 * Each copy of the object is in one state at a time. Every tick, the
 * transitions leaving its state are checked in order; the first whose
 * conditions are all true moves it to the target state. Then the events of
 * its (new) state run, with that copy picked as Self.
 */
export interface StateMachineData {
  /** State each copy starts in. */
  initial: Id;
  states: StateData[];
  transitions: TransitionData[];
}

export interface StateData {
  id: Id;
  name: string;
  /** Position of the box in the diagram. */
  x: number;
  y: number;
  /** Sprite animation to play on entering this state (optional). */
  animation?: string;
  /** Events that run while in this state (use "On entering state" for one-off actions). */
  events: EventItem[];
}

export interface TransitionData {
  id: Id;
  /** State it leaves from, or "*" for any state. */
  from: Id;
  to: Id;
  /** All must be true (none = move straight away). */
  conditions: ConditionData[];
}

export interface AnimationData {
  /** Frame indices into the sprite sheet, left to right, top to bottom. */
  frames: number[];
  fps: number;
  loop: boolean;
}

export interface SpriteObjectFile extends ObjectBase {
  kind: 'sprite';
  /** Project-relative path to a PNG sprite sheet. */
  image: string;
  frameWidth: number;
  frameHeight: number;
  animations: Record<string, AnimationData>;
  defaultAnimation: string;
}

/** Coloured rectangle. The placeholder object: drop it in, play, swap art in later. */
export interface BoxObjectFile extends ObjectBase {
  kind: 'box';
  width: number;
  height: number;
  color: HexColor;
}

/** A box of text, e.g. a score display. Text can be changed by events. */
export interface TextObjectFile extends ObjectBase {
  kind: 'text';
  text: string;
  /** Size of the text box; text is wrapped and aligned inside it. */
  width: number;
  height: number;
  fontSize: number;
  color: HexColor;
  align: 'left' | 'center' | 'right';
  /** Optional 1-pixel drop shadow, so text stays readable on any background. */
  shadow?: HexColor;
}

export type ObjectFile = SpriteObjectFile | BoxObjectFile | TextObjectFile;
export type ObjectKind = ObjectFile['kind'];

// ---------------------------------------------------------------------------
// Event sheets
// ---------------------------------------------------------------------------

/**
 * A parameter value. Numbers and text are written as expressions
 * ("Score + 1", "\"Coins: \" + Coins"); choices (an object, a comparison, an
 * input action) are plain strings; switches are booleans.
 */
export type ParamValue = string | number | boolean;

export interface ConditionData {
  id: Id;
  /** Catalog name, e.g. "object.collidesWith". */
  type: string;
  /** Object type this condition tests (omitted for System / Input conditions). */
  object?: Id;
  params: Record<string, ParamValue>;
  /** True = the condition is inverted ("is NOT overlapping"). */
  negated?: boolean;
}

export interface ActionData {
  id: Id;
  /** Catalog name, e.g. "object.destroy". */
  type: string;
  /** Object type the action applies to (omitted for System actions). */
  object?: Id;
  params: Record<string, ParamValue>;
}

/** "When all of these are true, do these" — plus sub-events that run only if this one does. */
export interface EventBlock {
  kind: 'event';
  id: Id;
  conditions: ConditionData[];
  actions: ActionData[];
  children: EventItem[];
  disabled?: boolean;
}

/** A named, collapsible bundle of events that can be switched off together. */
export interface EventGroup {
  kind: 'group';
  id: Id;
  name: string;
  children: EventItem[];
  disabled?: boolean;
}

export interface EventComment {
  kind: 'comment';
  id: Id;
  text: string;
}

export type EventItem = EventBlock | EventGroup | EventComment;

export interface EventSheetFile {
  id: Id;
  name: string;
  /** Run top to bottom, every tick. */
  events: EventItem[];
}

/** A whole project loaded into memory: what the runtime consumes. */
export interface ProjectBundle {
  project: ProjectFile;
  scenes: Record<Id, SceneFile>;
  objects: Record<Id, ObjectFile>;
  events: Record<Id, EventSheetFile>;
  tilesets: Record<Id, TilesetFile>;
}
