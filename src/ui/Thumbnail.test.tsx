import { render, fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Thumbnail } from './Thumbnail';

function setNaturalSize(image: HTMLImageElement, width: number, height: number): void {
  Object.defineProperty(image, 'naturalWidth', { value: width, configurable: true });
  Object.defineProperty(image, 'naturalHeight', { value: height, configurable: true });
}

describe('Thumbnail', () => {
  it('keeps the hq720 still when it loads at full size', () => {
    const { container } = render(<Thumbnail videoId="abc" className="gallery-thumb" />);
    const image = container.querySelector('img') as HTMLImageElement;
    setNaturalSize(image, 1280, 720);
    fireEvent.load(image);
    expect(image.src).toContain('hq720.jpg');
    expect(image.hidden).toBe(false);
  });

  it("steps down to mqdefault when hq720 loads as YouTube's 120x90 placeholder", () => {
    const { container } = render(<Thumbnail videoId="abc" className="gallery-thumb" />);
    const image = container.querySelector('img') as HTMLImageElement;
    setNaturalSize(image, 120, 90);
    fireEvent.load(image);
    expect(image.src).toContain('mqdefault.jpg');
  });

  it('hides the image when both stills fail to load', () => {
    const { container } = render(<Thumbnail videoId="abc" className="gallery-thumb" />);
    const image = container.querySelector('img') as HTMLImageElement;
    fireEvent.error(image);
    expect(image.src).toContain('mqdefault.jpg');
    fireEvent.error(image);
    expect(image.hidden).toBe(true);
  });
});
