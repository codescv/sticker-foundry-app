import { useEffect, useState } from 'react';
import { Icon } from '../components/Icons';
import { hapticSuccess, hapticTap } from '../native/haptics';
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
  const activeProject = projects.find((p) => p.id === activeProjectId);

  const [theme, setTheme] = useState(activeProject?.theme || '');
  const [packCount, setPackCount] = useState<16 | 24>(16);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingSlotId, setEditingSlotId] = useState<string | null>(null);
  const [editCaption, setEditCaption] = useState('');
  const [editAction, setEditAction] = useState('');
  const [ideating, setIdeating] = useState(false);
  const [startingBatch, setStartingBatch] = useState(false);

  useEffect(() => {
    setSelectedIds(new Set(slots.map((s) => s.id)));
  }, [slots]);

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
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    } finally {
      setIdeating(false);
    }
  };

  const handleAddSlot = async () => {
    if (!activeProjectId) return;
    try {
      const created = await getRuntime().api.createSlot(activeProjectId, {
        caption: `#${slots.length + 1}`,
        concept: { motion: t('s2ActionPlaceholder'), mood: 'happy' },
      });
      showToast(t('s2SlotAdded'), 'mint');
      await refreshProjectData(activeProjectId);
      if (created?.id) {
        setEditingSlotId(created.id);
        setEditCaption(created.caption);
        setEditAction(created.concept?.motion || created.action || '');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    }
  };

  const handleSaveSlotEdit = async (slotId: string) => {
    try {
      await getRuntime().api.patchSlot(slotId, {
        caption: editCaption.trim() || '#1',
        concept: { motion: editAction.trim() },
      });
      setEditingSlotId(null);
      await refreshProjectData(activeProjectId ?? undefined);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    }
  };

  const handleDeleteSlot = async (slotId: string) => {
    try {
      await getRuntime().api.deleteSlot(slotId);
      await refreshProjectData(activeProjectId ?? undefined);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
    }
  };

  const handleMoveSlot = async (index: number, delta: -1 | 1) => {
    if (!activeProjectId) return;
    const target = index + delta;
    if (target < 0 || target >= slots.length) return;
    const ids = slots.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    try {
      await getRuntime().api.reorderSlots(activeProjectId, ids);
      await refreshProjectData(activeProjectId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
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
      showToast(err instanceof Error ? err.message : t('loading'), 'danger');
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
            onClick={() => void handleAddSlot()}
            data-testid="add-slot-btn"
          >
            <Icon name="plus" size={12} color="var(--persimmon)" strokeWidth={2.5} />
            <span>{t('s2AddSlot')}</span>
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
                    aria-label={slot.caption}
                    onClick={() => toggleSelect(slot.id)}
                  >
                    {checked && <Icon name="check" size={12} strokeWidth={3} />}
                  </button>

                  {editing ? (
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <input
                        type="text"
                        className="sf-input"
                        style={{ padding: '6px 9px', fontSize: 13 }}
                        placeholder={t('s2CaptionPlaceholder')}
                        value={editCaption}
                        onChange={(e) => setEditCaption(e.target.value)}
                        data-testid={`slot-caption-input-${slot.id}`}
                      />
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
                        setEditCaption(slot.caption);
                        setEditAction(slot.concept?.motion || slot.action || slot.prompt || '');
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <span className="num-font" style={{ fontSize: 11.5, color: 'var(--taupe)' }}>
                          #{String(slot.ordinal ?? slot.ord ?? idx + 1).padStart(2, '0')}
                        </span>
                        <span className="caption-chip">
                          <span>{slot.caption}</span>
                          <Icon name="edit" size={10} color="var(--taupe-soft)" />
                        </span>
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
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 9,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#B9AEA3',
                    }}
                    onClick={() => void handleDeleteSlot(slot.id)}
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
    </div>
  );
}
