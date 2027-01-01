/** The 16:9 clip the sample project was cut from. It sits in a small corner player until dismissed. */
export const SAMPLE_FILM = 'video/neon-rooftop-16x9.mp4';
export const FILM_DISMISSED_KEY = 'sampleFilmDismissed';

/** The clip to show in the corner player, if this project has it and the user hasn't dismissed it. */
export function sampleFilm(dismissed: boolean, paths: string[]): string | null {
  if (dismissed) return null;
  return paths.includes(SAMPLE_FILM) ? SAMPLE_FILM : null;
}

/** Whether the intro tour opens by itself: not once seen, and not when cosprite started with --no-tour. */
export function autoStartTour(noTour: boolean, seen: boolean): boolean {
  return !noTour && !seen;
}
