import { hapticTap } from '../native/haptics';
import { useStudioStore } from '../store/studioStore';
import { useT, useUiStore, type MainTab } from '../store/uiStore';
import { Icon, type IconName } from './Icons';

const TABS: Array<{ id: MainTab; icon: IconName; labelKey: 'tabCharacter' | 'tabIdeas' | 'tabBoard' | 'tabExport' }> = [
  { id: 'character', icon: 'character', labelKey: 'tabCharacter' },
  { id: 'ideas', icon: 'ideas', labelKey: 'tabIdeas' },
  { id: 'board', icon: 'board', labelKey: 'tabBoard' },
  { id: 'export', icon: 'export', labelKey: 'tabExport' },
];

export function FloatingDock() {
  const t = useT();
  const activeTab = useUiStore((s) => s.activeTab);
  const setTab = useUiStore((s) => s.setTab);
  const batches = useStudioStore((s) => s.batches);

  const hasActiveBatch = batches.some(
    (b) => b.state === 'running' || b.state === 'queued' || b.state === 'awaiting_pick',
  );

  return (
    <nav className="dock" aria-label="Main navigation" data-testid="floating-dock">
      {TABS.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            className={`dock-item${active ? ' active' : ''}`}
            data-testid={`tab-${tab.id}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => {
              void hapticTap();
              setTab(tab.id);
            }}
          >
            {tab.id === 'board' && hasActiveBatch && <span className="live-pip" />}
            <Icon name={tab.icon} size={19} strokeWidth={active ? 2.3 : 2} />
            <span>{t(tab.labelKey)}</span>
          </button>
        );
      })}
    </nav>
  );
}
