// Typed doorway to the shared glTF mesh libraries (pure ESM shared with the server and CLIs).
import * as gltf from '../../shared/mesh/gltf.js';
import * as model from '../../shared/mesh/model.js';
import * as validate from '../../shared/mesh/validate.js';

export const GL: any = gltf;
export const MM: any = model;
export const MV: any = validate;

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
}

export interface GltfDoc { asset?: any; nodes?: any[]; [k: string]: any }

export interface ValidationIssue { code: string; path: string; message: string; count?: number }
export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  stats: any;
}
