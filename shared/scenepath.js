// Scene sprite references are authored relative to the workspace the scene was saved in
// (e.g. "backgrounds/sky.sprite.json"). A scene can later be opened inside a larger workspace
// whose root is a parent folder, so resolution walks the scene's folder and its ancestors up to
// the workspace root and picks the nearest base where the referenced file exists.

/** Normalize a workspace-relative path; returns null when it is empty or escapes the root. */
export function normalizeScenePath(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  if (!s) return null;
  const out = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length ? out.join('/') : null;
}

/** Folder bases for a scene path, nearest first, ending at the workspace root (""). */
function sceneBases(scenePath) {
  const dir = String(scenePath ?? '').replace(/\\/g, '/').split('/').slice(0, -1).filter(Boolean);
  const bases = [];
  for (let i = dir.length; i > 0; i--) bases.push(dir.slice(0, i).join('/'));
  bases.push('');
  return bases;
}

/**
 * Resolve a scene object's `sprite` reference to a workspace file path.
 * `files` is the set/iterable of all file paths in the workspace tree.
 * Falls back to a root-relative (else scene-relative) path when no file matches, so a missing
 * sprite still gets a stable cache key and renders as the usual placeholder.
 */
export function resolveSceneSpritePath(scenePath, ref, files) {
  const raw = String(ref ?? '');
  const exists = files instanceof Set ? files : new Set(files || []);
  const absRef = /^[\\/]/.test(raw);
  const bases = absRef ? [''] : sceneBases(scenePath);
  for (const base of bases) {
    const cand = normalizeScenePath(base ? `${base}/${raw}` : raw);
    if (cand && exists.has(cand)) return cand;
  }
  if (absRef) return normalizeScenePath(raw) ?? raw;
  const rootRel = normalizeScenePath(raw);
  if (rootRel) return rootRel;
  const dir = String(scenePath ?? '').replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  return normalizeScenePath(dir ? `${dir}/${raw}` : raw) ?? raw;
}
