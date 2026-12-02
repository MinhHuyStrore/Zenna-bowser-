import { useEffect, useState } from 'react';
import TabBar from './components/TabBar';
import AddressBar from './components/AddressBar';
import SettingsPanel from './components/SettingsPanel';
import { useBrowser } from './hooks/useBrowser';

/**
 * VIEW (chrome). Pure composition + local UI state (settings modal, probe).
 * All coordination flows through the useBrowser hook → window.zena → main.
 */
export default function App() {
  const { state, activeTab, settings, addressDraft, setAddressDraft, chromeRef, actions } = useBrowser();
  const [showSettings, setShowSettings] = useState(false);
  const [probe, setProbe] = useState<boolean | null>(null);

  useEffect(() => {
    if (showSettings) void actions.probeBackend().then(setProbe);
  }, [showSettings, actions.probeBackend]);

  // Chrome theme: data attribute drives CSS variables.
  useEffect(() => {
    document.body.dataset.theme = settings?.theme ?? 'system';
  }, [settings?.theme]);

  const onSubmitAddress = (url: string) => {
    actions.navigate(url);
  };

  return (
    <div className="app">
      <div ref={chromeRef}>
        <TabBar
          tabs={state.tabs}
          onSelect={actions.activateTab}
          onClose={actions.closeTab}
          onNew={() => actions.newTab()}
        />
        <AddressBar
          activeTab={activeTab}
          draft={addressDraft}
          onDraftChange={setAddressDraft}
          onNavigate={onSubmitAddress}
          onBack={actions.back}
          onForward={actions.forward}
          onReload={actions.reload}
          onStop={actions.stop}
          onOpenSettings={() => setShowSettings(true)}
        />
      </div>
      {/* Page content renders above this region via WebContentsView bounds. */}
      <div className="page-area" aria-hidden="true" />
      {showSettings && settings && (
        <SettingsPanel
          settings={settings}
          backendReachable={probe}
          onSave={actions.saveSettings}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  );
}
