// Request: "cosprite: improve folder navigation by adding color-coded iconed folders (something like vscode directory viewer)".
// Approved mockup COSP-50: 13 art families, role palette, glyph icons, nested folders inherit their parent, indent guides on.
import { describe, it, expect, beforeAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTree } from '../server/workspace.mjs';
import { folderPaths } from '../src/lib/assetFolders.ts';
import {
  APPROVED_FOLDER_STYLE, FOLDER_FAMILIES, NEUTRAL_FOLDER_COLOR, colorFor, familyById,
  familyForHash, familyForName, fnv1a, resolveIconFamily,
} from '../src/lib/folderStyle.ts';

const SAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'samples', 'neon-rooftop');
const base = (p) => p.split('/').pop();

describe('approved folder style', () => {
  it('keeps the captain-approved snapshot: role palette, folder + glyph, inherit parent, indent guides', () => {
    expect(APPROVED_FOLDER_STYLE).toEqual({
      colorRule: 'role', iconStyle: 'glyph', inheritParent: true, indentGuides: true,
    });
    expect(FOLDER_FAMILIES).toHaveLength(13);
    expect(familyById('audio')).toMatchObject({ name: 'Audio', dark: '#5BC97D', light: '#2F9E58' });
    expect(familyById('nope')).toBeNull();
  });
});

describe('folder name rules', () => {
  it('matches keywords in name order, splitting camelCase and separators and dropping trailing digits', () => {
    expect(familyForName('characters')).toBe('characters');
    expect(familyForName('Audio')).toBe('audio');
    expect(familyForName('effects-audio')).toBe('effects');
    expect(familyForName('audioEffects')).toBe('audio');
    expect(familyForName('SFX2')).toBe('audio');
    expect(familyForName('levels02')).toBe('scenes');
    expect(familyForName('3d-models')).toBe('models');
    expect(familyForName('ui_labels')).toBe('ui');
  });

  it('leaves unmatched names without a family', () => {
    expect(familyForName('misc')).toBe('');
    expect(familyForName('notes')).toBe('');
    expect(familyForName('2')).toBe('');
  });
});

describe('nested folder inheritance', () => {
  it('inherits the nearest matched parent when inheritance is on and falls back to own name when off', () => {
    expect(resolveIconFamily('characters/ninja', true)).toBe('characters');
    expect(resolveIconFamily('characters/ninja/poses', true)).toBe('characters');
    expect(resolveIconFamily('characters/ninja', false)).toBe('');
    expect(resolveIconFamily('audio/music', true)).toBe('audio');
    expect(resolveIconFamily('ui/labels', true)).toBe('ui');
    expect(resolveIconFamily('ui/labels', false)).toBe('ui');
    expect(resolveIconFamily('scenes', true)).toBe('scenes');
  });

  it('keeps unmatched top-level folders and their children neutral even with inheritance on', () => {
    expect(resolveIconFamily('misc', true)).toBe('');
    expect(resolveIconFamily('misc/notes', true)).toBe('');
  });
});

describe('color rules', () => {
  it('uses the resolved family color under the role palette and neutral when no family matched', () => {
    expect(colorFor('effects', 'role', 'effects')).toEqual({ dark: '#E86A9A', light: '#D14E82', family: 'effects' });
    expect(colorFor('misc', 'role', '')).toEqual(NEUTRAL_FOLDER_COLOR);
    expect(NEUTRAL_FOLDER_COLOR).toEqual({ dark: '#8A93A3', light: '#6F7B8C', family: '' });
    expect(colorFor('misc', 'role', 'not-a-family')).toEqual(NEUTRAL_FOLDER_COLOR);
  });

  it('keeps one neutral tint under the single-tint rule', () => {
    expect(colorFor('effects', 'mono', 'effects')).toEqual(NEUTRAL_FOLDER_COLOR);
    expect(colorFor('misc', 'mono', '')).toEqual(NEUTRAL_FOLDER_COLOR);
  });

  it('colors by the name hash under the hash rule, using the folder basename', () => {
    // Expected family indices worked out from FNV-1a over the lower-case basename:
    // audio -> 3764468121 % 13 = 11 (Video), ninja -> 4202899371 % 13 = 8 (UI), misc -> 2022847241 % 13 = 12 (Code).
    expect(colorFor('audio', 'hash', '')).toEqual({ dark: '#7C93AD', light: '#536E8C', family: 'video' });
    expect(colorFor('characters/ninja', 'hash', 'characters')).toEqual({ dark: '#C783D8', light: '#A556BC', family: 'ui' });
    expect(colorFor('misc', 'hash', '')).toEqual({ dark: '#8BA6C4', light: '#557A9E', family: 'code' });
  });
});

describe('FNV-1a name hash', () => {
  it('hashes stably and ignores letter case', () => {
    expect(fnv1a('audio')).toBe(3764468121);
    expect(fnv1a('audio')).toBe(fnv1a('audio'));
    expect(familyForHash('audio').id).toBe('video');
    expect(familyForHash('Audio').id).toBe('video');
    expect(familyForHash('AUDIO').id).toBe('video');
    expect(familyForHash('characters').id).toBe('characters');
  });
});

describe('Neon Rooftop sample folders', () => {
  let paths;
  beforeAll(async () => { paths = folderPaths(await listTree(SAMPLE)); });

  it('has 18 folders: 16 matched by name, 2 inherited, 0 neutral', () => {
    expect(paths).toHaveLength(18);
    const named = paths.filter((p) => familyForName(base(p)) !== '');
    const inherited = paths.filter((p) => familyForName(base(p)) === '' && resolveIconFamily(p, true) !== '');
    const neutral = paths.filter((p) => resolveIconFamily(p, true) === '');
    expect(named).toHaveLength(16);
    expect(inherited.sort()).toEqual(['characters/demon-knight', 'characters/ninja']);
    expect(neutral).toHaveLength(0);
    expect(resolveIconFamily('characters/demon-knight', true)).toBe('characters');
    expect(resolveIconFamily('audio/ambience', true)).toBe('audio');
    expect(resolveIconFamily('ui/labels', true)).toBe('ui');
  });

  it('leaves only the two unmatched nested folders neutral with inheritance off', () => {
    const neutral = paths.filter((p) => resolveIconFamily(p, false) === '');
    expect(neutral.sort()).toEqual(['characters/demon-knight', 'characters/ninja']);
  });
});
