import { useState } from 'react';
import { errorText } from '../i18n/errors';
import { getRuntime } from '../store/runtime';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore } from '../store/uiStore';
import { Icon } from './Icons';
import { ModalPortal } from './ModalPortal';

export function ProjectSwitcher() {
  const t = useT();
  const open = useUiStore((s) => s.projectModalOpen);
  const setOpen = useUiStore((s) => s.setProjectModalOpen);
  const showToast = useUiStore((s) => s.showToast);

  const projects = useStudioStore((s) => s.projects);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const selectProject = useStudioStore((s) => s.selectProject);
  const bootstrap = useStudioStore((s) => s.bootstrap);

  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  if (!open) return null;

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      const created = await getRuntime().api.createProject({ name: trimmed });
      setNewName('');
      await bootstrap();
      if (created?.id) {
        await selectProject(created.id);
      }
      setOpen(false);
    } catch (err) {
      showToast(errorText(err, t), 'danger');
    } finally {
      setCreating(false);
    }
  };

  return (
    <ModalPortal>
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('switchProject')}
      onClick={() => setOpen(false)}
    >
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()} data-testid="project-switcher-modal">
        <div className="sec-row" style={{ marginBottom: 14 }}>
          <span style={{ fontSize: 16, fontWeight: 700 }}>{t('switchProject')}</span>
          <button type="button" className="icon-btn sm" onClick={() => setOpen(false)} aria-label={t('close')}>
            <Icon name="close" size={16} />
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
          {projects.map((p) => {
            const active = p.id === activeProjectId;
            return (
              <button
                key={p.id}
                type="button"
                className="card"
                data-testid={`project-item-${p.id}`}
                style={{
                  padding: '12px 14px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  borderColor: active ? 'var(--persimmon)' : undefined,
                  background: active ? 'var(--persimmon-soft)' : undefined,
                  textAlign: 'left',
                }}
                onClick={() => {
                  void selectProject(p.id);
                  setOpen(false);
                }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>{p.name}</div>
                  {p.theme && (
                    <div style={{ fontSize: 11.5, color: 'var(--taupe)', marginTop: 2 }}>{p.theme}</div>
                  )}
                </div>
                {active && <Icon name="check" size={17} color="var(--persimmon-deep)" strokeWidth={2.6} />}
              </button>
            );
          })}
        </div>

        <div className="card" style={{ padding: 12 }}>
          <div className="sec-label" style={{ marginBottom: 8 }}>
            <Icon name="plus" size={14} color="var(--persimmon)" />
            {t('createProject')}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              className="sf-input"
              placeholder={t('projectNamePlaceholder')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              data-testid="new-project-name-input"
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={!newName.trim() || creating}
              onClick={() => void handleCreate()}
              data-testid="create-project-btn"
            >
              {t('add')}
            </button>
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
