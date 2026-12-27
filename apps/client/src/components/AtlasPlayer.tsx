import { useEffect, useRef, useState } from 'react';
import { loadCachedImage } from '../net/blobCache';
import type { AtlasResponse } from '../net/types';
import { CachedStickerImg } from './CachedStickerImg';

interface AtlasPlayerProps {
  atlas?: AtlasResponse | null;
  fallbackUrl?: string | null;
  alt: string;
  size?: number;
  playing?: boolean;
  /** Shared epoch timestamp in ms so side-by-side Version PK players stay phase-locked. */
  syncEpochMs?: number;
}

export function AtlasPlayer({
  atlas,
  fallbackUrl,
  alt,
  size = 140,
  playing = true,
  syncEpochMs = 0,
}: AtlasPlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const url = atlas?.atlas_url;
    if (!url) {
      setImage(null);
      return;
    }
    void loadCachedImage(url)
      .then((img) => {
        if (!cancelled) setImage(img);
      })
      .catch(() => {
        if (!cancelled) setImage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [atlas?.atlas_url]);

  useEffect(() => {
    if (!image || !atlas?.meta || !canvasRef.current) return;
    const meta = atlas.meta;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;

    const frameCount = Math.max(
      1,
      meta.frames || meta.n || (Array.isArray(meta.delays_ms) ? meta.delays_ms.length : 0) || 1,
    );
    const cols = Math.max(1, meta.cols || frameCount);
    const cellW = meta.w || Math.floor(image.naturalWidth / cols);
    const cellH = meta.h || image.naturalHeight;
    const delays =
      Array.isArray(meta.delays_ms) && meta.delays_ms.length > 0
        ? meta.delays_ms
        : Array.from({ length: frameCount }, () => 100);
    const totalMs = Math.max(100, delays.reduce((a, b) => a + Math.max(20, b), 0));

    let rafId = 0;

    const render = (now: number) => {
      const elapsed = playing ? ((now - syncEpochMs) % totalMs + totalMs) % totalMs : 0;
      let acc = 0;
      let frameIdx = 0;
      for (let i = 0; i < frameCount; i++) {
        acc += Math.max(20, delays[i] ?? 100);
        if (elapsed < acc) {
          frameIdx = i;
          break;
        }
      }

      const col = frameIdx % cols;
      const row = Math.floor(frameIdx / cols);
      ctx.clearRect(0, 0, canvasRef.current!.width, canvasRef.current!.height);
      ctx.drawImage(
        image,
        col * cellW,
        row * cellH,
        cellW,
        cellH,
        0,
        0,
        canvasRef.current!.width,
        canvasRef.current!.height,
      );

      if (playing && frameCount > 1) {
        rafId = requestAnimationFrame(render);
      }
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [image, atlas?.meta, playing, syncEpochMs]);

  if (!image || !atlas?.meta) {
    return (
      <CachedStickerImg
        src={fallbackUrl}
        alt={alt}
        className="sticker-img"
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      width={size * 2}
      height={size * 2}
      aria-label={alt}
      style={{ width: size, height: size, display: 'block' }}
    />
  );
}
