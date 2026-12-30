// Pure key mapping and the state actions for the 3D viewport, kept apart from the DOM handler
// so tests can check every binding and guard without a browser.
import {
  mget, mset, modelSetTool, modelDuplicateSelection, modelDeleteSelection, modelDuplicateSelectedFaces,
  modelDeleteSelectedFaces, sceneDuplicateSelection, sceneRemoveSelection, setPlaying, setFrame,
} from './mstore';
import type { ModelTool, ModelView } from './mstore';

export type ModelKeyInput = {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  typing?: boolean;
  dialogOpen?: boolean;
  readOnly?: boolean;
};

export type ModelShortcut =
  | { kind: 'view'; view: ModelView }
  | { kind: 'toggle'; prop: 'grid' | 'axes' | 'wireframe' | 'textures' }
  | { kind: 'fit' }
  | { kind: 'playPause' }
  | { kind: 'frame'; delta: -1 | 1 }
  | { kind: 'tool'; tool: ModelTool }
  | { kind: 'duplicate' }
  | { kind: 'delete' }
  | { kind: 'escape' };

const VIEW_KEYS: Record<string, ModelView> = { '1': 'front', '2': 'right', '3': 'back', '4': 'left' };
const TOOL_KEYS: Record<string, ModelTool> = { q: 'select', w: 'move', e: 'rotate', r: 'scale' };

/** Rows shown in the `?` dialog while the 3D view is active. */
export const MODEL_SHORTCUT_HELP: readonly [string, string][] = [
  ['Q / W / E / R', 'Select, move, rotate, scale'],
  ['1 / 2 / 3 / 4', 'Front, right, back, left view'],
  ['G / A', 'Grid / axes'],
  ['Z / T', 'Wireframe / textures'],
  ['F', 'Fit to view'],
  ['Enter', 'Play / pause clip'],
  [', / . or ← / →', 'Previous / next frame'],
  ['D / ⌘D', 'Duplicate selected node or faces'],
  ['Delete / Backspace', 'Delete selected node or faces'],
  ['Esc', 'Clear selection or return to Select'],
  ['⇧⌘E', 'Export model'],
  ['⌘Z / ⇧⌘Z', 'Undo / redo'],
  ['⌘S', 'Save'],
  ['⌘J / ⌘K', 'Toggle agent panel / focus prompt'],
  ['Tab', 'Hide panels'],
  ['?', 'Show this dialog'],
];

export function isTypingTarget(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || !!t.isContentEditable || !!t.closest?.('.xterm'));
}

export function hasOpenDialog(): boolean {
  return typeof document !== 'undefined' && !!document.querySelector('.dialog, [role="dialog"]');
}

/** Map a key press to a 3D viewport action, or null when the key belongs to something else. */
export function modelShortcut(input: ModelKeyInput): ModelShortcut | null {
  if (input.typing || input.dialogOpen) return null;
  const mod = !!(input.metaKey || input.ctrlKey);
  if (mod) {
    if (input.altKey || input.readOnly) return null;
    return input.key.toLowerCase() === 'd' ? { kind: 'duplicate' } : null;
  }
  if (input.altKey) return null;
  const key = input.key;
  const lower = key.toLowerCase();
  if (key === 'Escape') return input.readOnly ? null : { kind: 'escape' };
  if (key === 'Delete' || key === 'Backspace') return input.readOnly ? null : { kind: 'delete' };
  if (TOOL_KEYS[lower]) return input.readOnly ? null : { kind: 'tool', tool: TOOL_KEYS[lower] };
  if (lower === 'd') return input.readOnly ? null : { kind: 'duplicate' };
  if (VIEW_KEYS[key]) return { kind: 'view', view: VIEW_KEYS[key] };
  if (lower === 'g') return { kind: 'toggle', prop: 'grid' };
  if (lower === 'a') return { kind: 'toggle', prop: 'axes' };
  if (lower === 'z') return { kind: 'toggle', prop: 'wireframe' };
  if (lower === 't') return { kind: 'toggle', prop: 'textures' };
  if (lower === 'f') return { kind: 'fit' };
  if (key === 'Enter') return { kind: 'playPause' };
  if (key === ',' || key === 'ArrowLeft') return { kind: 'frame', delta: -1 };
  if (key === '.' || key === 'ArrowRight') return { kind: 'frame', delta: 1 };
  return null;
}

export function modelShortcutPreventDefault(action: ModelShortcut): boolean {
  return action.kind === 'delete' || action.kind === 'duplicate' || action.kind === 'playPause';
}

export function applyModelShortcut(action: ModelShortcut): void {
  switch (action.kind) {
    case 'view': mset({ view: action.view }); break;
    case 'toggle': {
      const s = mget();
      mset({ [action.prop]: !s[action.prop] } as any);
      break;
    }
    case 'fit': mset({ fit: mget().fit + 1 }); break;
    case 'playPause': setPlaying(!mget().playing); break;
    case 'frame': {
      const s = mget();
      if (!s.clipId || !s.anim) break;
      setFrame(s.frame + action.delta);
      break;
    }
    case 'tool': {
      const st = mget();
      if (st.format !== 'scene3d' && st.editMode === 'mesh') break;
      modelSetTool(action.tool);
      break;
    }
    case 'duplicate': {
      const st = mget();
      if (st.format === 'scene3d') sceneDuplicateSelection();
      else if (st.editMode === 'mesh') modelDuplicateSelectedFaces();
      else modelDuplicateSelection();
      break;
    }
    case 'delete': {
      const st = mget();
      if (st.format === 'scene3d') sceneRemoveSelection();
      else if (st.editMode === 'mesh') modelDeleteSelectedFaces();
      else modelDeleteSelection();
      break;
    }
    case 'escape': {
      const st = mget();
      if (st.format === 'scene3d') mset({ sel: [], tool: 'select' });
      else if (st.editMode === 'mesh') mset({ meshFaceSel: [], meshVertexSel: [] });
      else mset({ sel: [], tool: 'select' });
      break;
    }
  }
}

/** Map the key and run its action; returns the matched action (or null when ignored). */
export function handleModelKey(input: ModelKeyInput): ModelShortcut | null {
  const action = modelShortcut(input);
  if (!action) return null;
  applyModelShortcut(action);
  return action;
}

/** Which view's export dialog ⇧⌘E opens, if any. */
export function exportShortcutTarget(input: ModelKeyInput & { view: string }): 'sprite' | 'vector' | 'model' | null {
  if (input.typing || input.dialogOpen) return null;
  if (!(input.metaKey || input.ctrlKey) || !input.shiftKey || input.altKey) return null;
  if (input.key.toLowerCase() !== 'e') return null;
  if (input.view === 'sprite') return 'sprite';
  if (input.view === 'vector') return 'vector';
  if (input.view === 'model') return 'model';
  return null;
}
