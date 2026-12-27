import { useEffect, useState, type CSSProperties } from 'react';
import { getCachedObjectUrl } from '../net/blobCache';

interface CachedStickerImgProps {
  src?: string | null;
  alt: string;
  className?: string;
  style?: CSSProperties;
}

export function CachedStickerImg({ src, alt, className, style }: CachedStickerImgProps) {
  const [resolved, setResolved] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    if (!src) {
      setResolved('');
      return;
    }
    if (src.startsWith('data:') || src.startsWith('blob:')) {
      setResolved(src);
      return;
    }
    void getCachedObjectUrl(src)
      .then((url) => {
        if (!cancelled) setResolved(url);
      })
      .catch(() => {
        if (!cancelled) setResolved(src);
      });
    return () => {
      cancelled = true;
    };
  }, [src]);

  if (!resolved) return null;

  return <img src={resolved} alt={alt} className={className} style={style} loading="lazy" />;
}
