import { ApiError } from '../net/api';
import type { I18nKey } from './index';

type TranslateFn = (key: I18nKey, vars?: Record<string, string | number>) => string;

/**
 * Maps ApiError codes, HTTP statuses, and network/timeout errors to localized UI copy.
 * Checks specific protocol error codes BEFORE generic HTTP status fallbacks.
 * Never surfaces raw English server exception messages or "Loading" placeholders.
 */
export function errorText(err: unknown, t: TranslateFn): string {
  if (err instanceof ApiError) {
    const code = err.code.toUpperCase();
    // Specific protocol error codes first (some share HTTP 429 or 503)
    if (code === 'CAP_EXCEEDED') return t('errCapExceeded');
    if (code === 'BUSY' || code === 'RUN_ACTIVE') return t('errBusy');
    if (code === 'JOBS_ACTIVE') return t('errJobsActive');
    if (code === 'INPUT_REQUIRED') return t('errInputRequired');
    if (code === 'MASTER_NOT_LOCKED') return t('errMasterNotLocked');
    if (code === 'CONCEPT_INCOMPLETE') return t('errConceptIncomplete');
    if (code === 'CAPABILITY_MISSING') return t('errCapabilityMissing');
    if (code === 'STALE_REVISION') return t('errStaleRevision');
    if (code === 'ENGINE_OFFLINE') return t('errEngineOffline');
    if (code === 'EMAIL_BRIDGE_UNAVAILABLE') return t('errAgentChannelUnavailable');
    if (code === 'RATE_LIMITED') return t('errRateLimited');
    if (code === 'TOO_LARGE' || code === 'REF_TOO_LARGE') return t('errTooLarge');
    if (code === 'REF_DUPLICATE') return t('errRefDuplicate');
    if (code === 'REF_LIMIT') return t('errRefLimit');
    if (code === 'UNSUPPORTED_MEDIA') return t('errUnsupportedMedia');
    if (code === 'NOT_FOUND') return t('errNotFound');
    if (
      code === 'BAD_REQUEST' ||
      code === 'BAD_PATH' ||
      code === 'FORBIDDEN_STAGE' ||
      code === 'INVALID_PATCH_OP' ||
      code === 'VALIDATION_ERROR'
    ) {
      return t('errBadRequest');
    }
    if (code === 'RPC_TIMEOUT') return t('errTimeout');
    if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN') return t('errUnauthorized');

    // HTTP status fallbacks
    if (err.status === 503) return t('errEngineOffline');
    if (err.status === 429) return t('errRateLimited');
    if (err.status === 413) return t('errTooLarge');
    if (err.status === 415) return t('errUnsupportedMedia');
    if (err.status === 404) return t('errNotFound');
    if (err.status === 400) return t('errBadRequest');
    if (err.status === 504) return t('errTimeout');
    if (err.status === 401 || err.status === 403) return t('errUnauthorized');
    return t('errGeneric');
  }

  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('abort')) {
      return t('errTimeout');
    }
    if (msg.includes('ws_disconnected') || msg.includes('offline') || msg.includes('network')) {
      return t('errEngineOffline');
    }
    if (msg.includes('size invalid') || msg.includes('too large')) {
      return t('errTooLarge');
    }
  }

  return t('errGeneric');
}
