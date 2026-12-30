// Typed doorway to the shared glTF mesh libraries (pure ESM shared with the server and CLIs).
import * as gltf from '../../shared/mesh/gltf.js';
import * as model from '../../shared/mesh/model.js';
import * as validate from '../../shared/mesh/validate.js';
import * as rig3dModel from '../../shared/rig3d/model.js';
import * as rig3dClips from '../../shared/rig3d/clips.js';
import * as rig3dEvaluate from '../../shared/rig3d/evaluate.js';
import * as rig3dAnalyze from '../../shared/rig3d/analyze.js';
import * as rig3dExport from '../../shared/rig3d/export.js';
import * as rig3dMath from '../../shared/rig3d/math.js';
import * as rig3dApi from '../../shared/rig3d/api.js';
import * as scene3dModel from '../../shared/scene3d/model.js';
import * as scene3dLod from '../../shared/scene3d/lod.js';
import * as scene3dCollision from '../../shared/scene3d/collision.js';

export const GL: any = gltf;
export const MM: any = model;
export const MV: any = validate;
export const R3: any = rig3dModel;
export const R3C: any = rig3dClips;
export const R3E: any = rig3dEvaluate;
export const R3A: any = rig3dAnalyze;
export const R3X: any = rig3dExport;
export const R3M: any = rig3dMath;
export const R3Api: any = rig3dApi;
export const S3: any = scene3dModel;
export const S3L: any = scene3dLod;
export const S3C: any = scene3dCollision;

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
  center: [number, number, number];
}

export interface ModelNode {
  index: number;
  name: string;
  parent: number | null;
  path: number[];
  mesh: number | null;
  translation: number[];
  rotation: number[];
  scale: number[];
}

export interface ModelStats {
  nodes: number; meshes: number; primitives: number; vertices: number; triangles: number;
  materials: number; textures: number; images: number;
}

export interface MeshModel {
  json: any;
  bin: Uint8Array | null;
  buffers: Uint8Array[];
  nodes: ModelNode[];
  primitives: any[];
  materials: any[];
  textures: any[];
  images: any[];
  bounds: Bounds | null;
  stats: ModelStats;
  extensionsRequired?: string[];
  extensionsUsed?: string[];
  extensionsDecoded?: string[];
}

export interface GltfDoc { asset?: any; nodes?: any[]; [k: string]: any }

export interface ValidationIssue { code: string; path: string; message: string; count?: number }
export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  stats: any;
}
