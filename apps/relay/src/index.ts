import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig, resolveBind } from './config';
import { createRelay } from './app';
import { consoleLogger as log } from './log';

export { createRelay, type Relay, type RelayDeps } from './app';
export { Bridge, compareEngineKey, type BridgeDeps } from './bridge';
export { ConfigError, DEFAULT_CORS_ORIGINS, DEFAULT_LIMITS, loadConfig, resolveBind, type RelayConfig, type RelayLimits } from './config';
export { DeviceAuth, newDeviceId, type VerifyResult } from './auth/device';
export { authenticateHttpBearer, extractBearer, type HttpAuthResult } from './auth/httpAuth';
export { Pairing, type PairOffer, type RedeemResult } from './pair';
export {
  GcsMedia,
  LocalDiskMedia,
  MediaError,
  MediaService,
  localMediaHandler,
  mimeForObject,
  type GcsBucketLike,
  type GcsFileLike,
  type MediaBackend,
  type MediaLimits,
  type MediaTtl,
  type SignedUrl,
} from './media';
export { ConcurrencyLimiter, SlidingWindowLimiter, clientIp } from './ratelimit';
export { buildCsp, safeEqual, securityHeaders } from './security';
export { consoleLogger, silentLogger, type Logger } from './log';

async function main(): Promise<void> {
  let config;
  let bind;
  try {
    config = loadConfig(process.env);
    bind = resolveBind(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      log.error(`config error: ${err.message}`);
      process.exit(2);
    }
    throw err;
  }

  const relay = createRelay(config, { logger: log });
  const addr = await relay.listen(bind.port, bind.host);
  log.info('sticker foundry relay listening', {
    host: addr.address,
    port: addr.port,
    media: config.localMediaDir ? 'local' : config.mediaBucket ? 'gcs' : 'none',
  });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    const hard = setTimeout(() => process.exit(0), 8000);
    hard.unref();
    relay
      .shutdown()
      .catch((err) => log.error('shutdown failed', { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    log.error('fatal', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });
}
