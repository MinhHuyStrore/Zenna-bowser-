// ZenaBrowser — adapter for Zena's own Electron browser. It is a thin,
// explicit boundary so BrowserManager can treat the built-in engine and Cốc Cốc
// the same way. All real work stays in the existing controller/services.
'use strict';

class ZenaBrowser {
  /**
   * @param {import('../../src/main/controllers/browser.controller').BrowserController} controller
   */
  constructor(controller) {
    this.controller = controller;
    this.name = 'zena';
  }

  /** No launch work: the Electron window/tabs are already owned by the app. */
  async start() {
    return { engine: 'zena', started: true };
  }

  /** Open a URL in a new Zena tab. */
  async openUrl(url) {
    this.controller.openTab(url);
    return { engine: 'zena', url };
  }

  /** Nothing to tear down — the app owns the window lifetime. */
  async stop() {
    return { engine: 'zena', stopped: true };
  }

  status() {
    return { engine: 'zena', label: 'Zena (Electron)' };
  }
}

module.exports = { ZenaBrowser };
