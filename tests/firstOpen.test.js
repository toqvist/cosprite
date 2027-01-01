import { describe, it, expect } from 'vitest';
import { sampleFilm, SAMPLE_FILM, autoStartTour } from '../src/lib/firstOpen';

describe('sample clip player', () => {
  const sample = ['scenes/01-rooftop-duel.scene.json', SAMPLE_FILM, 'characters/ninja/ninja.sprite.json'];
  it('shows the sample clip until it is dismissed', () => {
    expect(sampleFilm(false, sample)).toBe(SAMPLE_FILM);
    expect(sampleFilm(true, sample)).toBeNull();
  });
  it('does nothing in projects without the clip', () => {
    expect(sampleFilm(false, ['characters/ninja/ninja.sprite.json'])).toBeNull();
  });
});

describe('intro tour on startup', () => {
  it('opens until seen, unless cosprite started with --no-tour', () => {
    expect(autoStartTour(false, false)).toBe(true);
    expect(autoStartTour(false, true)).toBe(false);
    expect(autoStartTour(true, false)).toBe(false);
    expect(autoStartTour(true, true)).toBe(false);
  });
});
