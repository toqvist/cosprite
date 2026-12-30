// Folder appearance for the Assets pane: each folder name resolves to one of 13 art families,
// which picks a folder color and glyph when the role palette is active.
export type ColorRule = 'role' | 'hash' | 'mono';
export type IconStyle = 'glyph' | 'plain';

export interface FolderStyle {
  colorRule: ColorRule;
  iconStyle: IconStyle;
  inheritParent: boolean;
  indentGuides: boolean;
}

export interface FolderFamily {
  id: string;
  name: string;
  dark: string;
  light: string;
  keys: readonly string[];
}

export interface FolderColor {
  dark: string;
  light: string;
  family: string;
}

export const FOLDER_FAMILIES: readonly FolderFamily[] = [
  { id: 'characters', name: 'Characters', dark: '#F2994A', light: '#D97A2B', keys: ['character', 'characters', 'char', 'chars', 'actor', 'actors', 'hero', 'heroes', 'enemy', 'enemies', 'npc', 'npcs', 'fighter', 'fighters', 'unit', 'units', 'people', 'person', 'creatures', 'creature', 'monster', 'monsters'] },
  { id: 'effects', name: 'Effects', dark: '#E86A9A', light: '#D14E82', keys: ['effect', 'effects', 'fx', 'vfx', 'particle', 'particles', 'anim', 'anims', 'animation', 'animations', 'explosion', 'explosions', 'spell', 'spells'] },
  { id: 'audio', name: 'Audio', dark: '#5BC97D', light: '#2F9E58', keys: ['audio', 'sound', 'sounds', 'sfx', 'music', 'ambience', 'ambiance', 'voice', 'voices', 'soundtrack', 'bgm'] },
  { id: 'backgrounds', name: 'Backgrounds', dark: '#35BFC9', light: '#1497A2', keys: ['background', 'backgrounds', 'bg', 'backdrop', 'backdrops', 'parallax', 'environment', 'environments', 'env', 'sky', 'skies', 'landscape', 'landscapes'] },
  { id: 'scenes', name: 'Scenes & maps', dark: '#5C9BF0', light: '#3378D6', keys: ['scene', 'scenes', 'level', 'levels', 'map', 'maps', 'room', 'rooms', 'world', 'worlds', 'stage', 'stages', 'tilemap', 'tilemaps', 'tileset', 'tilesets'] },
  { id: 'models', name: '3D models', dark: '#9E8CF2', light: '#725CD9', keys: ['model', 'models', 'mesh', 'meshes', '3d', 'rig', 'rigs', 'glb', 'gltf', 'vox', 'voxel', 'voxels'] },
  { id: 'props', name: 'Props', dark: '#E3C154', light: '#B8931B', keys: ['prop', 'props', 'item', 'items', 'object', 'objects', 'pickup', 'pickups', 'decor', 'decoration', 'decorations', 'inventory'] },
  { id: 'palettes', name: 'Palettes', dark: '#F0786F', light: '#D4524A', keys: ['palette', 'palettes', 'color', 'colors', 'colour', 'colours', 'swatch', 'swatches', 'gradient', 'gradients', 'ramp', 'ramps'] },
  { id: 'ui', name: 'UI', dark: '#C783D8', light: '#A556BC', keys: ['ui', 'hud', 'gui', 'interface', 'menu', 'menus', 'button', 'buttons', 'icon', 'icons', 'label', 'labels', 'widget', 'widgets', 'panel', 'panels'] },
  { id: 'fonts', name: 'Fonts', dark: '#CBB894', light: '#96815A', keys: ['font', 'fonts', 'type', 'typeface', 'typefaces', 'typography'] },
  { id: 'data', name: 'Data', dark: '#A3CC54', light: '#779C1E', keys: ['data', 'config', 'configs', 'database', 'db', 'stats', 'saves', 'save', 'tables', 'table'] },
  { id: 'video', name: 'Video', dark: '#7C93AD', light: '#536E8C', keys: ['video', 'videos', 'cinematic', 'cinematics', 'cutscene', 'cutscenes', 'clip', 'clips', 'movie', 'movies', 'film', 'films'] },
  { id: 'code', name: 'Code', dark: '#8BA6C4', light: '#557A9E', keys: ['code', 'src', 'source', 'script', 'scripts', 'server', 'client', 'engine', 'shader', 'shaders', 'test', 'tests', 'spec', 'specs', 'lib', 'shared'] },
];

/** Matches the approved mockup snapshot: role palette, folder + glyph icons, inheritance on, indent guides on. */
export const APPROVED_FOLDER_STYLE: FolderStyle = {
  colorRule: 'role',
  iconStyle: 'glyph',
  inheritParent: true,
  indentGuides: true,
};

export const NEUTRAL_FOLDER_COLOR: FolderColor = { dark: '#8A93A3', light: '#6F7B8C', family: '' };

function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function nameTokens(name: string): string[] {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function familyById(id: string): FolderFamily | null {
  return FOLDER_FAMILIES.find((f) => f.id === id) || null;
}

/** The art family a folder name matches on its own, or '' when no keyword matches. */
export function familyForName(name: string): string {
  const tokens = nameTokens(name);
  for (const token of tokens) {
    const word = token.replace(/[0-9]+$/, '');
    if (!word) continue;
    for (const family of FOLDER_FAMILIES) {
      if (family.keys.includes(word)) return family.id;
    }
  }
  return '';
}

/** Family a folder shows: its own name match, else the nearest matched ancestor when inheritance is on. */
export function resolveIconFamily(path: string, inheritParent: boolean): string {
  const own = familyForName(basename(path));
  if (own) return own;
  if (!inheritParent) return '';
  for (let dir = dirname(path); dir;) {
    const ancestor = familyForName(basename(dir));
    if (ancestor) return ancestor;
    dir = dirname(dir);
  }
  return '';
}

/** FNV-1a over the UTF-16 code units of a string. */
export function fnv1a(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Steady family for a folder name under the name-hash color rule. */
export function familyForHash(name: string): FolderFamily {
  return FOLDER_FAMILIES[fnv1a(name.toLowerCase()) % FOLDER_FAMILIES.length];
}

/** Folder color pair from the color rule; the role rule uses the resolved family, neutral when none. */
export function colorFor(path: string, colorRule: ColorRule, family: string): FolderColor {
  if (colorRule === 'hash') {
    const picked = familyForHash(basename(path));
    return { dark: picked.dark, light: picked.light, family: picked.id };
  }
  if (colorRule === 'mono') return NEUTRAL_FOLDER_COLOR;
  if (family) {
    const matched = familyById(family);
    if (matched) return { dark: matched.dark, light: matched.light, family: matched.id };
  }
  return NEUTRAL_FOLDER_COLOR;
}
