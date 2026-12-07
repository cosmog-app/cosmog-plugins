// Plugin side of the Cosmog plugin protocol v1 (cosmog docs/PLUGINS.md).
// The app keeps its own copy of these types; apiVersion keeps both sides honest.

export const API_VERSION = 1;
const DIRTY_RESEND_MS = 1_000;
const REQUEST_TIMEOUT_MS = 10_000;
// Host caps; checked here so an oversized copy never crosses postMessage.
const CLIPBOARD_TEXT_MAX = 10 * 1024 * 1024;
const CLIPBOARD_PNG_MAX = 32 * 1024 * 1024;
const PNG = "image/png";

export type Theme = "light" | "dark";
export type ToastKind = "info" | "success" | "error";

export interface DocLoad {
  name: string;
  mime: string;
  bytes: ArrayBuffer;
  readOnly: boolean;
}

type Bytes = ArrayBuffer | Uint8Array;

export interface Handlers {
  /** Show this document. Empty bytes mean a new, blank document. */
  onLoad(doc: DocLoad): void | Promise<void>;
  /** Return the current content. */
  onSerialize(): Bytes | Promise<Bytes>;
  /** Optional small PNG thumbnail. */
  onExportPreview?(): Bytes | Blob | Promise<Bytes | Blob>;
  onTheme?(mode: Theme): void;
  /** The host stored what the last onSerialize returned. Move the dirty baseline there and call setDirty. */
  onSaved?(): void;
}

export interface Options {
  /** Turn Ctrl/Cmd+S into a host save. Default true. */
  saveShortcut?: boolean;
  /**
   * Route navigator.clipboard and Ctrl/Cmd+C/X/V through the host (see installClipboardBridge).
   * Default true.
   */
  clipboardBridge?: boolean;
}

export interface ClipboardContent {
  text: string | null;
  png: Blob | null;
}

/** Host clipboard. Never rejects: an old host, a refusal or a timeout reads as empty and writes as a no-op. */
export interface ClipboardApi {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  read(): Promise<ClipboardContent>;
  write(data: { text?: string; png?: Blob | ArrayBuffer }): Promise<void>;
}

export interface Client {
  setDirty(dirty: boolean): void;
  requestSave(): void;
  toast(kind: ToastKind, text: string): void;
  clipboard: ClipboardApi;
}

type Msg = {
  cosmog: 1; id?: string; method?: string; params?: Record<string, unknown>;
  result?: unknown; error?: { code?: unknown; message?: unknown };
};

const send = (msg: Record<string, unknown>, transfer: Transferable[] = []) =>
  window.parent.postMessage({ cosmog: 1, ...msg }, "*", transfer);

// Copy into a fresh buffer we can transfer without detaching memory the editor still uses.
function toBuffer(b: Bytes): ArrayBuffer {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  return u.slice().buffer as ArrayBuffer;
}

export class HostError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

// Plugin -> host requests. Module level, not per connect(), because the clipboard bridge has to be
// installed before the editor's modules run, which is before connect() is called.
const pending = new Map<string, { resolve(v: unknown): void; reject(e: HostError): void; timer: number }>();
let lastRequestId = 0;
let listeningForReplies = false;

export function request<T = unknown>(method: string, params: Record<string, unknown> = {}, transfer: Transferable[] = []): Promise<T> {
  if (!listeningForReplies) {
    listeningForReplies = true;
    window.addEventListener("message", (e: MessageEvent) => {
      if (e.source !== window.parent) return;
      const m = e.data as Msg;
      // Replies carry no method; host requests are handled by connect().
      if (!m || m.cosmog !== 1 || typeof m.method === "string" || typeof m.id !== "string") return;
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new HostError(String(m.error.code ?? "host_error"), String(m.error.message ?? "")));
      else p.resolve(m.result);
    });
  }
  // Prefixed so they can never be mistaken for ids the host picks for its own requests.
  const id = `p${++lastRequestId}`;
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id);
      reject(new HostError("timeout", `${method} got no reply`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    send({ id, method, params }, transfer);
  });
}

// Clipboard bridge.
// The sandboxed frame is denied the Clipboard API, and copy/paste events only see what the webview
// lets through, so the host reads and writes the system clipboard for us (clipboard.read/write).

// false once a host answers unknown_method: it predates the clipboard methods, so stop asking it.
let hostClipboard = true;

function clipboardFailed(op: string, err: unknown) {
  if (err instanceof HostError && err.code === "unknown_method") hostClipboard = false;
  else console.warn(`cosmog: clipboard ${op} failed:`, err);
}

async function hostRead(): Promise<{ text: string | null; png: ArrayBuffer | null } | null> {
  if (!hostClipboard) return null;
  try {
    const r = await request<{ text?: unknown; png?: unknown } | null>("clipboard.read");
    return {
      text: typeof r?.text === "string" ? r.text : null,
      png: r?.png instanceof ArrayBuffer && r.png.byteLength > 0 ? r.png : null,
    };
  } catch (err) {
    clipboardFailed("read", err);
    return null;
  }
}

/** True when the host took it. `png` is transferred, so pass a buffer nothing else uses. */
async function hostWrite(text: string | undefined, png: ArrayBuffer | undefined): Promise<boolean> {
  if (!hostClipboard || (text === undefined && !png)) return false;
  const tooBig = text !== undefined && new Blob([text]).size > CLIPBOARD_TEXT_MAX ? "text over 10 MB"
    : png && png.byteLength > CLIPBOARD_PNG_MAX ? "image over 32 MB" : null;
  if (tooBig) {
    clipboardFailed("write", new Error(tooBig));
    return false;
  }
  const params: Record<string, unknown> = {};
  if (text !== undefined) params.text = text;
  if (png) params.png = png;
  // A write made while a copy/cut event is dispatching replaces what that event would forward.
  if (copying) copying.written = true;
  try {
    await request("clipboard.write", params, png ? [png] : []);
    return true;
  } catch (err) {
    clipboardFailed("write", err);
    return false;
  }
}

const clipboard: ClipboardApi = {
  async readText() {
    return (await hostRead())?.text ?? "";
  },
  async writeText(text) {
    await hostWrite(String(text), undefined);
  },
  async read() {
    const r = await hostRead();
    return { text: r?.text ?? null, png: r?.png ? new Blob([r.png], { type: PNG }) : null };
  },
  async write({ text, png }) {
    const buf = png instanceof Blob ? await png.arrayBuffer() : png ? toBuffer(png) : undefined;
    await hostWrite(text, buf);
  },
};

// Minimal stand-in for webviews without ClipboardItem; values may be promises, as in the real one.
class BridgeClipboardItem {
  readonly types: string[];
  readonly presentationStyle = "unspecified";
  constructor(private readonly data: Record<string, string | Blob | PromiseLike<string | Blob>>) {
    this.types = Object.keys(data);
  }
  async getType(type: string): Promise<Blob> {
    if (!(type in this.data)) throw new DOMException(`no ${type} in this item`, "NotFoundError");
    const v = await this.data[type];
    return typeof v === "string" ? new Blob([v], { type }) : v;
  }
  static supports(type: string) {
    return type === "text/plain" || type === PNG;
  }
}

// Native methods, tried only when the host has no clipboard methods (some webview may allow them).
async function nativeTry<T>(fn: (() => Promise<T>) | undefined): Promise<T | undefined> {
  try {
    return await fn?.();
  } catch {
    return undefined;
  }
}

function polyfillClipboardApi() {
  if (!("ClipboardItem" in window)) {
    Object.defineProperty(window, "ClipboardItem", { value: BridgeClipboardItem, configurable: true, writable: true });
  }
  const native = navigator.clipboard as Clipboard | undefined;
  const orig = native && {
    readText: native.readText?.bind(native),
    writeText: native.writeText?.bind(native),
    read: native.read?.bind(native),
    write: native.write?.bind(native),
  };
  const bridged = {
    async readText(): Promise<string> {
      const r = await hostRead();
      if (!r && !hostClipboard) return (await nativeTry(orig?.readText)) ?? "";
      return r?.text ?? "";
    },
    async writeText(text: string): Promise<void> {
      if (!(await hostWrite(String(text), undefined)) && !hostClipboard) await nativeTry(() => orig?.writeText?.(text) ?? Promise.resolve());
    },
    async read(): Promise<ClipboardItem[]> {
      const r = await hostRead();
      if (!r && !hostClipboard) return (await nativeTry(orig?.read)) ?? [];
      const data: Record<string, Blob> = {};
      if (r?.text != null) data["text/plain"] = new Blob([r.text], { type: "text/plain" });
      if (r?.png) data[PNG] = new Blob([r.png], { type: PNG });
      return Object.keys(data).length ? [new window.ClipboardItem(data)] : [];
    },
    async write(items: ClipboardItem[]): Promise<void> {
      // Mark the copy now: getType below awaits, and the event dispatch may end meanwhile.
      if (copying) copying.written = true;
      let text: string | undefined;
      let png: ArrayBuffer | undefined;
      for (const item of items) {
        if (text === undefined && item.types.includes("text/plain")) text = await (await item.getType("text/plain")).text();
        if (!png && item.types.includes(PNG)) png = await (await item.getType(PNG)).arrayBuffer();
      }
      if (!(await hostWrite(text, png)) && !hostClipboard) await nativeTry(() => orig?.write?.(items) ?? Promise.resolve());
    },
  };
  if (native) {
    // Own properties shadow Clipboard.prototype, so feature checks ("readText" in ...) still pass.
    for (const [k, fn] of Object.entries(bridged)) Object.defineProperty(native, k, { value: fn, configurable: true, writable: true });
  } else {
    Object.defineProperty(navigator, "clipboard", { value: bridged, configurable: true });
  }
}

// Copy/cut: the editor fills event.clipboardData (or calls navigator.clipboard, which the polyfill
// already sends). That data is only readable while the event dispatches, and editors such as
// Excalidraw stopPropagation, so no later listener sees it. Instead, setData/items.add are wrapped
// to record what is written during the dispatch, and a task queued from the capture listener (it
// runs after the whole dispatch) forwards it. When nothing was set and the default action runs, the
// webview copies the selection, so that text is captured up front (cut deletes it).
let copying: { event: ClipboardEvent; text?: string; png?: Blob; written: boolean } | null = null;

function selectedText(): string {
  const el = document.activeElement;
  if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && el.type !== "password") {
    try {
      if (el.selectionStart !== null && el.selectionEnd !== null) return el.value.slice(el.selectionStart, el.selectionEnd);
    } catch {
      // Input types without a selection API.
    }
  }
  return window.getSelection()?.toString() ?? "";
}

function recordClipboardWrites() {
  const setData = DataTransfer.prototype.setData;
  DataTransfer.prototype.setData = function (this: DataTransfer, format: string, data: string) {
    setData.call(this, format, data);
    const f = format.toLowerCase();
    if (copying && this === copying.event.clipboardData && (f === "text/plain" || f === "text")) copying.text = data;
  };
  const add = DataTransferItemList.prototype.add as (this: DataTransferItemList, ...a: unknown[]) => DataTransferItem | null;
  Object.defineProperty(DataTransferItemList.prototype, "add", {
    configurable: true,
    writable: true,
    value(this: DataTransferItemList, ...args: [string, string] | [File]) {
      // Forward exactly what was passed: an explicit undefined type would select the string overload.
      const r = add.apply(this, args);
      const [data, type] = args;
      // The list object is not reliably the same one on each access, so any add during the dispatch counts.
      if (copying && typeof data === "string" && type?.toLowerCase() === "text/plain") copying.text = data;
      if (copying && data instanceof File && data.type === PNG) copying.png = data;
      return r;
    },
  });
}

function onCopyOrCut(e: ClipboardEvent) {
  const state: NonNullable<typeof copying> = { event: e, written: false };
  const selection = selectedText();
  copying = state;
  window.setTimeout(async () => {
    if (copying === state) copying = null;
    if (state.written) return;
    if (state.text !== undefined || state.png) await hostWrite(state.text, state.png && (await state.png.arrayBuffer()));
    else if (!e.defaultPrevented && selection) await hostWrite(selection, undefined);
  }, 0);
}

// Layout-aware like the webview's own shortcuts; non-Latin layouts fall back to the physical key.
function isShortcut(e: KeyboardEvent, letter: string) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  return e.key.toLowerCase() === letter || (!/^[a-z]$/i.test(e.key) && e.code === `Key${letter.toUpperCase()}`);
}

function isTextField(el: Element | null): el is HTMLTextAreaElement | HTMLInputElement {
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && /^(text|search|url|tel|email|password|number)$/.test(el.type));
}

// A synthetic paste has no default action, so editable targets get the text inserted here.
function insertText(target: Element | Document, text: string) {
  const editable = target instanceof HTMLElement && target.isContentEditable;
  if (!isTextField(target as Element) && !editable) return;
  // execCommand keeps undo history and fires the input events editors listen for.
  if (document.execCommand("insertText", false, text)) return;
  if (!isTextField(target as Element)) return;
  const el = target as HTMLTextAreaElement | HTMLInputElement;
  try {
    el.setRangeText(text, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, "end");
  } catch {
    el.value += text;
  }
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: text }));
}

// Ctrl/Cmd+V: keep the webview's (denied) paste from running, read the host clipboard, and dispatch
// the paste event it would have sent, which is what editors read clipboardData from.
let pasteWaiting = false;
let nativePasteSeen = false;

async function pasteFromHost() {
  pasteWaiting = true;
  nativePasteSeen = false;
  const r = await hostRead();
  pasteWaiting = false;
  // Some webview pasted despite preventDefault on the key; one paste is enough.
  if (nativePasteSeen || !r || (r.text === null && !r.png)) return;
  const dt = new DataTransfer();
  if (r.text !== null) dt.setData("text/plain", r.text);
  if (r.png) dt.items.add(new File([r.png], "clipboard.png", { type: PNG }));
  const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
  // Engines that ignore the clipboardData init member leave it null.
  if (!ev.clipboardData) Object.defineProperty(ev, "clipboardData", { value: dt });
  const target = document.activeElement ?? document;
  if (target.dispatchEvent(ev) && r.text !== null) insertText(target, r.text);
}

let bridgeInstalled = false;

/**
 * Makes the web Clipboard API and Ctrl/Cmd+C/X/V work in the sandbox by going through the host.
 * connect() calls it (unless clipboardBridge is false), but editors that feature-detect
 * navigator.clipboard while their modules load need it earlier: call it from a module imported
 * before the editor. Safe to call more than once.
 */
export function installClipboardBridge() {
  if (bridgeInstalled) return;
  bridgeInstalled = true;
  polyfillClipboardApi();
  recordClipboardWrites();
  document.addEventListener("copy", onCopyOrCut, true);
  document.addEventListener("cut", onCopyOrCut, true);
  window.addEventListener("paste", (e) => {
    if (e.isTrusted && pasteWaiting) nativePasteSeen = true;
  }, true);
  // Capture phase, no stopPropagation: the editor still sees the key (Excalidraw notes Shift for plain paste).
  window.addEventListener("keydown", (e) => {
    if (!e.isTrusted || !hostClipboard || !isShortcut(e, "v")) return;
    e.preventDefault();
    void pasteFromHost();
  }, true);
}

export function connect(h: Handlers, opts: Options = {}): Client {
  if (opts.clipboardBridge !== false) installClipboardBridge();
  let dirty: boolean | null = null;
  let lastDirtySent = 0;

  const reply = (id: string | undefined, result: unknown, transfer: Transferable[] = []) => {
    if (id) send({ id, result }, transfer);
  };

  const methods: Record<string, (p: Record<string, unknown>, id?: string) => Promise<void>> = {
    "doc.load": async (p, id) => {
      // A blank document here would be saved over the real file.
      if (!(p.bytes instanceof ArrayBuffer)) throw Object.assign(new Error("doc.load without bytes"), { code: "bad_request" });
      const bytes = p.bytes;
      await h.onLoad({ name: String(p.name ?? ""), mime: String(p.mime ?? ""), bytes, readOnly: p.readOnly === true });
      dirty = false;
      reply(id, null);
    },
    "doc.serialize": async (_p, id) => {
      const buf = toBuffer(await h.onSerialize());
      reply(id, { bytes: buf }, [buf]);
    },
    "doc.exportPreview": async (_p, id) => {
      if (!h.onExportPreview) throw Object.assign(new Error("not supported"), { code: "unsupported" });
      const out = await h.onExportPreview();
      const buf = out instanceof Blob ? await out.arrayBuffer() : toBuffer(out);
      reply(id, { png: buf }, [buf]);
    },
    "doc.saved": async () => {
      // Forget the cached flag so the next setDirty always reaches the host.
      dirty = null;
      h.onSaved?.();
    },
    "ui.theme": async (p) => {
      if (p.mode === "light" || p.mode === "dark") h.onTheme?.(p.mode);
    },
    // Pinch the host caught before the webview zoomed the page (Linux). Replayed as Ctrl+wheel,
    // which is what browsers send for a trackpad pinch and what canvas editors zoom on.
    "ui.pinch": async (p) => {
      const x = Number(p.x), y = Number(p.y), deltaY = Number(p.deltaY);
      if (![x, y, deltaY].every(Number.isFinite)) return;
      const target = document.elementFromPoint(x, y) ?? document.body;
      target.dispatchEvent(new WheelEvent("wheel", {
        ctrlKey: true, deltaY, deltaMode: 0, clientX: x, clientY: y, bubbles: true, cancelable: true,
      }));
    },
  };

  window.addEventListener("message", async (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    const m = e.data as Msg;
    if (!m || m.cosmog !== 1 || typeof m.method !== "string") return;
    const fn = methods[m.method];
    if (!fn) {
      if (m.id) send({ id: m.id, error: { code: "unknown_method", message: m.method } });
      return;
    }
    try {
      await fn(m.params ?? {}, m.id);
    } catch (err) {
      const code = (err as { code?: string }).code ?? "plugin_error";
      if (m.id) send({ id: m.id, error: { code, message: String((err as Error)?.message ?? err) } });
    }
  });

  if (opts.saveShortcut !== false) {
    // Capture phase so the editor never sees it; keys inside the iframe never reach the host.
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code === "KeyS") {
        e.preventDefault();
        e.stopImmediatePropagation();
        send({ method: "shell.save" });
      }
    }, true);
  }

  send({ method: "ready", params: { apiVersion: API_VERSION } });

  return {
    setDirty(d) {
      // Repeat the current state at most once a second, so a host that lost track
      // (missed event, reload) is corrected by the next edit instead of never.
      const now = Date.now();
      if (d === dirty && now - lastDirtySent < DIRTY_RESEND_MS) return;
      dirty = d;
      lastDirtySent = now;
      send({ method: "doc.dirty", params: { dirty: d } });
    },
    requestSave() {
      send({ method: "shell.save" });
    },
    toast(kind, text) {
      send({ method: "ui.toast", params: { kind, text } });
    },
    clipboard,
  };
}
