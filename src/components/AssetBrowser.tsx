import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore, openPath, refreshTree, set, get, toast, sceneCommit, setView } from '../store';
import { api, TreeNode, bytesToBase64 } from '../lib/api';
import { I } from './Icons';
import { openMenu, prompt, confirm } from './Menu';
import { newAssetDialog } from './Dialogs';
import { importImage } from '../actions';
import { uid } from '../../shared/spritefmt.js';
import { addRef, useAgents } from '../agentStore';
import { AssetThumb, previewAsset, KIND_NAME } from './Preview';
import { useV } from '../vector/vstore';
import { useM } from '../model3d/mstore';
import { isMeshModelPath, isScene3dPath, opensIn3DView } from '../lib/api';
import { expandedAfterFolderClick, flatAssets, folderPaths, folderRows, loadExpandedFolders, saveExpandedFolders, toggleExpandedFolder } from '../lib/assetFolders';
import { APPROVED_FOLDER_STYLE, colorFor, resolveIconFamily } from '../lib/folderStyle';
import { FolderIcon } from './FolderIcon';
import { sheetImportDialog, generateInChat } from './Generate';
import { generateModelDialog } from '../model3d/GenerateModel';
import { isModelRefImage } from '../model3d/generate';

export function addSpriteToScene(path: string, x?: number, y?: number) {
  const s = get();
  if (!s.scene) return toast('Open or create a scene first');
  const sp = s.spriteCache[path];
  const name = path.split('/').pop()!.replace(/\.sprite\.json$/, '');
  const obj = {
    id: uid('obj'), name, sprite: path,
    x: x ?? Math.round(s.scene.viewport.width / 2 - (sp?.width || 16) / 2), y: y ?? Math.round(s.scene.viewport.height / 2 - (sp?.height || 16) / 2),
    scale: 1, flipX: false, flipY: false, opacity: 1, animation: sp?.tags?.[0]?.name || null, playing: true, visible: true, locked: false,
  };
  sceneCommit({ ...s.scene, objects: [...s.scene.objects, obj] });
  set({ sceneSel: [obj.id] });
  import('../store').then((m) => m.loadSceneSprites(get().scene!));
}

/** Filter groups for the assets panel; each maps to one or more asset kinds. */
const GROUPS = [
  { id: 'all', label: 'All', kinds: null },
  { id: 'sprite', label: 'Sprites', kinds: ['sprite', 'aseprite', 'atlas'] },
  { id: 'scene', label: 'Scenes & maps', kinds: ['scene', 'tilemap'] },
  { id: 'vector', label: 'Vector', kinds: ['vector'] },
  { id: 'image', label: 'Images', kinds: ['image'] },
  { id: 'audio', label: 'Audio', kinds: ['audio', 'tracker'] },
  { id: 'video', label: 'Video', kinds: ['video'] },
  { id: 'model', label: '3D', kinds: ['model'] },
  { id: 'palette', label: 'Palettes', kinds: ['palette'] },
  { id: 'font', label: 'Fonts', kinds: ['font'] },
  { id: 'text', label: 'Text & data', kinds: ['text'] },
  { id: 'code', label: 'Engine files', kinds: ['code'] },
] as const;
type Kind = typeof GROUPS[number]['id'];
const inGroup = (k: string | undefined, g: Kind) => g === 'all' || (GROUPS.find((x) => x.id === g)!.kinds as readonly string[]).includes(k || '');

/** Assets as a drawer pulled up from the bottom; expands to a full page. Folder tree on the left, matching assets in one grid. */
export default function AssetDrawer() {
  const open = useStore((s) => s.bottomOpen && s.bottomTab === 'assets');
  const tree = useStore((s) => s.tree);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const full = useStore((s) => s.assetsFull);
  const setFull = (v: boolean) => set({ assetsFull: v });
  const [folder, setFolder] = useState('');
  const project = useStore((s) => s.info?.workspace || '');
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpandedFolders(project));
  useEffect(() => { setExpanded(loadExpandedFolders(project)); }, [project]);
  const dirs = useMemo(() => folderPaths(tree), [tree]);
  const rows = useMemo(() => folderRows(tree, expanded), [tree, expanded]);
  useEffect(() => { if (folder && !dirs.includes(folder)) setFolder(''); }, [dirs, folder]);
  const items = useMemo(() => flatAssets(tree).filter((n) => inGroup(n.kind, kind) && (!folder || n.path.startsWith(folder + '/')) && (!q || n.name.toLowerCase().includes(q.toLowerCase()))), [tree, q, kind, folder]);
  const counts = useMemo(() => { const all = flatAssets(tree); const c = {} as Record<Kind, number>; for (const g of GROUPS) c[g.id] = all.filter((n) => inGroup(n.kind, g.id)).length; return c; }, [tree]);
  const toggleFolder = (path: string) => {
    const next = toggleExpandedFolder(expanded, path);
    setExpanded(next);
    saveExpandedFolders(project, next);
  };
  const selectFolder = (d: { path: string; hasChildren: boolean }) => {
    setFolder(d.path);
    if (!d.hasChildren) return;
    const next = expandedAfterFolderClick(expanded, d);
    setExpanded(next);
    saveExpandedFolders(project, next);
  };
  const foldersRef = useRef<HTMLDivElement | null>(null);
  const onFoldersKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const buttons = Array.from(foldersRef.current?.querySelectorAll<HTMLButtonElement>('.afolders > button, .afolder-btn') || []);
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const current = buttons.findIndex((b) => b === document.activeElement || b.contains(document.activeElement));
      if (current < 0) return;
      buttons[current + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
      return;
    }
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.afolder-btn');
    const row = btn && rows.find((r) => r.path === btn.title);
    if (!row || !row.hasChildren) return;
    const isOpen = expanded.has(row.path);
    if (e.key === 'ArrowRight' && !isOpen) toggleFolder(row.path);
    if (e.key === 'ArrowLeft' && isOpen) toggleFolder(row.path);
  };

  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { if (document.querySelector('.backdrop, .menu, .tour')) return; /* a dialog or menu on top takes this Esc */ if (get().assetsFull) set({ assetsFull: false }); else set({ bottomOpen: false }); } };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [open]);

  const newMenu = (e: React.MouseEvent) => openMenu((e.currentTarget as HTMLElement).getBoundingClientRect(), [
    { label: 'New sprite…', icon: <I.sprite size={16} />, onClick: () => newAssetDialog(folder, 'sprite') },
    { label: 'New scene…', icon: <I.scene size={16} />, onClick: () => newAssetDialog(folder, 'scene') },
    { label: 'New folder…', icon: <I.folderPlus size={16} />, onClick: () => newAssetDialog(folder, 'folder') },
    { sep: true },
    { label: 'Import image…', icon: <I.import size={16} />, onClick: () => pickImport() },
    { label: 'Import sprite sheet…', icon: <I.import size={16} />, onClick: () => pickImport(true) },
    { sep: true },
    { label: 'Generate with AI…', icon: <I.wand size={16} />, onClick: () => generateInChat() },
    { label: 'Generate 3D model…', icon: <I.cube size={16} />, onClick: () => generateModelDialog() },
  ]);

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault(); e.stopPropagation();
    for (const f of Array.from(e.dataTransfer.files)) if (/image\//.test(f.type)) await importImage(f);
  };

  return (
    <div className={'drawer ' + (open ? 'open ' : '') + (full ? 'full' : '')} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <div className="drawer-h">
        {full && <span className="drawer-t">Assets</span>}
        <div className="seg flat">
          {GROUPS.filter((g) => g.id === 'all' || g.id === 'sprite' || counts[g.id] > 0 || kind === g.id).map((g) => (
            <button key={g.id} className={kind === g.id ? 'on' : ''} onClick={() => setKind(g.id)}>{g.label}<span className="n">{counts[g.id]}</span></button>
          ))}
        </div>
        <div className="field search"><I.search size={14} /><input placeholder="Search assets" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <span className="spacer" />
        <button className="btn small" onClick={newMenu}><I.plus size={14} />New</button>
        <button className="tb" onClick={() => setFull(!full)} title={full ? 'Back to the panel' : 'Open as a full page'}>{full ? <I.shrink size={16} /> : <I.expand size={16} />}</button>
        {full && <button className="tb" onClick={() => setFull(false)} title="Back to the panel (Esc)"><I.close size={16} /></button>}
      </div>
      <div className="drawer-main">
        <div className="afolders" ref={foldersRef} onKeyDown={onFoldersKey}>
          <button className={!folder ? 'on' : ''} onClick={() => setFolder('')}><I.assets size={13} /><span>All assets</span><span className="n">{counts.all}</span></button>
          {rows.map((d) => {
            const isOpen = expanded.has(d.path);
            const family = resolveIconFamily(d.path, APPROVED_FOLDER_STYLE.inheritParent);
            const color = colorFor(d.path, APPROVED_FOLDER_STYLE.colorRule, family);
            const rowStyle = {
              '--fc-dark': color.dark, '--fc-light': color.light,
              ...(APPROVED_FOLDER_STYLE.indentGuides ? {} : { paddingLeft: d.depth * 12 }),
            } as React.CSSProperties;
            return (
              <div key={d.path} className="afolder-row" style={rowStyle}>
                {APPROVED_FOLDER_STYLE.indentGuides && Array.from({ length: d.depth }, (_, i) => <span key={i} className="afolder-guide" aria-hidden="true" />)}
                {d.hasChildren ? (
                  <button className="afolder-toggle" onClick={() => toggleFolder(d.path)} title={isOpen ? `Collapse ${d.name}` : `Expand ${d.name}`} aria-label={isOpen ? `Collapse ${d.name}` : `Expand ${d.name}`} aria-expanded={isOpen}>
                    {isOpen ? <I.chevronDown size={12} /> : <I.chevronRight size={12} />}
                  </button>
                ) : <span className="afolder-toggle" aria-hidden />}
                <button className={'afolder-btn' + (folder === d.path ? ' on' : '')} onClick={() => selectFolder(d)} title={d.path} aria-expanded={d.hasChildren ? isOpen : undefined}
                  onContextMenu={(e) => { e.preventDefault(); openMenu(e, [{ label: 'New sprite here…', onClick: () => newAssetDialog(d.path, 'sprite') }, { label: 'New folder here…', onClick: () => newAssetDialog(d.path, 'folder') }, { label: 'Show in Finder', onClick: () => api.post('/api/reveal', { path: d.path }) }]); }}>
                  <FolderIcon family={family} showGlyph={APPROVED_FOLDER_STYLE.iconStyle === 'glyph'} /><span>{d.name}</span>{d.count > 0 && <span className="n">{d.count}</span>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="drawer-body">
          <Grid items={items} onOpen={() => { if (full) setFull(false); }} />
          {!items.length && <div className="faint" style={{ padding: 16 }}>{folder ? 'This folder is empty. Ask Claude to draw something for it, or drop PNGs here.' : tree.length ? 'Nothing matches.' : 'No assets yet. Create a sprite, drop PNGs here, or ask Claude to draw one.'}</div>}
        </div>
      </div>
    </div>
  );
}

function pickImport(sheet = false) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*'; inp.multiple = !sheet;
  inp.onchange = async () => {
    for (const f of Array.from(inp.files || [])) {
      if (sheet) {
        const v = await prompt('Frame size', '32x32', 'Width × height of one frame in the sheet. Frames are read left to right, top to bottom.');
        if (!v) return;
        const m = v.match(/(\d+)\D+(\d+)/);
        await importImage(f, 'imported', m ? +m[1] : undefined, m ? +m[2] : undefined);
      } else await importImage(f);
    }
  };
  inp.click();
}

function Grid({ items, onOpen }: { items: TreeNode[]; onOpen: () => void }) {
  const spritePath = useStore((s) => s.spritePath), scenePath = useStore((s) => s.scenePath), view = useStore((s) => s.view), imagePath = useStore((s) => s.imagePath);
  const vpath = useV((s) => s.path);
  const mpath = useM((s) => s.path);
  const touched = useStore((s) => s.agentTouched);
  const refs = useAgents((a) => a.refs);
  return (
    <div className="grid-assets">
      {items.map((n) => {
        const t = touched[n.path];
        const activate = (e: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean }) => {
          const add = !!(e.shiftKey || e.metaKey || e.ctrlKey);
          addRef(n.path, false, add);
          if (add) return; // multi-select only collects references
          if (n.kind === 'sprite' || n.kind === 'scene' || n.kind === 'image' || n.path.endsWith('.vector.json') || (n.kind === 'model' && isMeshModelPath(n.path))) { openPath(n.path); onOpen(); }
          else previewAsset(n.path, n.kind); // 3D scenes and everything else open in their preview
        };
        return (
          <div key={n.path + (t || '')} className={'acard ' + ((view === 'sprite' ? spritePath : view === 'vector' ? vpath : view === 'model' ? mpath : view === 'image' ? imagePath : scenePath) === n.path ? 'sel ' : '') + (refs.includes(n.path) ? 'ref ' : '') + (t && Date.now() - t < 3000 ? 'touched' : '')} title={n.path}
            role="button" tabIndex={0} aria-label={n.name}
            draggable={n.kind === 'sprite'} onDragStart={(e) => { e.dataTransfer.setData('application/x-sprite', n.path); e.dataTransfer.effectAllowed = 'copy'; }}
            onClick={(e) => activate(e)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(e); } }}
            onContextMenu={(e) => fileMenu(e, n)}>
            <button className="aref" title="Use as reference in chat (⇧-click to add)" onClick={(e) => { e.stopPropagation(); addRef(n.path, true, e.shiftKey || e.metaKey || e.ctrlKey); }}><I.sparkle size={13} /></button>
            <div className={'athumb ' + (n.kind === 'audio' || n.kind === 'tracker' ? 'sound' : ['text', 'code', 'font', 'model', 'tilemap', 'palette'].includes(n.kind || '') ? 'plain' : 'checker')}>
              <AssetThumb path={n.path} kind={n.kind} />
            </div>
            <span className="aname">{n.name.replace(/\.(sprite|scene3d|scene|vector)\.json$/, '')}</span>
            <span className="akind">{n.kind === 'model' && isScene3dPath(n.path) ? '3D scene' : KIND_NAME[n.kind || 'file']}{['audio', 'font', 'model', 'text', 'code', 'tilemap', 'palette'].includes(n.kind || '') ? ' · ' + n.name.split('.').pop() : ''}</span>
          </div>
        );
      })}
    </div>
  );
}

function fileMenu(e: React.MouseEvent, n: TreeNode) {
  e.preventDefault();
  const ext = n.name.match(/(\.sprite\.json|\.scene3d\.json|\.scene\.json|\.[a-z0-9]+)$/i)?.[0] || '';
  openMenu(e, [
    ...(n.kind === 'sprite' || n.kind === 'scene' || n.path.endsWith('.vector.json') || (n.kind === 'model' && opensIn3DView(n.path)) ? [{ label: 'Open', onClick: () => openPath(n.path) }] : []),
    ...(n.kind === 'sprite' ? [{ label: 'Add to current scene', onClick: () => { addSpriteToScene(n.path); setView('scene'); } }] : []),
    ...(n.kind === 'aseprite' ? [{ label: 'Import as sprite', onClick: async () => { const r = await api.post<{ path: string }>('/api/import-aseprite', { path: n.path }); await refreshTree(); openPath(r.path); } }] : []),
    ...(n.kind !== 'sprite' && n.kind !== 'scene' ? [{ label: 'Preview', onClick: () => previewAsset(n.path, n.kind) }] : []),
    ...(n.kind === 'image' ? [
      ...(isModelRefImage(n.path) ? [{ label: 'Generate 3D model from this image…', icon: <I.cube size={15} />, onClick: () => generateModelDialog({ ref: n.path }) }] : []),
      { label: 'Make sprite from sheet…', icon: <I.wand size={15} />, onClick: () => sheetImportDialog(n.path, 'image') },
      { label: 'Convert to sprite (exact pixels)', onClick: async () => { const b = await (await fetch(api.fileUrl(n.path))).arrayBuffer(); const r = await api.importPng(n.path.replace(/\.[a-z]+$/i, '.sprite.json'), bytesToBase64(new Uint8Array(b))); await refreshTree(); openPath(r.path); } },
    ] : []),
    ...(n.kind === 'video' ? [{ label: 'Extract frames to sprite…', icon: <I.wand size={15} />, onClick: () => sheetImportDialog(n.path, 'video') }] : []),
    ...(n.kind === 'sprite' ? [{ label: 'Animate with AI…', icon: <I.wand size={15} />, onClick: () => openPath(n.path).then(() => generateInChat('Animate this sprite: ', 'animate')) }] : []),
    { label: 'Use as reference in chat', icon: <I.sparkle size={15} />, onClick: () => addRef(n.path, true) },
    { label: 'Mention in agent prompt', onClick: () => window.dispatchEvent(new CustomEvent('agent:insert', { detail: '@' + n.path + ' ' })) },
    { sep: true },
    { label: 'Rename…', onClick: async () => {
      const base = n.name.slice(0, n.name.length - ext.length);
      const v = await prompt('Rename', base); if (!v || v === base) return;
      try { await api.rename(n.path, n.path.split('/').slice(0, -1).concat(v + ext).join('/')); refreshTree(); } catch (err) { toast((err as Error).message); }
    } },
    { label: 'Duplicate', onClick: async () => { await api.duplicate(n.path); refreshTree(); } },
    { label: 'Copy path', onClick: () => navigator.clipboard?.writeText(n.path) },
    { sep: true },
    { label: 'Move to trash', danger: true, onClick: async () => { if (await confirm(`Delete “${n.name}”?`, 'It moves to .studio/trash inside your workspace.')) { await api.remove(n.path); refreshTree(); } } },
  ]);
}
