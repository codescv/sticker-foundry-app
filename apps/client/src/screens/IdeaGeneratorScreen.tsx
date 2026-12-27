import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/Icons';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { getSlotCaption, getSlotName, hasDistinctCaption, isTextlessSlot } from '../net/slotLabels';
import type { StickerSlot } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

export function IdeaGeneratorScreen() {
  const t = useT();
  const setTab = useUiStore((s) => s.setTab);
  const showToast = useUiStore((s) => s.showToast);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const slots = useStudioStore((s) => s.slots);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const refreshSlotsOnly = useStudioStore((s) => s.refreshSlotsOnly);
  const appendSlotLocal = useStudioStore((s) => s.appendSlotLocal);
  const patchSlotLocal = useStudioStore((s) => s.patchSlotLocal);
  const removeSlotLocal = useStudioStore((s) => s.removeSlotLocal);
  const reorderSlotsLocal = useStudioStore((s) => s.reorderSlotsLocal);
  const activeProject = projects.find((p) => p.id === activeProjectId);

  const [theme, setTheme] = useState(activeProject?.theme || '');
  const [packCount, setPackCount] = useState<16 | 24>(16);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingSlotId, setEditingSlotId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editCaption, setEditCaption] = useState('');
  const [editAction, setEditAction] = useState('');
  const [ideating, setIdeating] = useState(false);
  const [addingSlot, setAddingSlot] = useState(false);
  const [savingSlotId, setSavingSlotId] = useState<string | null>(null);
  const [confirmDeleteSlot, setConfirmDeleteSlot] = useState<StickerSlot | null>(null);
  const [deletingSlotId, setDeletingSlotId] = useState<string | null>(null);
  const [startingBatch, setStartingBatch] = useState(false);

  const addSlotLockRef = useRef(false);
  const knownSlotIdsRef = useRef<Set<string>>(new Set());
  const slotRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // Sync selectedIds cleanly: auto-select newly appearing slots, prune removed ones, keep manual deselections.
  useEffect(() => {
    const currentIds = new Set(slots.map((s) => s.id));
    setSelectedIds((prev) => {
      if (knownSlotIdsRef.current.size === 0) {
        knownSlotIdsRef.current = currentIds;
        return new Set(currentIds);
      }
      const next = new Set<string>();
      for (const id of currentIds) {
        if (prev.has(id) || !knownSlotIdsRef.current.has(id)) {
          next.add(id);
        }
      }
      knownSlotIdsRef.current = currentIds;
      return next;
    });
  }, [slots]);

  useEffect(() => {
    knownSlotIdsRef.current = new Set();
  }, [activeProjectId]);

  useEffect(() => {
    if (activeProject?.theme && !theme) {
      setTheme(activeProject.theme);
    }
  }, [activeProject?.theme, theme]);

  const toggleSelect = (id: string) => {
    void hapticTap();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleIdeate = async () => {
    if (!activeProjectId || ideating) return;
    setIdeating(true);
    try {
      const res = await getRuntime().api.ideateSlots(activeProjectId, {
        theme: theme.trim() || t('s2ThemePlaceholder'),
        count: packCount,
      });
      if (Array.isArray(res?.proposals) && res.proposals.length > 0) {
        await getRuntime().api.bulkCreateSlots(
          activeProjectId,
          res.proposals.map((p) => ({
            canon_key: p.canon_key,
            caption: p.caption,
            meaning_word: p.meaning_word,
            concept: p.concept ?? { motion: p.action || 'Bounce', mood: 'playful' },
          })),
        );
        showToast(t('s2IdeateDone', { count: res.proposals.length }), 'mint');
      } else {
        showToast(t('s2Ideating'), 'ink');
      }
      void hapticSuccess();
      await refreshSlotsOnly(activeProjectId);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setIdeating(false);
    }
  };

  const handleAddSlot = async () => {
    if (!activeProjectId || addingSlot || addSlotLockRef.current) return;
    addSlotLockRef.current = true;
    setAddingSlot(true);
    void hapticTap();
    try {
      const nextNum = slots.length + 1;
      const defaultName = t('s2DefaultSlotName', { num: nextNum });
      const created = await getRuntime().api.createSlot(activeProjectId, {
        meaning_word: defaultName,
        caption: '',
        concept: { motion: t('s2ActionPlaceholder'), mood: 'happy' },
      });
      if (created?.id) {
        appendSlotLocal({
          ...created,
          meaning_word: created.meaning_word || defaultName,
          ordinal: created.ordinal ?? created.ord ?? nextNum,
          ord: created.ord ?? created.ordinal ?? nextNum,
        });
        setEditingSlotId(created.id);
        setEditName(getSlotName({ ...created, meaning_word: created.meaning_word || defaultName }));
        setEditCaption(created.caption ?? '');
        setEditAction(created.concept?.motion || created.action || '');
        requestAnimationFrame(() => {
          slotRowRefs.current.get(created.id)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      }
      showToast(t('s2SlotAdded'), 'mint');
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      addSlotLockRef.current = false;
      setAddingSlot(false);
    }
  };

  const handleSaveSlotEdit = async (slotId: string) => {
    if (savingSlotId) return;
    setSavingSlotId(slotId);
    const idx = slots.findIndex((s) => s.id === slotId);
    const nextName = editName.trim() || editCaption.trim() || `#${idx >= 0 ? idx + 1 : 1}`;
    const nextCaption = editCaption.trim();
    const nextMotion = editAction.trim();
    try {
      const updated = await getRuntime().api.patchSlot(slotId, {
        meaning_word: nextName,
        caption: nextCaption,
        concept: { motion: nextMotion },
      });
      patchSlotLocal(slotId, {
        ...updated,
        meaning_word: updated?.meaning_word ?? nextName,
        caption: updated?.caption ?? nextCaption,
        concept: updated?.concept ?? { motion: nextMotion },
      });
      setEditingSlotId(null);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setSavingSlotId(null);
    }
  };

  const handleConfirmDeleteSlot = async () => {
    if (!confirmDeleteSlot || deletingSlotId) return;
    const target = confirmDeleteSlot;
    setDeletingSlotId(target.id);
    try {
      await getRuntime().api.deleteSlot(target.id);
      removeSlotLocal(target.id);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      if (editingSlotId === target.id) setEditingSlotId(null);
      setConfirmDeleteSlot(null);
      void hapticSuccess();
      showToast(t('s2SlotDeleted'), 'mint');
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setDeletingSlotId(null);
    }
  };

  const handleMoveSlot = async (index: number, delta: -1 | 1) => {
    if (!activeProjectId) return;
    const target = index + delta;
    if (target < 0 || target >= slots.length) return;
    const ids = slots.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    reorderSlotsLocal(ids);
    try {
      await getRuntime().api.reorderSlots(activeProjectId, ids);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
      await refreshSlotsOnly(activeProjectId);
    }
  };

  const handleStartBatch = async () => {
    if (!activeProjectId || selectedIds.size === 0 || startingBatch) return;
    setStartingBatch(true);
    try {
      await getRuntime().api.startBatchRun(activeProjectId, Array.from(selectedIds));
      void hapticSuccess();
      await refreshProjectData(activeProjectId);
      setTab('board');
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setStartingBatch(false);
    }
  };

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }} data-testid="screen-ideas">
      <div className="sf-scroll has-sticky">
        <header className="app-header">
          <div className="app-title-group">
            <span className="app-title">{t('s2Title')}</span>
            <span className="app-sub">{t('s2Subtitle')}</span>
          </div>
          <button
            type="button"
            className="soft-pill white"
            disabled={addingSlot || !activeProjectId}
            onClick={() => void handleAddSlot()}
            data-testid="add-slot-btn"
          >
            <Icon name={addingSlot ? 'spinner' : 'plus'} size={12} color="var(--persimmon)" strokeWidth={2.5} />
            <span>{addingSlot ? t('s2AddingSlot') : t('s2AddSlot')}</span>
          </button>
        </header>

        {/* Prompt / Theme Card */}
        <section className="card" style={{ padding: '12px 13px', borderRadius: 22 }}>
          <div className="sec-row" style={{ marginBottom: 8 }}>
            <span className="sec-label">
              <Icon name="sparkle" size={13} color="var(--persimmon)" />
              {t('s2ThemeLabel')}
            </span>
            <div className="seg-toggle">
              <button
                type="button"
                className={`seg-opt${packCount === 16 ? ' active' : ''}`}
                data-testid="pack-count-16"
                onClick={() => setPackCount(16)}
              >
                {t('s2Count16')}
              </button>
              <button
                type="button"
                className={`seg-opt${packCount === 24 ? ' active' : ''}`}
                data-testid="pack-count-24"
                onClick={() => setPackCount(24)}
              >
                {t('s2Count24')}
              </button>
            </div>
          </div>

          <input
            type="text"
            className="sf-input"
            placeholder={t('s2ThemePlaceholder')}
            value={theme}
            onChange={(e) => setTheme(e.target.value)}
            data-testid="ideas-theme-input"
          />

          <div className="sec-row" style={{ marginTop: 10 }}>
            <span style={{ fontSize: 11, color: 'var(--taupe)', flex: 1 }}>{t('s2ThemeHint')}</span>
            <button
              type="button"
              className="btn btn-ink btn-sm"
              disabled={ideating || !activeProjectId}
              onClick={() => void handleIdeate()}
              data-testid="ideate-btn"
            >
              <Icon name="sparkle" size={13} color="#F78A68" />
              <span>{ideating ? t('s2Ideating') : t('s2IdeateBtn')}</span>
            </button>
          </div>
        </section>

        {/* Slot List */}
        <div className="sec-row" style={{ marginTop: 14, marginBottom: 8 }}>
          <span className="sec-label">{t('s2ListHeader')}</span>
          <span className="sec-meta" style={{ color: 'var(--persimmon-deep)', fontWeight: 700 }}>
            {t('s2SelectedCount', { selected: selectedIds.size, total: slots.length })}
          </span>
        </div>

        {slots.length === 0 ? (
          <div className="card" style={{ padding: 24, textAlign: 'center', color: 'var(--taupe)', fontSize: 12.5 }}>
            {t('s2EmptySlots')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {slots.map((slot, idx) => {
              const checked = selectedIds.has(slot.id);
              const editing = editingSlotId === slot.id;
              return (
                <div
                  key={slot.id}
                  ref={(el) => {
                    if (el) slotRowRefs.current.set(slot.id, el);
                    else slotRowRefs.current.delete(slot.id);
                  }}
                  className={`slot-row${editing ? ' focused' : ''}`}
                  data-testid={`idea-slot-${slot.id}`}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <button
                      type="button"
                      aria-label={t('s2MoveUp')}
                      disabled={idx === 0}
                      style={{ color: 'var(--taupe-soft)', padding: 2 }}
                      onClick={() => void handleMoveSlot(idx, -1)}
                    >
                      <Icon name="arrow-up" size={12} />
                    </button>
                    <button
                      type="button"
                      aria-label={t('s2MoveDown')}
                      disabled={idx === slots.length - 1}
                      style={{ color: 'var(--taupe-soft)', padding: 2 }}
                      onClick={() => void handleMoveSlot(idx, 1)}
                    >
                      <Icon name="arrow-down" size={12} />
                    </button>
                  </div>

                  <button
                    type="button"
                    className={`slot-check${checked ? ' checked' : ''}`}
                    aria-pressed={checked}
                    aria-label={getSlotName(slot)}
                    onClick={() => toggleSelect(slot.id)}
                  >
                    {checked && <Icon name="check" size={12} strokeWidth={3} />}
                  </button>

                  {editing ? (
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--taupe)' }}>
                          {t('s2SlotNameLabel')}
                        </span>
                        <input
                          type="text"
                          className="sf-input"
                          style={{ padding: '6px 9px', fontSize: 13 }}
                          placeholder={t('s2SlotNamePlaceholder')}
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          data-testid={`slot-name-input-${slot.id}`}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--taupe)' }}>
                          {t('s2StickerTextLabel')}
                        </span>
                        <input
                          type="text"
                          className="sf-input"
                          style={{ padding: '6px 9px', fontSize: 13 }}
                          placeholder={t('s2CaptionPlaceholder')}
                          value={editCaption}
                          onChange={(e) => setEditCaption(e.target.value)}
                          data-testid={`slot-caption-input-${slot.id}`}
                        />
                      </label>
                      <input
                        type="text"
                        className="sf-input"
                        style={{ padding: '6px 9px', fontSize: 12 }}
                        placeholder={t('s2ActionPlaceholder')}
                        value={editAction}
                        onChange={(e) => setEditAction(e.target.value)}
                      />
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={savingSlotId === slot.id}
                          onClick={() => void handleSaveSlotEdit(slot.id)}
                          data-testid={`slot-save-btn-${slot.id}`}
                        >
                          {t('save')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setEditingSlotId(null)}
                        >
                          {t('cancel')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      style={{ flex: 1, minWidth: 0, textAlign: 'left' }}
                      data-testid={`slot-edit-trigger-${slot.id}`}
                      onClick={() => {
                        setEditingSlotId(slot.id);
                        setEditName(getSlotName(slot));
                        setEditCaption(slot.caption ?? '');
                        setEditAction(slot.concept?.motion || slot.action || slot.prompt || '');
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="num-font" style={{ fontSize: 11.5, color: 'var(--taupe)' }}>
                          #{String(slot.ordinal ?? slot.ord ?? idx + 1).padStart(2, '0')}
                        </span>
                        <span className="caption-chip" data-testid={`slot-name-chip-${slot.id}`}>
                          <span>{getSlotName(slot)}</span>
                          <Icon name="edit" size={10} color="var(--taupe-soft)" />
                        </span>
                        {isTextlessSlot(slot) ? (
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 600,
                              color: 'var(--taupe)',
                              background: '#F3EDE4',
                              padding: '1.5px 6px',
                              borderRadius: 6,
                            }}
                            data-testid={`slot-textless-badge-${slot.id}`}
                          >
                            {t('s2NoCaptionBadge')}
                          </span>
                        ) : hasDistinctCaption(slot) ? (
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 600,
                              color: 'var(--persimmon-deep)',
                              background: 'var(--persimmon-soft)',
                              border: '1px solid var(--persimmon-ring)',
                              padding: '1px 6px',
                              borderRadius: 6,
                            }}
                            data-testid={`slot-caption-badge-${slot.id}`}
                          >
                            {t('s2StickerTextBadge', { text: getSlotCaption(slot) })}
                          </span>
                        ) : null}
                        {(slot.concept?.mood || slot.mood) && (
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 600,
                              color: 'var(--taupe-soft)',
                              background: '#F8F4EE',
                              padding: '1.5px 6px',
                              borderRadius: 6,
                            }}
                          >
                            {slot.concept?.mood || slot.mood}
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          marginTop: 3,
                          fontSize: 12,
                          color: 'var(--ink-2)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {slot.concept?.motion || slot.action || slot.prompt || '-'}
                      </div>
                    </button>
                  )}

                  <button
                    type="button"
                    aria-label={t('delete')}
                    data-testid={`delete-slot-btn-${slot.id}`}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 9,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#B9AEA3',
                    }}
                    onClick={() => {
                      void hapticTap();
                      setConfirmDeleteSlot(slot);
                    }}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Sticky Bottom Generate CTA */}
      <div className="s2-sticky-wrap">
        <button
          type="button"
          className="btn btn-primary"
          style={{ width: '100%', height: 46, fontSize: 14.5 }}
          disabled={selectedIds.size === 0 || startingBatch}
          onClick={() => void handleStartBatch()}
          data-testid="batch-generate-btn"
        >
          <Icon name="bolt" size={16} />
          <span>
            {startingBatch
              ? t('s2BatchStarting')
              : t('s2BatchCta', { count: selectedIds.size })}
          </span>
        </button>
      </div>

      {/* In-App Delete Slot Confirmation Modal */}
      {confirmDeleteSlot && (
        <div
          className="modal-backdrop center"
          role="dialog"
          aria-modal="true"
          aria-label={t('s2DeleteConfirmTitle')}
          onClick={() => {
            if (!deletingSlotId) setConfirmDeleteSlot(null);
          }}
        >
          <div
            className="modal-sheet"
            onClick={(e) => e.stopPropagation()}
            data-testid="confirm-delete-slot-modal"
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 13,
                  background: 'var(--danger-soft)',
                  border: '1px solid var(--danger-ring)',
                  color: 'var(--danger)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Icon name="trash" size={18} />
              </div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{t('s2DeleteConfirmTitle')}</div>
            </div>

            <p style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.55 }}>
              {t('s2DeleteConfirmBody', {
                ord: String(
                  confirmDeleteSlot.ordinal ??
                    confirmDeleteSlot.ord ??
                    slots.findIndex((s) => s.id === confirmDeleteSlot.id) + 1,
                ).padStart(2, '0'),
                caption: getSlotName(confirmDeleteSlot),
              })}
            </p>

            <div style={{ marginTop: 16, display: 'flex', gap: 10 }}>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ flex: 1 }}
                disabled={Boolean(deletingSlotId)}
                onClick={() => setConfirmDeleteSlot(null)}
                data-testid="cancel-delete-slot-btn"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger-soft"
                style={{ flex: 1.25, fontWeight: 700 }}
                disabled={Boolean(deletingSlotId)}
                onClick={() => void handleConfirmDeleteSlot()}
                data-testid="confirm-delete-slot-btn"
              >
                <Icon name="trash" size={15} />
                <span>{deletingSlotId ? t('s2DeletingSlot') : t('delete')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
