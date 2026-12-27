import { useState } from 'react';
import { LOCALE_LABELS, SUPPORTED_LOCALES } from '../i18n';
import { isLocalDevContext, normalizeRelayOrigin, type ParsedPairingLink } from '../native/deeplinks';
import { ApiError } from '../net/api';
import { useAuthStore } from '../store/authStore';
import { useT, useUiStore } from '../store/uiStore';
import { Icon } from '../components/Icons';

export function PairingScreen() {
  const t = useT();
  const locale = useUiStore((s) => s.locale);
  const setLocale = useUiStore((s) => s.setLocale);
  const setQrModalOpen = useUiStore((s) => s.setQrModalOpen);
  const setPendingHostConfirm = useUiStore((s) => s.setPendingHostConfirm);
  const showToast = useUiStore((s) => s.showToast);

  const savedOrigin = useAuthStore((s) => s.relayOrigin);
  const revokedNotice = useAuthStore((s) => s.revokedNotice);
  const redeemPairing = useAuthStore((s) => s.redeemPairing);

  const [serverUrl, setServerUrl] = useState(savedOrigin || '');
  const [code, setCode] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const normalized = normalizeRelayOrigin(serverUrl, {
      allowLocalHttp: isLocalDevContext(),
    });
    if (!normalized) {
      setErrorMsg(t('pairInvalidUrl'));
      return;
    }

    const cleanCode = code.replace(/[\s-]/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      setErrorMsg(t('pairInvalidCode'));
      return;
    }

    setSubmitting(true);
    try {
      await redeemPairing(normalized, cleanCode);
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) {
        setErrorMsg(t('pairEngineOfflineErr'));
      } else {
        setErrorMsg(t('pairFailedErr'));
      }
      showToast(err instanceof ApiError && err.status === 503 ? t('pairEngineOfflineErr') : t('pairFailedErr'), 'danger');
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenDemoConfirm = (link: ParsedPairingLink) => {
    setPendingHostConfirm(link);
  };

  void handleOpenDemoConfirm;

  return (
    <div className="sf-scroll" style={{ paddingBottom: 32 }} data-testid="pairing-screen">
      {/* Top Language Switcher */}
      <div className="sec-row" style={{ paddingTop: 14, marginBottom: 14 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: 'var(--persimmon)',
              display: 'inline-block',
            }}
          />
          <span className="num-font" style={{ fontSize: 12, color: 'var(--taupe)', letterSpacing: '0.04em' }}>
            STICKER FOUNDRY
          </span>
        </div>
        <div className="seg-toggle" role="group" aria-label={t('settingsLanguageTitle')}>
          {SUPPORTED_LOCALES.map((loc) => (
            <button
              key={loc}
              type="button"
              className={`seg-opt${locale === loc ? ' active' : ''}`}
              data-testid={`pair-lang-${loc}`}
              onClick={() => void setLocale(loc)}
            >
              {LOCALE_LABELS[loc]}
            </button>
          ))}
        </div>
      </div>

      {/* Hero Craft Stamp Card */}
      <div className="card" style={{ padding: 20, textAlign: 'center', marginBottom: 14 }}>
        <div
          className="dot-mat"
          style={{
            width: 72,
            height: 72,
            borderRadius: 22,
            margin: '0 auto 14px',
            border: '1.5px solid var(--border-strong)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--persimmon)',
          }}
        >
          <Icon name="sparkle" size={32} strokeWidth={2.2} />
        </div>
        <h1 style={{ fontSize: 21, fontWeight: 700, letterSpacing: '-0.02em' }}>{t('pairTitle')}</h1>
        <p style={{ fontSize: 12.5, color: 'var(--taupe)', marginTop: 6, lineHeight: 1.55 }}>
          {t('pairSubtitle')}
        </p>

        {revokedNotice && (
          <div className="warn-pill" style={{ marginTop: 12, width: '100%', justifyContent: 'center', padding: '7px 10px' }}>
            <Icon name="alert" size={13} />
            <span>{t('pairRevokedBanner')}</span>
          </div>
        )}

        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%', height: 48, marginTop: 16, fontSize: 14.5 }}
          onClick={() => setQrModalOpen(true)}
          data-testid="pair-scan-qr-btn"
        >
          <Icon name="qr" size={18} />
          <span>{t('pairScanBtn')}</span>
        </button>
      </div>

      {/* Manual Server + 6-Digit Pairing Form */}
      <form className="card" style={{ padding: 16 }} onSubmit={(e) => void handleManualSubmit(e)}>
        <div className="sec-label" style={{ marginBottom: 12 }}>
          <Icon name="link" size={14} color="var(--persimmon)" />
          <span>{t('pairManualHeading')}</span>
        </div>

        <label style={{ display: 'block', marginBottom: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-2)', marginBottom: 5 }}>
            {t('pairServerLabel')}
          </div>
          <input
            type="url"
            className="sf-input"
            placeholder={t('pairServerPlaceholder')}
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            data-testid="pair-url-input"
          />
        </label>

        <label style={{ display: 'block', marginBottom: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-2)', marginBottom: 5 }}>
            {t('pairCodeLabel')}
          </div>
          <input
            type="text"
            inputMode="numeric"
            maxLength={8}
            className="sf-input num-font"
            style={{ letterSpacing: '0.16em', fontSize: 16 }}
            placeholder={t('pairCodePlaceholder')}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            data-testid="pair-code-input"
          />
        </label>

        {errorMsg && (
          <div
            className="warn-pill"
            style={{ marginBottom: 12, width: '100%', justifyContent: 'flex-start', padding: '8px 10px' }}
            data-testid="pair-error"
          >
            <Icon name="alert" size={14} />
            <span>{errorMsg}</span>
          </div>
        )}

        <button
          type="submit"
          className="btn btn-ink"
          style={{ width: '100%', height: 46 }}
          disabled={submitting}
          data-testid="pair-submit-btn"
        >
          <Icon name="shield-check" size={16} />
          <span>{submitting ? t('pairPairing') : t('pairSubmitBtn')}</span>
        </button>
      </form>
    </div>
  );
}
