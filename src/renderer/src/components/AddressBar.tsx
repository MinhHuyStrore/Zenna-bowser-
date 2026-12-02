import React from 'react';
import type { BrowserTabState } from '../../../shared/types';

interface Props {
  activeTab?: BrowserTabState;
  draft: string;
  onDraftChange: (v: string) => void;
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onOpenSettings: () => void;
}

/** Address bar with navigation controls. */
export default function AddressBar(props: Props) {
  const { activeTab, draft, onDraftChange, onNavigate } = props;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // Send the raw text; the main process is the single normalization point
    // (URL vs host vs search). Pre-encoding here would be re-encoded by IPC.
    if (draft.trim().length > 0) onNavigate(draft.trim());
  };

  return (
    <div className="nav">
      <div className="nav__buttons">
        <button className="nav__btn" onClick={props.onBack} disabled={!activeTab?.canGoBack} title="Back">←</button>
        <button className="nav__btn" onClick={props.onForward} disabled={!activeTab?.canGoForward} title="Forward">→</button>
        {activeTab?.isLoading ? (
          <button className="nav__btn" onClick={props.onStop} title="Stop loading">✕</button>
        ) : (
          <button className="nav__btn" onClick={props.onReload} title="Reload">⟳</button>
        )}
      </div>
      <form className="nav__form" onSubmit={submit}>
        <input
          className="nav__input"
          type="text"
          value={draft}
          placeholder="Search or enter address — press C on a selection to ask Zena AI"
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => onDraftChange(e.target.value)}
        />
      </form>
      <button className="nav__btn nav__settings" onClick={props.onOpenSettings} title="Settings">⚙</button>
    </div>
  );
}
