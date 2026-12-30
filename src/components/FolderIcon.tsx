import React from 'react';

/** 16px tabbed folder; the row supplies --fc (family fill) and --ink (glyph ink). */
const FOLDER_PATH = 'M1.7 4.4c0-.8.6-1.4 1.4-1.4h3.2c.5 0 .9.2 1.2.6l.7.9h4.6c.8 0 1.4.6 1.4 1.4v5.7c0 .8-.6 1.4-1.4 1.4H3.1c-.8 0-1.4-.6-1.4-1.4z';

const GLYPHS: Record<string, React.ReactNode> = {
  characters: <><circle cx="8" cy="7.3" r="1.8" fill="var(--ink)" /><path d="M4.9 11.9c.4-1.9 1.5-2.9 3.1-2.9s2.7 1 3.1 2.9" fill="none" stroke="var(--ink)" strokeWidth={1.4} strokeLinecap="round" /></>,
  effects: <path d="M8 5.4c.45 2.15 1.2 2.9 3.35 3.35-2.15.45-2.9 1.2-3.35 3.35-.45-2.15-1.2-2.9-3.35-3.35C6.8 8.3 7.55 7.55 8 5.4z" fill="var(--ink)" />,
  audio: <><path d="M9.5 5.3v5.9" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinecap="round" /><path d="M9.5 5.6c1.5-.4 2.2.2 2.4 1.3" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinecap="round" /><ellipse cx="7.9" cy="11.2" rx="1.7" ry="1.35" fill="var(--ink)" transform="rotate(-14 7.9 11.2)" /></>,
  backgrounds: <><path d="M8 5.5 12.9 8 8 10.5 3.1 8z" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinejoin="round" /><path d="M3.4 10.1 8 12.4l4.6-2.3" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" /></>,
  scenes: <><path d="M3.4 6.3 6.3 5.1l3.4 1.3 2.9-1.2v5.7l-2.9 1.2-3.4-1.3-2.9 1.2z" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinejoin="round" /><path d="M6.3 5.1v5.7M9.7 6.4v5.7" fill="none" stroke="var(--ink)" strokeWidth={1.2} /></>,
  models: <><path d="M8 5.2 11.8 7.3v3.6L8 13l-3.8-2.1V7.3z" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinejoin="round" /><path d="M4.2 7.4 8 9.5l3.8-2.1M8 9.5v3.4" fill="none" stroke="var(--ink)" strokeWidth={1.3} strokeLinejoin="round" /></>,
  props: <><path d="M9.4 5.5H6.2c-.6 0-1 .4-1 1v2.9c0 .3.1.5.3.7l2.8 2.8c.4.4 1 .4 1.4 0l2.6-2.6c.4-.4.4-1 0-1.4L9.9 5.8c-.1-.1-.3-.3-.5-.3z" fill="none" stroke="var(--ink)" strokeWidth={1.35} strokeLinejoin="round" /><circle cx="7" cy="7.2" r=".8" fill="var(--ink)" /></>,
  palettes: <><circle cx="6.3" cy="7" r="1.35" fill="var(--ink)" /><circle cx="9.8" cy="7.4" r="1.35" fill="var(--ink)" /><circle cx="7.9" cy="10.4" r="1.35" fill="var(--ink)" /></>,
  ui: <><rect x="3.9" y="5.8" width="8.2" height="6.2" rx="1.3" fill="none" stroke="var(--ink)" strokeWidth={1.35} /><path d="M4 8.1h8M6.5 8.1v3.9" fill="none" stroke="var(--ink)" strokeWidth={1.2} /></>,
  fonts: <path d="M5.2 6.1h5.6M8 6.1v6M6.6 12.1h2.8" fill="none" stroke="var(--ink)" strokeWidth={1.45} strokeLinecap="round" />,
  data: <><path d="M4.6 6.5c0-.7 1.5-1.3 3.4-1.3s3.4.6 3.4 1.3-1.5 1.2-3.4 1.2-3.4-.5-3.4-1.2z" fill="none" stroke="var(--ink)" strokeWidth={1.3} /><path d="M4.6 6.5v4.4c0 .7 1.5 1.2 3.4 1.2s3.4-.5 3.4-1.2V6.5" fill="none" stroke="var(--ink)" strokeWidth={1.3} /><path d="M4.6 8.7c0 .7 1.5 1.2 3.4 1.2s3.4-.5 3.4-1.2" fill="none" stroke="var(--ink)" strokeWidth={1.2} /></>,
  video: <><rect x="4.1" y="5.8" width="7.8" height="6.1" rx="1.4" fill="none" stroke="var(--ink)" strokeWidth={1.35} /><path d="M7.1 7.5 10 8.85 7.1 10.2z" fill="var(--ink)" /></>,
  code: <path d="M6.5 6.6 4.4 8.9l2.1 2.3M9.5 6.6l2.1 2.3-2.1 2.3" fill="none" stroke="var(--ink)" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" />,
};

export function FolderIcon({ family, showGlyph }: { family: string; showGlyph: boolean }) {
  const glyph = showGlyph && family ? GLYPHS[family] : null;
  return (
    <svg className="folder-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d={FOLDER_PATH} fill="var(--fc)" />
      {glyph}
    </svg>
  );
}
