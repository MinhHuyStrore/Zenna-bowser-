import React, { useEffect, useState } from 'react';
import type { ZenaSettings } from '../../../shared/types';
import AiModelsPanel from './AiModelsPanel';

interface Props {
  settings: ZenaSettings;
  backendReachable: boolean | null;
  onSave: (patch: Partial<ZenaSettings>) => void;
  onClose: () => void;
}

/** Settings modal: backend URL, home page, theme. View-only; saves via hook. */
export default function SettingsPanel({ settings, backendReachable, onSave, onClose }: Props) {
  const [backendUrl, setBackendUrl] = useState(settings.backendUrl);
  const [homeUrl, setHomeUrl] = useState(settings.homeUrl);
  const [theme, setTheme] = useState(settings.theme);
  const [tab, setTab] = useState<'general' | 'ai'>('general');

  useEffect(() => {
    setBackendUrl(settings.backendUrl);
    setHomeUrl(settings.homeUrl);
    setTheme(settings.theme);
  }, [settings]);

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    onSave({ backendUrl, homeUrl, theme });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal--wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal__head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close settings">×</button>
        </div>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'general'} className={'tabs__t' + (tab === 'general' ? ' tabs__t--on' : '')} onClick={() => setTab('general')}>
            General
          </button>
          <button role="tab" aria-selected={tab === 'ai'} className={'tabs__t' + (tab === 'ai' ? ' tabs__t--on' : '')} onClick={() => setTab('ai')}>
            AI Models
          </button>
        </div>

        {tab === 'general' ? (
        <form onSubmit={save}>
          <label>
            AI backend URL
            <span className={
              'probe ' + (backendReachable === null ? 'probe--unknown' : backendReachable ? 'probe--ok' : 'probe--bad')
            }>
              {backendReachable === null ? 'checking…' : backendReachable ? 'reachable' : 'unreachable'}
            </span>
            <input value={backendUrl} onChange={(e) => setBackendUrl(e.target.value)} spellCheck={false} />
          </label>
          <label>
            Home page
            <input value={homeUrl} onChange={(e) => setHomeUrl(e.target.value)} spellCheck={false} />
          </label>
          <label>
            Theme
            <select value={theme} onChange={(e) => setTheme(e.target.value as ZenaSettings['theme'])}>
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <p className="hint">
            The overlay inside pages always follows the website's own light/dark
            scheme automatically. Tip: press <kbd>C</kbd> on a selection to ask
            Zena AI, <kbd>V</kbd> or <kbd>Esc</kbd> to close the answer.
          </p>
          <div className="modal__actions">
            <button type="button" className="btn btn--ghost" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn--primary">Save</button>
          </div>
        </form>
        ) : (
          <AiModelsPanel />
        )}
      </div>
    </div>
  );
}
