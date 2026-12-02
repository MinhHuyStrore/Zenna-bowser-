import { useEffect, useRef } from 'react';
import type { BrowserTabState } from '../../../shared/types';

interface Props {
  tabs: BrowserTabState[];
  onSelect: (id: number) => void;
  onClose: (id: number) => void;
  onNew: () => void;
}

/** Chrome tab strip. Auto-scrolls the active tab into view. */
export default function TabBar({ tabs, onSelect, onClose, onNew }: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [tabs]);

  return (
    <div className="tabbar" ref={listRef} role="tablist">
      {tabs.map((t) => (
        <div
          key={t.id}
          ref={t.isActive ? activeRef : undefined}
          className={'tab' + (t.isActive ? ' tab--active' : '')}
          role="tab"
          aria-selected={t.isActive}
          title={t.title || t.url}
          onClick={() => onSelect(t.id)}
          onAuxClick={(e) => {
            if (e.button === 1) onClose(t.id); // middle-click closes
          }}
        >
          <span className="tab__spinner" hidden={!t.isLoading} aria-hidden="true" />
          <span className="tab__title">{t.title || 'New Tab'}</span>
          <button
            className="tab__close"
            aria-label={`Close ${t.title || 'tab'}`}
            onClick={(e) => {
              e.stopPropagation();
              onClose(t.id);
            }}
          >
            ×
          </button>
        </div>
      ))}
      <button className="tabbar__new" aria-label="New tab" onClick={onNew} title="New tab (Ctrl+T)">
        +
      </button>
    </div>
  );
}
