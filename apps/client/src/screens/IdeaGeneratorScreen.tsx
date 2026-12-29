import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../components/Icons';
import { ModalPortal } from '../components/ModalPortal';
import { errorText } from '../i18n/errors';
import { hapticSuccess, hapticTap } from '../native/haptics';
import { deriveCharacterProfile } from '../net/characterProfile';
import { getSlotCaption, getSlotName, hasDistinctCaption, isTextlessSlot } from '../net/slotLabels';
import { dedupSlotProposals, type IdeatedSlotProposal } from '../net/slotProposals';
import type { StickerSlot } from '../net/types';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';

const TERMINAL_JOB_STATES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'blocked_safety']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampIdeateCount(raw: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return 8;
  return Math.max(1, Math.min(24, n));
}

export function IdeaGeneratorScreen() {
  const t = useT();
  const setTab = useUiStore((s) => s.setTab);
  const showToast = useUiStore((s) => s.showToast);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const masterStudio = useStudioStore((s) => s.masterStudio);
  const slots = useStudioStore((s) => s.slots);
  const refreshProjectData = useStudioStore((s) => s.refreshProjectData);
  const refreshSlotsOnly = useStudioStore((s) => s.refreshSlotsOnly);
  const appendSlotLocal = useStudioStore((s) => s.appendSlotLocal);
  const patchSlotLocal = useStudioStore((s) => s.patchSlotLocal);
  const removeSlotLocal = useStudioStore((s) => s.removeSlotLocal);
  const reorderSlotsLocal = useStudioStore((s) => s.reorderSlotsLocal);
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const lockedMaster = useMemo(() => {
    const candidates = masterStudio?.candidates ?? masterStudio?.refs ?? [];
    const lockedId = masterStudio?.locked_master_id ?? masterStudio?.locked_ref_id;
    return candidates.find((c) => c.id === lockedId || Boolean(c.locked) || c.is_master) ?? null;
  }, [masterStudio]);
  const characterProfile = useMemo(
    () => deriveCharacterProfile(activeProject, masterStudio, lockedMaster),
    [activeProject, masterStudio, lockedMaster],
  );

  const [theme, setTheme] = useState(activeProject?.theme || '');
  const [countInput, setCountInput] = useState('8');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Spacious Modal Slot Editor state
  const [editingSlot, setEditingSlot] = useState<StickerSlot | null>(null);
  const [editName, setEditName] = useState('');
  const [editCaption, setEditCaption] = useState('');
  const [editMotion, setEditMotion] = useState('');
  const [editStartDesc, setEditStartDesc] = useState('');
  const [editEndEdit, setEditEndEdit] = useState('');
  const [savingSlotId, setSavingSlotId] = useState<string | null>(null);

  const [ideating, setIdeating] = useState(false);
  const [addingSlot, setAddingSlot] = useState(false);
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
    setTheme(activeProject?.theme || '');
    setEditingSlot(null);
    setConfirmDeleteSlot(null);
  }, [activeProjectId]);

  useEffect(() => {
    if (activeProject?.theme && !theme) {
      setTheme(activeProject.theme);
    }
  }, [activeProject?.theme, theme]);

  const openEditModal = (slot: StickerSlot) => {
    void hapticTap();
    setEditingSlot(slot);
    setEditName(getSlotName(slot));
    setEditCaption(slot.caption ?? '');
    setEditMotion(slot.concept?.motion || slot.action || slot.prompt || '');
    setEditStartDesc(slot.concept?.start_desc || '');
    setEditEndEdit(slot.concept?.end_edit || '');
  };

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
    const requestedCount = clampIdeateCount(countInput);
    setCountInput(String(requestedCount));
    setIdeating(true);
    try {
      const api = getRuntime().api;
      const res = await api.ideateSlots(activeProjectId, {
        theme: theme.trim(),
        count: requestedCount,
      });

      let rawProposals: IdeatedSlotProposal[] = Array.isArray(res?.proposals) ? res.proposals : [];

      // Real Studio queues an async `brainstorm` job (202 { job_id }) and stores proposals in job.result.
      if (rawProposals.length === 0 && res?.job_id) {
        const deadline = Date.now() + 180_000;
        while (Date.now() < deadline) {
          await sleep(1100);
          const job = await api.getJob(res.job_id).catch(() => null);
          if (!job) continue;
          if (job.state === 'failed' || job.state === 'cancelled' || job.state === 'blocked_safety') {
            throw new Error(job.error_message || 'Ideation job failed');
          }
          if (TERMINAL_JOB_STATES.has(job.state)) {
            const result = job.result as { proposals?: unknown; slots?: unknown } | null;
            if (Array.isArray(result?.proposals)) {
              rawProposals = result.proposals as IdeatedSlotProposal[];
            } else if (Array.isArray(result?.slots)) {
              rawProposals = result.slots as IdeatedSlotProposal[];
            }
            break;
          }
        }
      }

      const currentSlots = useStudioStore.getState().slots;
      const uniqueProposals = dedupSlotProposals(rawProposals, currentSlots, requestedCount);

      if (uniqueProposals.length > 0) {
        const created = await api.bulkCreateSlots(activeProjectId, uniqueProposals);
        void hapticSuccess();
        showToast(t('s2IdeateDone', { count: uniqueProposals.length }), 'mint');
        await refreshSlotsOnly(activeProjectId);
        const lastNewId = created[created.length - 1]?.id;
        if (lastNewId) {
          requestAnimationFrame(() => {
            slotRowRefs.current.get(lastNewId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          });
        }
      } else if (rawProposals.length > 0) {
        showToast(t('s2IdeateAllDup'), 'amber');
      } else {
        showToast(t('s2IdeateTimeout'), 'amber');
      }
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
        concept: {
          motion: t('s2ActionPlaceholder'),
          start_desc: t('s2ActionPlaceholder'),
          end_edit: t('s2ActionPlaceholder'),
          mood: 'happy',
        },
      });
      if (created?.id) {
        const normalized: StickerSlot = {
          ...created,
          meaning_word: created.meaning_word || defaultName,
          ordinal: created.ordinal ?? created.ord ?? nextNum,
          ord: created.ord ?? created.ordinal ?? nextNum,
        };
        appendSlotLocal(normalized);
        openEditModal(normalized);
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

  const handleSaveSlotEdit = async () => {
    if (!editingSlot || savingSlotId) return;
    const slotId = editingSlot.id;
    setSavingSlotId(slotId);
    const idx = slots.findIndex((s) => s.id === slotId);
    const nextName = editName.trim() || editCaption.trim() || `#${idx >= 0 ? idx + 1 : 1}`;
    const nextCaption = editCaption.trim();
    const motionTrimmed = editMotion.trim();
    const startTrimmed = editStartDesc.trim() || motionTrimmed;
    const endTrimmed = editEndEdit.trim() || motionTrimmed;
    const nextConcept: NonNullable<StickerSlot['concept']> = {
      ...(editingSlot.concept ?? {}),
      motion: motionTrimmed,
      ...(startTrimmed ? { start_desc: startTrimmed } : {}),
      ...(endTrimmed ? { end_edit: endTrimmed } : {}),
    };
    try {
      const updated = await getRuntime().api.patchSlot(slotId, {
        meaning_word: nextName,
        caption: nextCaption,
        concept: nextConcept,
      });
      patchSlotLocal(slotId, {
        ...updated,
        meaning_word: updated?.meaning_word ?? nextName,
        caption: updated?.caption ?? nextCaption,
        concept: updated?.concept ?? nextConcept,
      });
      setEditingSlot(null);
      void hapticSuccess();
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
      if (editingSlot?.id === target.id) setEditingSlot(null);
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
    const slotIds = Array.from(selectedIds);
    setStartingBatch(true);
    try {
      const api = getRuntime().api;
      await api.sendAgentEmail({
        project_id: activeProjectId,
        scope: 'batch_generate',
        slot_ids: slotIds,
        include_current_asset: true,
      });
      void hapticSuccess();
      showToast(t('s2BatchDispatchedToast', { count: slotIds.length }), 'mint');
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

        {/* Active Character Profile Summary Strip */}
        <button
          type="button"
          className="card"
          style={{
            width: '100%',
            padding: '10px 12px',
            marginBottom: 10,
            borderRadius: 16,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            textAlign: 'left',
          }}
          onClick={() => {
            void hapticTap();
            setTab('character');
          }}
          data-testid="ideas-character-profile-bar"
        >
          <span
            style={{
              width: 30,
              height: 30,
              borderRadius: 10,
              background: 'var(--persimmon-soft)',
              border: '1px solid var(--persimmon-ring)',
              color: 'var(--persimmon)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="character" size={15} />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('s2ProfileBarPrefix')}：{characterProfile.characterName || activeProject?.name || t('noProject')}
            </div>
            <div style={{ fontSize: 11, color: 'var(--taupe)', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {characterProfile.summaryLine || t('s2ProfileUnsetHint')}
            </div>
          </div>
          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--persimmon)', display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
            <span>{t('s2ProfileEditLink')}</span>
            <Icon name="chevron-right" size={13} />
          </span>
        </button>

        {/* Prompt / Theme Card with Custom Ideate Count Input */}
        <section className="card" style={{ padding: '12px 13px', borderRadius: 22 }}>
          <div className="sec-row" style={{ marginBottom: 8 }}>
            <span className="sec-label">
              <Icon name="sparkle" size={13} color="var(--persimmon)" />
              {t('s2ThemeLabel')}
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--ink-2)', fontWeight: 600 }}>
              <span>{t('s2CountLabel')}</span>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  background: '#FFFDF9',
                  border: '1px solid #E5D9C8',
                  borderRadius: 10,
                  padding: 2,
                  gap: 2,
                }}
              >
                <button
                  type="button"
                  aria-label={t('s2CountDec')}
                  data-testid="ideas-count-dec-btn"
                  disabled={ideating || clampIdeateCount(countInput) <= 1}
                  onClick={() => {
                    void hapticTap();
                    setCountInput(String(Math.max(1, clampIdeateCount(countInput) - 1)));
                  }}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 8,
                    background: '#F5EFE6',
                    color: 'var(--ink)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: ideating || clampIdeateCount(countInput) <= 1 ? 0.4 : 1,
                  }}
                >
                  <Icon name="minus" size={13} strokeWidth={2.5} />
                </button>
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={24}
                  aria-label={t('s2CountLabel')}
                  className="sf-stepper-input num-font"
                  style={{
                    width: 38,
                    height: 28,
                    border: 'none',
                    background: 'transparent',
                    fontSize: 13,
                    fontWeight: 700,
                    color: 'var(--ink)',
                    textAlign: 'center',
                    outline: 'none',
                  }}
                  value={countInput}
                  onChange={(e) => setCountInput(e.target.value)}
                  onBlur={() => setCountInput(String(clampIdeateCount(countInput)))}
                  data-testid="ideas-count-input"
                />
                <button
                  type="button"
                  aria-label={t('s2CountInc')}
                  data-testid="ideas-count-inc-btn"
                  disabled={ideating || clampIdeateCount(countInput) >= 24}
                  onClick={() => {
                    void hapticTap();
                    setCountInput(String(Math.min(24, clampIdeateCount(countInput) + 1)));
                  }}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 8,
                    background: '#F5EFE6',
                    color: 'var(--ink)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: ideating || clampIdeateCount(countInput) >= 24 ? 0.4 : 1,
                  }}
                >
                  <Icon name="plus" size={13} strokeWidth={2.5} />
                </button>
              </div>
              <span>{t('s2CountUnit')}</span>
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
              <Icon name={ideating ? 'spinner' : 'sparkle'} size={13} color="#F78A68" />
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
              const descPreview =
                slot.concept?.motion || slot.concept?.start_desc || slot.action || slot.prompt || '-';
              return (
                <div
                  key={slot.id}
                  ref={(el) => {
                    if (el) slotRowRefs.current.set(slot.id, el);
                    else slotRowRefs.current.delete(slot.id);
                  }}
                  className="slot-row"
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

                  <button
                    type="button"
                    style={{ flex: 1, minWidth: 0, textAlign: 'left' }}
                    data-testid={`slot-edit-trigger-${slot.id}`}
                    onClick={() => openEditModal(slot)}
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
                    </div>
                    <div
                      style={{
                        marginTop: 4,
                        fontSize: 12,
                        color: 'var(--ink-2)',
                        display: '-webkit-box',
                        WebkitLineClamp: 3,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                        lineHeight: 1.45,
                      }}
                    >
                      {descPreview}
                    </div>
                  </button>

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

      {/* Spacious Full-Description Slot Editor Modal */}
      {editingSlot && (
        <ModalPortal>
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('s2EditModalTitle')}
          onClick={() => {
            if (!savingSlotId) setEditingSlot(null);
          }}
        >
          <div
            className="modal-sheet"
            style={{ maxHeight: '90vh' }}
            onClick={(e) => e.stopPropagation()}
            data-testid="slot-edit-modal"
          >
            <div className="sec-row" style={{ marginBottom: 14 }}>
              <span style={{ fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <Icon name="edit" size={16} color="var(--persimmon)" />
                <span>
                  #{String(editingSlot.ordinal ?? editingSlot.ord ?? 1).padStart(2, '0')} {t('s2EditModalTitle')}
                </span>
              </span>
              <button
                type="button"
                className="icon-btn sm"
                aria-label={t('close')}
                disabled={Boolean(savingSlotId)}
                onClick={() => setEditingSlot(null)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
                  {t('s2SlotNameLabel')}
                </span>
                <input
                  type="text"
                  className="sf-input"
                  style={{ padding: '11px 12px', fontSize: 14 }}
                  placeholder={t('s2SlotNamePlaceholder')}
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  data-testid="slot-name-input"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
                  {t('s2StickerTextLabel')}
                </span>
                <input
                  type="text"
                  className="sf-input"
                  style={{ padding: '11px 12px', fontSize: 14 }}
                  placeholder={t('s2CaptionPlaceholder')}
                  value={editCaption}
                  onChange={(e) => setEditCaption(e.target.value)}
                  data-testid="slot-caption-input"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
                  {t('s2MotionDescLabel')}
                </span>
                <textarea
                  rows={5}
                  className="sf-textarea"
                  style={{ minHeight: 124, fontSize: 13.5, lineHeight: 1.6, padding: '11px 12px' }}
                  placeholder={t('s2ActionPlaceholder')}
                  value={editMotion}
                  onChange={(e) => setEditMotion(e.target.value)}
                  data-testid="slot-action-input"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
                  {t('s2StartDescLabel')}
                </span>
                <textarea
                  rows={4}
                  className="sf-textarea"
                  style={{ minHeight: 100, fontSize: 13, lineHeight: 1.55, padding: '10px 12px' }}
                  placeholder={t('s2ActionPlaceholder')}
                  value={editStartDesc}
                  onChange={(e) => setEditStartDesc(e.target.value)}
                  data-testid="slot-start-desc-input"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--ink-2)' }}>
                  {t('s2EndDescLabel')}
                </span>
                <textarea
                  rows={4}
                  className="sf-textarea"
                  style={{ minHeight: 100, fontSize: 13, lineHeight: 1.55, padding: '10px 12px' }}
                  placeholder={t('s2ActionPlaceholder')}
                  value={editEndEdit}
                  onChange={(e) => setEditEndEdit(e.target.value)}
                  data-testid="slot-end-desc-input"
                />
              </label>

              <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ flex: 1 }}
                  disabled={Boolean(savingSlotId)}
                  onClick={() => setEditingSlot(null)}
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1.3 }}
                  disabled={Boolean(savingSlotId)}
                  onClick={() => void handleSaveSlotEdit()}
                  data-testid="slot-save-btn"
                >
                  <Icon name="check" size={15} strokeWidth={2.5} />
                  <span>{t('save')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* In-App Delete Slot Confirmation Modal */}
      {confirmDeleteSlot && (
        <ModalPortal>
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
        </ModalPortal>
      )}
    </div>
  );
}
