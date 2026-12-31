// ============================================================================
// document-windows.ts — document-style multi-window lifecycle
//
// DownDraft's primary window is process-special: closing it is the normal
// application-exit path and the host boot blocks on it. Document-centric
// desktop apps need the opposite shape — every visible document window can
// come and go independently, and the process exits when the LAST document
// closes. This manager provides that shape without changing the primary
// window contract underneath existing single-window apps:
//
//   1. boot with the primary hidden + skipTaskbar (a lifecycle anchor);
//   2. open every user-visible document through DocumentWindowManager;
//   3. each document is a secondary window with independent close vetoes;
//   4. the last accepted close requests the normal primary quit path.
//
// Rendering remains app-owned — each returned AppWindow exposes its own
// surface, and a document renderer can attach to it independently.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { AppWindow, type AppWindowOptions, type CloseRequestHandler } from "./app-window";

const log = createLogger("info");

export interface DocumentWindowOptions extends AppWindowOptions {
  /** Per-document close veto/confirmation. Resolve true to accept the close,
   *  false to keep the document mapped. Throwing vetoes. */
  onCloseRequest?: CloseRequestHandler;
}

export interface DocumentWindowManagerOptions {
  /** Quit the process after the final document window closes. Default true
   *  (Windows/Linux-style document apps). Set false for apps that keep a
   *  tray/background presence alive with no documents open. */
  quitOnLastWindow?: boolean;
  /** Hide the primary-window anchor when the manager is constructed. The
   *  polished boot path should also create it hidden to avoid a first-frame
   *  flash; this is the safety net for direct/low-level hosts. Default true. */
  hidePrimaryAnchor?: boolean;
  /** Test/advanced injection point. Defaults to AppWindow.create. */
  createWindow?: (opts: AppWindowOptions) => AppWindow;
  /** Test/advanced injection point. Defaults to the primary window's normal
   *  process-quit request. */
  requestQuit?: () => void;
}

interface DocumentEntry {
  win: AppWindow;
  onCloseRequest?: CloseRequestHandler;
}

/**
 * Owns the close lifecycle for a set of document windows. The manager does
 * not adopt the primary window: it is deliberately the hidden process anchor.
 * All managed windows must therefore come from open()/adopt() as secondaries.
 */
export class DocumentWindowManager {
  private readonly quitOnLastWindow: boolean;
  private readonly createWindow: (opts: AppWindowOptions) => AppWindow;
  private readonly requestQuit: () => void;
  private readonly documents = new Map<number, DocumentEntry>();
  private readonly closeInFlight = new Set<number>();
  private readonly lastWindowClosedHandlers = new Set<() => void>();
  private readonly windowClosedHandlers = new Set<(win: AppWindow) => void>();
  private readonly hidePrimaryAnchor: boolean;
  private primaryAnchorHidden = false;
  private quitRequested = false;

  constructor(opts: DocumentWindowManagerOptions = {}) {
    this.quitOnLastWindow = opts.quitOnLastWindow ?? true;
    this.createWindow = opts.createWindow ?? ((o) => AppWindow.create(o));
    this.requestQuit = opts.requestQuit ?? (() => {
      const primary = AppWindow.primary();
      if (primary) primary.native.requestQuit();
      else AppWindow.list()[0]?.native.requestQuit();
    });
    this.hidePrimaryAnchor = opts.hidePrimaryAnchor !== false;
    this.hideAnchor();
  }

  private hideAnchor(): void {
    if (!this.hidePrimaryAnchor || this.primaryAnchorHidden) return;
    try {
      const primary = AppWindow.primary();
      if (!primary) return; // module-scope construction can predate host boot
      primary.setVisible(false);
      this.primaryAnchorHidden = true;
    } catch { /* direct hosts may not have a primary yet */ }
  }

  /** Live managed document windows, in creation order. */
  list(): AppWindow[] {
    return [...this.documents.values()].map((d) => d.win).filter((w) => !w.closed);
  }

  get count(): number {
    return this.list().length;
  }

  /** Open a new document window and bring it under the manager's lifecycle. */
  open(opts: DocumentWindowOptions): AppWindow {
    this.hideAnchor();
    const { onCloseRequest, ...windowOpts } = opts;
    const win = this.createWindow(windowOpts);
    this.adopt(win, onCloseRequest);
    return win;
  }

  /**
   * Adopt an already-created secondary window. Throws for the primary: using
   * it as a document would reintroduce the process-close coupling this type
   * exists to avoid.
   */
  adopt(win: AppWindow, onCloseRequest?: CloseRequestHandler): AppWindow {
    this.hideAnchor();
    if (win.isPrimary) {
      throw new Error("DocumentWindowManager windows must be secondary windows; boot the primary hidden as a lifecycle anchor");
    }
    if (this.documents.has(win.id)) return win;

    const entry: DocumentEntry = { win, onCloseRequest };
    this.documents.set(win.id, entry);

    // The native close intercept keeps the OS from hiding/destroying the
    // window before the async document veto settles. This listener always
    // preventDefaults; acceptance calls win.close() explicitly below.
    win.native.setCloseIntercept(true);
    win.native.addEventListener("closerequest", (e: { preventDefault(): void }) => {
      e.preventDefault();
      if (this.closeInFlight.has(win.id) || win.closed) return;
      this.closeInFlight.add(win.id);
      void Promise.resolve(onCloseRequest?.(win) ?? true).then(
        (ok) => {
          this.closeInFlight.delete(win.id);
          if (ok && !win.closed) win.close();
        },
        (err) => {
          this.closeInFlight.delete(win.id);
          log.warn("document-windows", `close handler for window ${win.id} failed; close vetoed: ${err}`);
        },
      );
    });

    // Programmatic and unvetoed closes both pass through this event. Counting
    // here rather than in the acceptance path means direct win.close() calls
    // observe the same last-document lifecycle.
    win.native.addEventListener("close", () => this.documentClosed(win));
    return win;
  }

  /** Focus/unminimize the most recently opened live document — the common
   *  single-instance deep-link response for document apps. */
  focusLatest(): boolean {
    const win = this.list().at(-1);
    if (!win) return false;
    try { win.restore(); } catch { /* best-effort */ }
    try { win.setVisible(true); } catch { /* best-effort */ }
    try { win.focus(); } catch { /* WM may refuse */ }
    return true;
  }

  /** Ask one document to close through its normal veto/confirmation path. */
  requestClose(win: AppWindow): void {
    if (!this.documents.has(win.id) || win.closed) return;
    win.native.requestClose();
  }

  /** Ask every open document to close. Each may independently veto. */
  requestCloseAll(): void {
    for (const win of this.list()) this.requestClose(win);
  }

  /** Subscribe to individual document close completions. */
  onWindowClosed(cb: (win: AppWindow) => void): () => void {
    this.windowClosedHandlers.add(cb);
    return () => this.windowClosedHandlers.delete(cb);
  }

  /** Subscribe when the document set becomes empty. With the default
   *  quitOnLastWindow this fires immediately before the process quit request. */
  onLastWindowClosed(cb: () => void): () => void {
    this.lastWindowClosedHandlers.add(cb);
    return () => this.lastWindowClosedHandlers.delete(cb);
  }

  private documentClosed(win: AppWindow): void {
    if (!this.documents.delete(win.id)) return;
    this.closeInFlight.delete(win.id);
    this.windowClosedHandlers.forEach((cb) => {
      try { cb(win); } catch (e) { log.warn("document-windows", `windowClosed handler error: ${e}`); }
    });
    if (this.documents.size > 0) return;
    this.lastWindowClosedHandlers.forEach((cb) => {
      try { cb(); } catch (e) { log.warn("document-windows", `lastWindowClosed handler error: ${e}`); }
    });
    if (this.quitOnLastWindow && !this.quitRequested) {
      this.quitRequested = true;
      try { this.requestQuit(); } catch (e) {
        this.quitRequested = false;
        log.warn("document-windows", `last-window quit request failed: ${e}`);
      }
    }
  }
}
