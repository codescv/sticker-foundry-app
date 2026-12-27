import { useEffect, useState, type CSSProperties } from 'react';
import { getCachedObjectUrl } from '../net/blobCache';

interface CachedStickerImgProps {
  src?: string | null;
  alt: string;
  className?: string;
  style?: CSSProperties;
  testId?: string;
}

export function CachedStickerImg({ src, alt, className, style, testId }: CachedStickerImgProps) {
  const [resolved, setResolved] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    if (!src || src.startsWith('/api/media/')) {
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

  return <img src={resolved} alt={alt} className={className} style={style} loading="lazy" data-testid={testId} />;
}
