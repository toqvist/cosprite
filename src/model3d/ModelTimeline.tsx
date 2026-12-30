// Floating clip timeline for a rigged 3D model: pick a clip, play/pause, scrub frames.
import React, { useEffect } from 'react';
import { useM, setClipId, setFrame, setPlaying, advanceFrame } from './mstore';
import { I } from '../components/Icons';
import { modelExportDialog } from './ModelToolbar';

export default function ModelTimeline() {
  const anim = useM((s) => s.anim);
  const clipId = useM((s) => s.clipId);
  const frame = useM((s) => s.frame);
  const playing = useM((s) => s.playing);
  const clips = (anim?.clips || []) as any[];
  const clip = clips.find((c) => c.id === clipId) || null;
  const fps = clip?.fps ?? anim?.fps ?? 24;
  const length = clip ? Math.max(1, Math.round(clip.length)) : 0;
  const maxFrame = clip ? (clip.loop ? Math.max(0, length - 1) : length) : 0;

  useEffect(() => {
    if (!playing || !clip) return;
    const id = setInterval(() => advanceFrame(), Math.max(16, Math.round(1000 / Math.max(1, fps))));
    return () => clearInterval(id);
  }, [playing, clipId, fps, !!clip]);

  if (!clips.length) return null;

  return (
    <div className="model-timeline" onPointerDown={(e) => e.stopPropagation()}>
      <select className="model-clip" value={clipId || ''} onChange={(e) => setClipId(e.target.value || null)} aria-label="Clip">
        {clips.map((c) => <option key={c.id} value={c.id}>{c.name || c.id}</option>)}
        <option value="">Rest pose</option>
      </select>
      <button className="ib" onClick={() => setPlaying(!playing)} disabled={!clip} title={playing ? 'Pause clip (Enter)' : 'Play clip (Enter)'} aria-label={playing ? 'Pause clip' : 'Play clip'}>
        {playing ? <I.pauseFill size={13} /> : <I.playFill size={13} />}
      </button>
      <input
        className="model-scrub" type="range" min={0} max={maxFrame} step={1}
        value={Math.min(frame, maxFrame)} onChange={(e) => setFrame(Number(e.target.value))}
        disabled={!clip} aria-label="Clip frame" title="Clip frame (← / → or , / .)"
      />
      <span className="mono model-frame">{clip ? `${frame} / ${length}` : 'rest'}{clip?.loop ? ' · loop' : ''}</span>
      <button className="ib" onClick={modelExportDialog} disabled={!clip} title={clip ? 'Render the active clip… (⇧⌘E)' : 'Select a clip to render'} aria-label="Render the active clip"><I.export size={13} /></button>
    </div>
  );
}
