import type { SyntheticEvent } from 'react';

export interface ThumbnailProps {
  videoId: string;
  className: string;
}

/**
 * A recording's still, decorative beside whatever title names it. hq720 is
 * the high-resolution still; not every upload has one, so a failed load
 * steps down to the medium still, and a second failure hides the image
 * rather than leaving a broken frame.
 *
 * A missing hq720 still does not 404 at the network level: YouTube serves a
 * 120x90 gray placeholder with a 404 status, which the browser decodes as a
 * successful image load (`onError` never fires), so the step-down also has
 * to run on load, keyed on that placeholder's fixed size.
 */
export function Thumbnail({ videoId, className }: ThumbnailProps) {
  function stepDown(image: HTMLImageElement): void {
    if (image.dataset.fallback === 'true') {
      image.hidden = true;
      return;
    }
    image.dataset.fallback = 'true';
    image.src = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
  }

  function handleLoad(event: SyntheticEvent<HTMLImageElement>): void {
    const image = event.currentTarget;
    if (image.dataset.fallback !== 'true' && image.naturalWidth === 120 && image.naturalHeight === 90) {
      stepDown(image);
    }
  }

  function handleError(event: SyntheticEvent<HTMLImageElement>): void {
    stepDown(event.currentTarget);
  }

  return (
    <img
      className={className}
      src={`https://i.ytimg.com/vi/${videoId}/hq720.jpg`}
      alt=""
      loading="lazy"
      decoding="async"
      onLoad={handleLoad}
      onError={handleError}
    />
  );
}
