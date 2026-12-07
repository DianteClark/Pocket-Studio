/**
 * Pocket Studio project format, version 1.
 *
 * A project is a folder:
 *   project.json          ProjectFile
 *   scenes/*.json         SceneFile, one per scene
 *   objects/*.json        ObjectFile, one per object type
 *   art/, audio/, ...     assets referenced by relative path
 *   .engine/              caches (never read by the loader, ignored by Git)
 *
 * Everything is referenced by stable `id`, never by name or file name,
 * so renaming never breaks references.
 */

export const FORMAT_VERSION = 1;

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
}

export interface SceneFile {
  id: Id;
  name: string;
  width: number;
  height: number;
  backgroundColor: HexColor;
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

export type ObjectFile = SpriteObjectFile | BoxObjectFile;
export type ObjectKind = ObjectFile['kind'];

/** A whole project loaded into memory: what the runtime consumes. */
export interface ProjectBundle {
  project: ProjectFile;
  scenes: Record<Id, SceneFile>;
  objects: Record<Id, ObjectFile>;
}
