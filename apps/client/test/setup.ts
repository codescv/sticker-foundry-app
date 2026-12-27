import { afterEach } from 'vitest';
import { clearMemorySecureStore } from '../src/native/secureStore';
import { clearWebPrefs } from '../src/native/preferences';
import { clearBlobCache } from '../src/net/blobCache';

afterEach(() => {
  clearMemorySecureStore();
  clearWebPrefs();
  clearBlobCache();
});
