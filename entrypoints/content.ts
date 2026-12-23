const PROTECTED_EVENTS = [
  "paste",
  "copy",
  "cut",
  "selectstart",
  "contextmenu"
] as const

function isTextTarget(event: Event): boolean {
  const target = event.composedPath()[0]
  return (
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement &&
      /^(text|search|email|url|tel|password|number)$/.test(target.type)) ||
    (target instanceof HTMLElement && target.isContentEditable)
  )
}

function protectInteractions(signal: AbortSignal, enabled: () => boolean) {
  // Register before the page's window listeners, even while storage is loading.
  // Stop cancellation by the page without preventing native browser actions.
  const options = { capture: true, signal }
  const protect = (event: Event) => {
    if (enabled()) event.stopImmediatePropagation()
  }
  for (const name of PROTECTED_EVENTS)
    window.addEventListener(name, protect, options)

  window.addEventListener(
    "keydown",
    (event) => {
      if (!enabled() || event.altKey || event.isComposing) return
      if (
        !(event.ctrlKey || event.metaKey || event.shiftKey) ||
        !isTextTarget(event)
      )
        return
      const paste =
        ((event.ctrlKey || event.metaKey) &&
          (event.key === "v" || event.key === "V")) ||
        (event.shiftKey && event.key === "Insert")
      if (paste) event.stopImmediatePropagation()
    },
    options
  )
  window.addEventListener(
    "beforeinput",
    (event) => {
      if (
        event.inputType === "insertFromPaste" ||
        event.inputType === "insertFromPasteAsQuotation" ||
        (event.inputType === "insertFromDrop" && isTextTarget(event))
      )
        protect(event)
    },
    options
  )
  window.addEventListener(
    "drop",
    (event) => {
      // Leave file uploads and application drag-and-drop to the page.
      if (
        isTextTarget(event) &&
        event.dataTransfer?.types.includes("text/plain") &&
        !event.dataTransfer.types.includes("Files")
      )
        protect(event)
    },
    options
  )
}

const CANDIDATES =
  'input, textarea, [autocomplete="off" i], [draggable="false" i]'
const MAX_WRITES = 3
const MAX_REACTION_DEPTH = 5
const CONFLICT_WINDOW_MS = 500

function enableFeatures() {
  // A page may immediately undo a change in its own MutationObserver. Bound
  // retries independently so one contested attribute can't disable other fixes.
  const writes = new WeakMap<
    Element,
    Map<string, { start: number; count: number }>
  >()
  function update(element: Element, name: string, value: string | null) {
    if (element.getAttribute(name) === value) return
    let history = writes.get(element)
    if (!history) {
      history = new Map()
      writes.set(element, history)
    }
    const now = performance.now()
    let record = history.get(name)
    if (!record || now - record.start >= CONFLICT_WINDOW_MS) {
      record = { start: now, count: 0 }
      history.set(name, record)
    }
    if (record.count >= MAX_WRITES) return
    record.count++
    if (value === null) element.removeAttribute(name)
    else element.setAttribute(name, value)
  }

  function apply(element: Element) {
    if (element.getAttribute("autocomplete")?.toLowerCase() === "off")
      update(element, "autocomplete", "on")
    if (element.getAttribute("draggable")?.toLowerCase() === "false")
      update(element, "draggable", "auto")
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement
    ) {
      update(element, "spellcheck", "true")
      update(element, "readonly", null)
      update(element, "disabled", null)
    }
  }

  let style: HTMLStyleElement | undefined
  const pending = new Set<Element>()
  let timer: number | undefined
  let reactionDepth = 0
  function flush(depth = 0) {
    timer = undefined
    // A site may replace a modified field with a fresh node every time. Carry
    // the depth through observer callbacks in this task, but start fresh for
    // independent page updates in later tasks.
    reactionDepth = depth + 1
    window.setTimeout(() => {
      reactionDepth = 0
    }, 0)
    // Install once, even on pages that remove injected styles.
    if (!style && document.documentElement) {
      style = document.createElement("style")
      style.id = "paste-enabler-styles"
      style.textContent =
        '*:not([draggable="true" i], [draggable="true" i] *) { user-select: text !important; -webkit-user-select: text !important; }'
      ;(document.head ?? document.documentElement).append(style)
    }
    for (const element of pending) {
      if (element.isConnected) apply(element)
    }
    pending.clear()
  }

  // Yield between batches, even if a site replaces the entire node on a write.
  const observer = new MutationObserver((mutations) => {
    if (reactionDepth >= MAX_REACTION_DEPTH) return
    for (const mutation of mutations) {
      if (mutation.type === "attributes" && mutation.target instanceof Element)
        pending.add(mutation.target)
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element) || !node.isConnected) continue
        if (node.matches(CANDIDATES)) pending.add(node)
        for (const child of node.querySelectorAll(CANDIDATES))
          pending.add(child)
      }
    }
    if (timer === undefined && (pending.size || !style)) {
      const depth = reactionDepth
      timer = window.setTimeout(() => flush(depth), 0)
    }
  })
  observer.observe(document, {
    attributes: true,
    attributeFilter: [
      "autocomplete",
      "disabled",
      "draggable",
      "readonly",
      "spellcheck"
    ],
    childList: true,
    subtree: true
  })
  for (const element of document.querySelectorAll(CANDIDATES))
    pending.add(element)
  flush()

  return () => {
    window.clearTimeout(timer)
    observer.disconnect()
    style?.remove()
  }
}

export default defineContentScript({
  matches: ["<all_urls>"],
  runAt: "document_start",
  allFrames: true,
  matchAboutBlank: true,
  matchOriginAsFallback: { chrome: true, edge: true },
  main(ctx) {
    let disable: (() => void) | undefined
    protectInteractions(ctx.signal, () => !!disable)

    let revision = 0
    const sync = async () => {
      const current = ++revision
      const { disabled = false } = await browser.storage.local.get("disabled")
      if (current !== revision || ctx.isInvalid) return
      if (disabled) {
        disable?.()
        disable = undefined
      } else {
        disable ??= enableFeatures()
      }
    }

    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.disabled) void sync()
    })
    browser.runtime.onMessage.addListener((message) => {
      if (message?.type === "paste-enabler:sync") void sync()
    })
    ctx.onInvalidated(() => disable?.())
    void sync()
  }
})
