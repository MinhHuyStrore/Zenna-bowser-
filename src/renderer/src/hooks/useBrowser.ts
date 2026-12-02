// ---------------------------------------------------------------------------
// useBrowser — the renderer-side controller hook.
// Views never touch IPC directly; they consume this hook, which owns the
// window.zena bridge, live tab state and settings synchronization.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChromeState } from '../../../shared/ipc';
import type { BrowserTabState, ZenaSettings } from '../../../shared/types';

const EMPTY_STATE: ChromeState = { tabs: [], activeTabId: null };

export function useBrowser() {
  const [state, setState] = useState<ChromeState>(EMPTY_STATE);
  const [settings, setSettings] = useState<ZenaSettings | null>(null);
  const [addressDraft, setAddressDraft] = useState('');
  const chromeRef = useRef<HTMLDivElement | null>(null);
  const lastActiveId = useRef<number | null>(null);

  // Subscribe to main-process state pushes; load initial snapshot + settings.
  useEffect(() => {
    const z = window.zena;
    if (!z) return;
    const offState = z.onChromeState(setState);
    const offSettings = z.onSettingsChanged(setSettings);
    z.getState().then(setState).catch(() => undefined);
    z.getSettings().then(setSettings).catch(() => undefined);
    return () => {
      offState();
      offSettings();
    };
  }, []);

  // Report chrome height so main positions WebContentsViews below it, and
  // keep the address bar in sync with the active tab (unless it was focused
  // for typing).
  useEffect(() => {
    const node = chromeRef.current;
    if (!node) return;
    const report = () => window.zena?.setContentBounds(node.getBoundingClientRect().height);
    report();
    const ro = new ResizeObserver(report);
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const active = state.tabs.find((t) => t.isActive);
    const input = document.activeElement;
    const typing = input instanceof HTMLInputElement;
    // Refresh address text when the active tab changes or its URL updates,
    // but never clobber what the user is typing.
    if (active && (!typing || lastActiveId.current !== active.id)) {
      setAddressDraft(active.url === 'about:blank' ? '' : active.url);
    }
    lastActiveId.current = state.activeTabId;
  }, [state]);

  const activeTab: BrowserTabState | undefined = state.tabs.find((t) => t.isActive);

  const actions = {
    newTab: useCallback((url?: string) => window.zena?.newTab(url), []),
    closeTab: useCallback((id: number) => window.zena?.closeTab(id), []),
    activateTab: useCallback((id: number) => window.zena?.activateTab(id), []),
    navigate: useCallback(
      (url: string) => {
        window.zena?.navigate(url);
      },
      []
    ),
    back: useCallback(() => window.zena?.back(), []),
    forward: useCallback(() => window.zena?.forward(), []),
    reload: useCallback(() => window.zena?.reload(), []),
    stop: useCallback(() => window.zena?.stop(), []),
    saveSettings: useCallback(async (patch: Partial<ZenaSettings>) => {
      const next = await window.zena?.saveSettings(patch);
      if (next) setSettings(next);
    }, []),
    probeBackend: useCallback(() => window.zena?.probeBackend() ?? Promise.resolve(false), []),
    openExternal: useCallback((url: string) => window.zena?.openExternal(url), []),
  };

  return { state, activeTab, settings, addressDraft, setAddressDraft, chromeRef, actions };
}

export type BrowserControllerApi = ReturnType<typeof useBrowser>;
