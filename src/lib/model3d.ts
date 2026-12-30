// Shared three.js viewer for the 3D tab and the small model preview dialog. Loaded on demand so
// three.js only downloads when someone looks at a model.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { api, isScene3dPath } from './api';
import { readVox } from './formats';
import { formatSceneErrors, loadSceneFile } from '../model3d/scene';
import { buildTHREEScene, createTextureCache, loadModelFile } from '../model3d/load';

export type ViewName = 'persp' | 'front' | 'right' | 'back' | 'left';

// Camera positions for the four orthographic views used by bin/mesh.mjs render (glTF +Y up):
// front looks from +Z toward -Z, right from +X, back from -Z, left from -X.
const VIEW_DIRS: Record<Exclude<ViewName, 'persp'>, [number, number, number]> = {
  front: [0, 0, 1],
  right: [1, 0, 0],
  back: [0, 0, -1],
  left: [-1, 0, 0],
};
const PERSP_DIR: [number, number, number] = [1.3, 0.9, 1.6];

export interface PickHit {
  nodeIndex: number | null;
  primitiveIndex: number | null;
  faceIndex?: number | null;
  point?: [number, number, number] | null;
}

export interface MeshSelectionHighlight {
  /** World-space vertex positions, xyz per vertex. */
  positions: ArrayLike<number>;
  /** Triangle indices into positions. */
  indices: ArrayLike<number>;
  faces?: number[] | null;
  vertices?: number[] | null;
}

/** Nearest vertex of a picked triangle to a world-space hit point (or the first corner). */
export function nearestVertexInFace(primitive: { positions: ArrayLike<number>; indices: ArrayLike<number> } | null | undefined, faceIndex: number | null | undefined, point?: ArrayLike<number> | null): number | null {
  if (!primitive || faceIndex == null || !Number.isInteger(faceIndex) || faceIndex < 0) return null;
  const base = faceIndex * 3;
  if (base + 2 >= primitive.indices.length) return null;
  const corners = [primitive.indices[base], primitive.indices[base + 1], primitive.indices[base + 2]];
  const vertexCount = Math.floor(primitive.positions.length / 3);
  const valid = corners.filter((v) => Number.isInteger(v) && v >= 0 && v < vertexCount);
  if (!valid.length) return null;
  if (!point || point.length < 3) return valid[0];
  let best = valid[0];
  let bestDist = Infinity;
  for (const v of valid) {
    const dx = primitive.positions[v * 3] - Number(point[0]);
    const dy = primitive.positions[v * 3 + 1] - Number(point[1]);
    const dz = primitive.positions[v * 3 + 2] - Number(point[2]);
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bestDist) { bestDist = d; best = v; }
  }
  return best;
}

/** Three.js overlay for selected mesh faces and vertices, drawn above the model. */
export function createMeshSelectionObject(highlight: MeshSelectionHighlight | null | undefined): THREE.Group | null {
  if (!highlight) return null;
  const positions = highlight.positions || [];
  const indices = highlight.indices || [];
  const vertexCount = Math.floor(positions.length / 3);
  const faces = (highlight.faces || []).filter((f) => Number.isInteger(f) && f >= 0 && f * 3 + 2 < indices.length);
  const vertices = [...new Set((highlight.vertices || []).filter((v) => Number.isInteger(v) && v >= 0 && v < vertexCount))].sort((a, b) => a - b);
  if (!faces.length && !vertices.length) return null;
  const group = new THREE.Group();
  group.name = 'mesh-selection';
  if (faces.length) {
    const tri: number[] = [];
    const edges: number[] = [];
    for (const f of faces) {
      const a = indices[f * 3], b = indices[f * 3 + 1], c = indices[f * 3 + 2];
      if (a < 0 || b < 0 || c < 0 || a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
      const p = (v: number) => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
      const pa = p(a), pb = p(b), pc = p(c);
      tri.push(...pa, ...pb, ...pc);
      edges.push(...pa, ...pb, ...pb, ...pc, ...pc, ...pa);
    }
    if (tri.length) {
      const fillGeo = new THREE.BufferGeometry();
      fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(tri, 3));
      const fillMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.45, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
      const fill = new THREE.Mesh(fillGeo, fillMat);
      fill.renderOrder = 950;
      fill.frustumCulled = false;
      group.add(fill);
      const edgeGeo = new THREE.BufferGeometry();
      edgeGeo.setAttribute('position', new THREE.Float32BufferAttribute(edges, 3));
      const edgeMat = new THREE.LineBasicMaterial({ color: 0xffd60a, depthTest: false, depthWrite: false, transparent: true });
      const lines = new THREE.LineSegments(edgeGeo, edgeMat);
      lines.renderOrder = 951;
      lines.frustumCulled = false;
      group.add(lines);
    }
  }
  if (vertices.length) {
    const pts: number[] = [];
    for (const v of vertices) pts.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    const addPoints = (color: number, size: number, order: number) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const mat = new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, depthWrite: false, transparent: true });
      const obj = new THREE.Points(geo, mat);
      obj.renderOrder = order;
      obj.frustumCulled = false;
      group.add(obj);
    };
    addPoints(0x0b1220, 11, 952);
    addPoints(0x22d3ee, 7, 953);
  }
  return group.children.length ? group : null;
}

export interface BoneOverlay {
  /** Flat xyz pairs for LineSegments: parent joint to child joint. */
  segments: number[];
  /** Flat xyz positions for Points: one per evaluated joint. */
  points: number[];
}

export interface JointScreenPoint { id: string; x: number; y: number; z: number }

/** World position of every joint with a finite evaluated position. */
export function jointWorldPositions(rig: any, pose: any): Map<string, number[]> {
  const joints = Array.isArray(rig?.skeleton?.joints) ? rig.skeleton.joints : [];
  const positioned = new Map<string, number[]>();
  for (const joint of joints) {
    const id = joint?.id;
    if (typeof id !== 'string') continue;
    const p = pose?.joints?.[id]?.worldPos;
    if (!Array.isArray(p) || p.length < 3) continue;
    const out = [Number(p[0]), Number(p[1]), Number(p[2])];
    if (!out.every(Number.isFinite)) continue;
    positioned.set(id, out);
  }
  return positioned;
}

/** Build the skeleton overlay from a rig and its evaluated pose (world positions per joint). */
export function boneOverlaySegments(rig: any, pose: any): BoneOverlay {
  const joints = Array.isArray(rig?.skeleton?.joints) ? rig.skeleton.joints : [];
  const points: number[] = [];
  const segments: number[] = [];
  const positioned = jointWorldPositions(rig, pose);
  for (const joint of joints) {
    const id = joint?.id;
    if (typeof id !== 'string') continue;
    const p = positioned.get(id);
    if (!p) continue;
    points.push(p[0], p[1], p[2]);
  }
  for (const joint of joints) {
    const id = joint?.id;
    if (typeof id !== 'string') continue;
    const child = positioned.get(id);
    const parentId = joint?.parent ?? pose?.joints?.[id]?.parent ?? null;
    if (!child || typeof parentId !== 'string') continue;
    const parent = positioned.get(parentId);
    if (!parent) continue;
    segments.push(parent[0], parent[1], parent[2], child[0], child[1], child[2]);
  }
  return { segments, points };
}

/** Project evaluated joint positions into canvas pixels for joint picking and call out. */
export function jointScreenPositions(rig: any, pose: any, camera: any, width: number, height: number): JointScreenPoint[] {
  if (!camera || !(width > 0) || !(height > 0)) return [];
  camera.updateMatrixWorld?.();
  const v = new THREE.Vector3();
  const out: JointScreenPoint[] = [];
  for (const [id, p] of jointWorldPositions(rig, pose)) {
    v.set(p[0], p[1], p[2]).project(camera);
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
    if (v.z < -1 || v.z > 1) continue;
    out.push({ id, x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height, z: v.z });
  }
  return out;
}

/** Nearest visible joint within `radius` pixels of a pointer position. */
export function pickJointAt(rig: any, pose: any, camera: any, width: number, height: number, x: number, y: number, radius = 12): string | null {
  const hits = jointScreenPositions(rig, pose, camera, width, height)
    .map((p) => ({ id: p.id, z: p.z, d: Math.hypot(p.x - x, p.y - y) }))
    .filter((p) => p.d <= radius)
    .sort((a, b) => a.d - b.d || a.z - b.z);
  return hits.length ? hits[0].id : null;
}

/** Three.js objects for the skeleton overlay, drawn above textures and wireframe. */
export function createBoneOverlayObject(rig: any, pose: any, opts: { selectedJoint?: string | null } = {}): THREE.Group | null {
  const overlay = boneOverlaySegments(rig, pose);
  if (!overlay.segments.length && !overlay.points.length) return null;
  const group = new THREE.Group();
  group.name = 'bones';
  if (overlay.segments.length) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(overlay.segments, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0x22d3ee, depthTest: false, depthWrite: false, transparent: true });
    const lines = new THREE.LineSegments(geo, mat);
    // View helper: skip depth so the skeleton stays readable over textured and wireframe meshes.
    lines.renderOrder = 900;
    lines.frustumCulled = false;
    group.add(lines);
  }
  if (overlay.points.length) {
    const addPoints = (color: number, size: number, order: number) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(overlay.points, 3));
      const mat = new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, depthWrite: false, transparent: true });
      const pts = new THREE.Points(geo, mat);
      pts.renderOrder = order;
      pts.frustumCulled = false;
      group.add(pts);
    };
    addPoints(0x0b1220, 9, 901);
    addPoints(0xffd60a, 5, 902);
  }
  const selected = typeof opts.selectedJoint === 'string' ? jointWorldPositions(rig, pose).get(opts.selectedJoint) : null;
  if (selected) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(selected, 3));
    const mat = new THREE.PointsMaterial({ color: 0x0c8ce9, size: 10, sizeAttenuation: false, depthTest: false, depthWrite: false, transparent: true });
    const mark = new THREE.Points(geo, mat);
    mark.name = 'selected-joint';
    mark.renderOrder = 903;
    mark.frustumCulled = false;
    group.add(mark);
  }
  return group;
}

export interface Viewer {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  content: THREE.Object3D | null;
  view: ViewName;
  wireframe: boolean;
  gridVisible: boolean;
  axesVisible: boolean;
  onPick?: (hit: PickHit | null, shift: boolean) => void;
  onJointPick?: (jointId: string | null, shift: boolean) => void;
  /** Called when the camera's distance to the orbit target changes (for camera-driven LOD selection). */
  onCameraChange?: (distance: number) => void;
  setContent(object: THREE.Object3D | null, opts?: { bounds?: { min: number[]; max: number[] } | null; frame?: boolean }): void;
  setView(view: ViewName): void;
  setWireframe(on: boolean): void;
  setGrid(on: boolean): void;
  setAxes(on: boolean): void;
  setBones(rig: any, pose: any, opts?: { selectedJoint?: string | null }): void;
  setSelectionBox(bounds: { min: number[]; max: number[] } | null): void;
  setMeshSelection(highlight: MeshSelectionHighlight | null): void;
  frame(): void;
  dispose(): void;
}

const toBox = (b: { min: number[]; max: number[] }): THREE.Box3 =>
  new THREE.Box3(new THREE.Vector3(b.min[0], b.min[1], b.min[2]), new THREE.Vector3(b.max[0], b.max[1], b.max[2]));

const finiteBounds = (b: any): b is { min: number[]; max: number[] } =>
  !!b && Array.isArray(b.min) && Array.isArray(b.max) &&
  b.min.length === 3 && b.max.length === 3 &&
  [...b.min, ...b.max].every((v) => typeof v === 'number' && Number.isFinite(v));

function disposeObject(obj: THREE.Object3D) {
  obj.traverse((c: any) => {
    c.geometry?.dispose?.();
    const m = c.material;
    // Material.dispose leaves its map alive: base-colour textures are owned by the per-file cache.
    if (Array.isArray(m)) m.forEach((x) => x?.dispose?.());
    else m?.dispose?.();
  });
}

/** Create the renderer, lights, controls and reusable grid/axes helpers inside `host`. */
export function createViewer(host: HTMLElement, opts: { autoRotate?: boolean } = {}): Viewer {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  host.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(3, 5, 4);
  scene.add(sun);
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 5000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = !!opts.autoRotate;
  controls.autoRotateSpeed = 1.2;
  if (opts.autoRotate) renderer.domElement.addEventListener('pointerdown', () => { controls.autoRotate = false; }, { once: true });

  const resize = () => {
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  let bounds: { min: number[]; max: number[] } | null = null;
  let box = new THREE.Box3();
  let grid: THREE.GridHelper | null = null;
  let axes: THREE.AxesHelper | null = null;
  let selection: THREE.Box3Helper | null = null;
  let meshSelection: THREE.Group | null = null;
  let bones: THREE.Group | null = null;
  let boneRig: any = null;
  let bonePose: any = null;
  let content: THREE.Object3D | null = null;
  let raf = 0;

  const viewer: Viewer = {
    renderer, scene, camera, controls,
    content: null, view: 'persp', wireframe: false, gridVisible: false, axesVisible: false,
    setContent(object, o = {}) {
      if (content && content !== object) { scene.remove(content); disposeObject(content); }
      content = object;
      viewer.content = object;
      if (object) scene.add(object);
      if (o.bounds && finiteBounds(o.bounds)) {
        bounds = { min: [...o.bounds.min], max: [...o.bounds.max] };
      } else if (object) {
        const b = new THREE.Box3().setFromObject(object);
        if (!b.isEmpty() && b.min.toArray().every(Number.isFinite) && b.max.toArray().every(Number.isFinite)) {
          bounds = { min: b.min.toArray(), max: b.max.toArray() };
        } else bounds = null;
      } else bounds = null;
      rebuildHelpers();
      if (o.frame) viewer.frame();
    },
    setView(view) {
      viewer.view = view;
      viewer.frame();
    },
    setWireframe(on) {
      viewer.wireframe = !!on;
      content?.traverse((c: any) => { if (c.isMesh && c.material && !Array.isArray(c.material)) c.material.wireframe = viewer.wireframe; });
    },
    setGrid(on) {
      viewer.gridVisible = !!on;
      if (grid) grid.visible = viewer.gridVisible;
    },
    setAxes(on) {
      viewer.axesVisible = !!on;
      if (axes) axes.visible = viewer.axesVisible;
    },
    setBones(rig, pose, opts = {}) {
      if (bones) {
        scene.remove(bones);
        disposeObject(bones);
        bones = null;
      }
      boneRig = null;
      bonePose = null;
      if (!rig || !pose) return;
      const group = createBoneOverlayObject(rig, pose, opts);
      if (!group) return;
      bones = group;
      boneRig = rig;
      bonePose = pose;
      scene.add(group);
    },
    setSelectionBox(b) {
      if (selection) { scene.remove(selection); selection.geometry.dispose(); (selection.material as any).dispose(); selection = null; }
      if (!b || !finiteBounds(b)) return;
      selection = new THREE.Box3Helper(toBox(b), 0x0c8ce9);
      (selection.material as any).depthTest = false;
      selection.renderOrder = 5;
      scene.add(selection);
    },
    setMeshSelection(highlight) {
      if (meshSelection) { scene.remove(meshSelection); disposeObject(meshSelection); meshSelection = null; }
      const overlay = createMeshSelectionObject(highlight);
      if (!overlay) return;
      meshSelection = overlay;
      scene.add(meshSelection);
    },
    frame() {
      if (!bounds) return;
      box = toBox(bounds);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z);
      if (!(maxDim > 0) || !Number.isFinite(maxDim)) return;
      const radius = Math.max(0.5 * Math.hypot(size.x, size.y, size.z), maxDim * 0.5, 1e-4);
      const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
      const dist = (radius / Math.sin(halfFov)) * 1.15 * Math.max(1, 1 / Math.max(camera.aspect, 0.01));
      const dir = viewer.view === 'persp' ? PERSP_DIR : VIEW_DIRS[viewer.view];
      const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      camera.position.set(center.x + (dir[0] / len) * dist, center.y + (dir[1] / len) * dist, center.z + (dir[2] / len) * dist);
      camera.up.set(0, 1, 0);
      camera.near = Math.max(radius / 1000, 0.0001);
      camera.far = Math.max(dist + radius * 50, radius * 100);
      camera.updateProjectionMatrix();
      controls.target.copy(center);
      controls.update();
    },
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      if (content) { scene.remove(content); disposeObject(content); content = null; }
      if (grid) { scene.remove(grid); grid.geometry.dispose(); (grid.material as any).dispose?.(); grid = null; }
      if (axes) { scene.remove(axes); axes.geometry.dispose(); (axes.material as any).dispose?.(); axes = null; }
      if (selection) { scene.remove(selection); selection.geometry.dispose(); (selection.material as any).dispose(); selection = null; }
      if (meshSelection) { scene.remove(meshSelection); disposeObject(meshSelection); meshSelection = null; }
      if (bones) { scene.remove(bones); disposeObject(bones); bones = null; }
      boneRig = null;
      bonePose = null;
      controls.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };

  function rebuildHelpers() {
    if (grid) { scene.remove(grid); grid.geometry.dispose(); (grid.material as any).dispose?.(); grid = null; }
    if (axes) { scene.remove(axes); axes.geometry.dispose(); (axes.material as any).dispose?.(); axes = null; }
    if (!bounds) return;
    const b = toBox(bounds);
    const size = b.getSize(new THREE.Vector3());
    const center = b.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    const pow = Math.pow(10, Math.floor(Math.log10(maxDim)));
    const step = Math.max(pow / 2, 1e-6);
    const span = Math.max(step * 10, maxDim * 2);
    const divisions = Math.max(2, Math.min(40, Math.round(span / step)));
    grid = new THREE.GridHelper(span, divisions, 0x5a5a5a, 0x3a3a3a);
    (grid.material as any).transparent = true;
    (grid.material as any).opacity = 0.55;
    grid.position.set(center.x, 0, center.z);
    grid.visible = viewer.gridVisible;
    scene.add(grid);
    axes = new THREE.AxesHelper(Math.max(maxDim * 0.6, step));
    axes.visible = viewer.axesVisible;
    scene.add(axes);
  }

  // Picking: a click (not a drag) raycasts the content; the hit carries its glTF node index.
  let down: { x: number; y: number } | null = null;
  const raycaster = new THREE.Raycaster();
  const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
  const onUp = (e: PointerEvent) => {
    if (!down) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    down = null;
    if (moved > 4) return;
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (boneRig && bonePose && viewer.onJointPick) {
      const jointId = pickJointAt(boneRig, bonePose, camera, rect.width, rect.height, e.clientX - rect.left, e.clientY - rect.top, 12);
      if (jointId) { viewer.onJointPick(jointId, e.shiftKey); return; }
    }
    if (!viewer.onPick) return;
    if (!content) { viewer.onPick(null, e.shiftKey); return; }
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(content.children, true);
    const hit = hits.find((h: any) => h.object?.userData?.nodeIndex != null) || hits[0];
    if (!hit) { viewer.onPick(null, e.shiftKey); return; }
    const ud = (hit.object as any).userData || {};
    const point = hit.point ? [hit.point.x, hit.point.y, hit.point.z] as [number, number, number] : null;
    viewer.onPick({
      nodeIndex: ud.nodeIndex ?? null,
      primitiveIndex: ud.primitiveIndex ?? null,
      faceIndex: hit.faceIndex ?? null,
      point,
    }, e.shiftKey);
  };
  renderer.domElement.addEventListener('pointerdown', onDown);
  renderer.domElement.addEventListener('pointerup', onUp);

  let lastDistance = -1;
  const loop = () => {
    controls.update();
    const distance = controls.target.distanceTo(camera.position);
    if (Math.abs(distance - lastDistance) > 1e-4) {
      lastDistance = distance;
      viewer.onCameraChange?.(distance);
    }
    renderer.render(scene, camera);
    raf = requestAnimationFrame(loop);
  };
  loop();
  return viewer;
}

/** Preview dialog model viewer (glTF, OBJ, FBX, MagicaVoxel) with slow auto-rotation until touched. */
export async function mountModel(host: HTMLElement, path: string, onInfo?: (s: string) => void): Promise<() => void> {
  if (isScene3dPath(path)) throw new Error('scene3d files open with the scene preview');
  const viewer = createViewer(host, { autoRotate: true });
  const ext = path.split('.').pop()!.toLowerCase();
  let obj: THREE.Object3D;
  let bounds: { min: number[]; max: number[] } | null = null;
  let extraDispose: (() => void) | null = null;
  if (ext === 'vox') {
    const v = await readVox(path);
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.85 });
    const mesh = new THREE.InstancedMesh(geo, mat, v.voxels.length);
    const m = new THREE.Matrix4(), col = new THREE.Color();
    v.voxels.forEach((p, i) => { m.setPosition(p.x, p.z, -p.y); mesh.setMatrixAt(i, m); mesh.setColorAt(i, col.setHex(v.palette[(p.c - 1) & 255])); });
    mesh.computeBoundingBox?.(); mesh.computeBoundingSphere?.();
    obj = mesh;
    bounds = { min: [-0.5, -0.5, -v.size[1] + 0.5], max: [v.size[0] - 0.5, v.size[2] - 0.5, 0.5] };
    onInfo?.(`${v.size.join('×')} voxels · ${v.voxels.length} filled`);
  } else {
    // Share the 3D tab loader so previews resolve external images relative to the model and show
    // the same material edits and textures.
    const cache = createTextureCache();
    try {
      const loaded = await loadModelFile(path);
      const built = await buildTHREEScene(loaded.model, { textures: true, textureCache: cache });
      obj = built.object;
      bounds = built.bounds;
      extraDispose = () => cache.dispose();
    } catch (e) {
      cache.dispose();
      viewer.dispose();
      throw e;
    }
  }
  // Centre preview content on the origin so auto-rotation spins around the model.
  const box = bounds ? toBox(bounds) : new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  obj.position.sub(center);
  const size = box.getSize(new THREE.Vector3());
  if (bounds) bounds = { min: bounds.min.map((v, i) => v - [center.x, center.y, center.z][i]), max: bounds.max.map((v, i) => v - [center.x, center.y, center.z][i]) };
  viewer.setContent(obj, { bounds: bounds || (box.isEmpty() ? null : { min: box.min.toArray().map((v, i) => v - [center.x, center.y, center.z][i]), max: box.max.toArray().map((v, i) => v - [center.x, center.y, center.z][i]) }), frame: true });
  if (ext !== 'vox') {
    let tris = 0;
    obj.traverse((c: any) => { if (c.isMesh) tris += (c.geometry.index ? c.geometry.index.count : c.geometry.attributes.position.count) / 3; });
    onInfo?.(`${Math.round(tris).toLocaleString()} triangles · ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)}`);
  }
  const tick = () => { (obj as any).__tick?.(); };
  let tickRaf = 0;
  const pump = () => { tick(); tickRaf = requestAnimationFrame(pump); };
  pump();
  return () => { extraDispose?.(); cancelAnimationFrame(tickRaf); viewer.dispose(); };
}

/** Preview a .scene3d.json prefab: assembled visible instances with transforms and LOD selection. */
export async function mountScene3d(host: HTMLElement, path: string, onInfo?: (s: string) => void): Promise<() => void> {
  const loaded = await loadSceneFile(path, { distance: 0 });
  if (loaded.summary.errors.length) throw new Error(formatSceneErrors(loaded.summary.errors));
  if (!loaded.composed.primitives.length) throw new Error('This scene has no visible instances to show.');
  const viewer = createViewer(host, { autoRotate: true });
  const cache = createTextureCache();
  try {
    const { object, bounds } = await buildTHREEScene(loaded.composed, { textures: true, textureCache: cache });
    viewer.setContent(object, { bounds: bounds || undefined, frame: true });
  } catch (e) {
    cache.dispose();
    viewer.dispose();
    throw e;
  }
  const s = loaded.summary;
  const size = loaded.composed.bounds?.size;
  const dims = size ? ` · ${size[0].toFixed(2)} × ${size[1].toFixed(2)} × ${size[2].toFixed(2)}` : '';
  onInfo?.(`${s.counts.visible} instance${s.counts.visible === 1 ? '' : 's'} · ${s.counts.triangles.toLocaleString()} triangles${dims}`);
  return () => { cache.dispose(); viewer.dispose(); };
}
