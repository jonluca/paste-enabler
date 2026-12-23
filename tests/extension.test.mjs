import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { checkMouse } from "./mouse.mjs"

const build = realpathSync(".output/chrome-mv3")
// Chrome uses the absolute path for the ID of an unpacked, keyless extension.
const id = createHash("sha256")
  .update(build, process.platform === "win32" ? "utf16le" : "utf8")
  .digest("hex")
  .slice(0, 32)
  .replace(/./g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)))
const url = "http://127.0.0.1/"
const style = "#paste-enabler-styles"
let context

before(async () => {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: ["--disable-extensions-except=" + build, "--load-extension=" + build]
  })
  context.setDefaultTimeout(5000)
})
after(() => context?.close())

async function fixture(t, body) {
  const page = await context.newPage()
  t.after(() => page.close())
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body })
  )
  await page.goto(url)
  await page.waitForSelector(style, { state: "attached" })
  return page
}

test("ordinary mouse, touch and drag handlers coexist with selection and right-click", async (t) => {
  const page = await context.newPage()
  t.after(() => page.close())
  await checkMouse(page)
})

test("unlock existing and dynamic fields while keeping useful autofill hints", async (t) => {
  const page = await fixture(
    t,
    `
    <input disabled readonly autocomplete="one-time-code">
    <input type="submit" disabled>
    <textarea disabled readonly spellcheck="false"></textarea>
  `
  )
  await page.evaluate(() => {
    const form = document.createElement("form")
    form.innerHTML =
      '<input disabled readonly autocomplete="off" draggable="false">'
    document.body.append(form)
  })
  await page.waitForFunction(
    () =>
      !document.querySelector(
        "[disabled], [readonly], [spellcheck=false], [autocomplete=off], [draggable=false]"
      )
  )
  assert.equal(
    await page.locator("input").first().getAttribute("autocomplete"),
    "one-time-code"
  )
  assert.equal(
    await page.locator("form input").getAttribute("autocomplete"),
    "on"
  )
  await page.locator("textarea").fill("editable")
})

test("native text drops are protected but file uploads reach the page", async (t) => {
  const page = await fixture(t, '<textarea ondrop="return false"></textarea>')
  const results = await page.locator("textarea").evaluate((field) => {
    const dataTransfer = new DataTransfer()
    const drop = () =>
      field.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer
        })
      )
    dataTransfer.setData("text/plain", "fixture")
    const text = drop()
    dataTransfer.items.add(new File(["fixture"], "fixture.txt"))
    const upload = drop()
    return { text, upload }
  })
  assert.deepEqual(results, { text: true, upload: false })
})

test("a conflicting observer backs off without freezing or disabling other fixes", async (t) => {
  const page = await fixture(t, "<input>")
  const result = await page.evaluate(async () => {
    const field = document.querySelector("input")
    let resets = 0
    const site = new MutationObserver(() => {
      // Cap the fixture itself so a regression fails instead of hanging Chrome.
      if (field.autocomplete === "on" && resets < 200) {
        resets++
        field.autocomplete = "off"
      }
    })
    site.observe(field, { attributes: true, attributeFilter: ["autocomplete"] })
    field.autocomplete = "off"
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    await delay(100)
    const atFirstTimer = resets
    field.disabled = true
    document.body.insertAdjacentHTML(
      "beforeend",
      "<textarea readonly></textarea>"
    )
    await delay(100)
    site.disconnect()
    return {
      atFirstTimer,
      resets,
      disabled: field.disabled,
      readOnly: document.querySelector("textarea").readOnly
    }
  })
  assert.ok(result.resets > 0 && result.resets < 10)
  assert.equal(result.resets, result.atFirstTimer)
  assert.equal(result.disabled, false)
  assert.equal(result.readOnly, false)
  // After the quiet period, a fresh restriction on the same field is handled.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 550)))
  await page.locator("input").evaluate((field) => (field.autocomplete = "off"))
  await page.waitForFunction(
    () => document.querySelector("input").autocomplete === "on"
  )
})

test("replacing a field on every unlock cannot restart retries forever", async (t) => {
  const page = await fixture(t, "<main></main>")
  const replacements = await page.evaluate(async () => {
    const form = document.querySelector("main")
    let count = 0
    const site = new MutationObserver(() => {
      if (form.firstChild.disabled || count >= 100) return
      count++
      form.innerHTML = "<input disabled>"
    })
    site.observe(form, {
      attributes: true,
      attributeFilter: ["disabled"],
      subtree: true
    })
    form.innerHTML = "<input disabled>"
    await new Promise((resolve) => setTimeout(resolve, 200))
    site.disconnect()
    document.body.insertAdjacentHTML(
      "beforeend",
      "<textarea disabled></textarea>"
    )
    return count
  })
  assert.ok(replacements > 0 && replacements < 10)
  await page.locator("textarea").fill("still editable")
})

test("paste wins over early window, inline and beforeinput blockers in frames and after toggles", async (t) => {
  const blocked = `<!doctype html><script>
    for (const type of ["paste", "copy", "cut", "keydown", "beforeinput"])
      window.addEventListener(type, event => event.preventDefault(), true)
  </script><input onpaste="return false">`
  const page = await fixture(t, blocked)
  await page.evaluate(async (html) => {
    const frame = document.createElement("iframe")
    frame.src = "http://127.0.0.1:8082/form"
    const srcdoc = document.createElement("iframe")
    srcdoc.srcdoc = html
    const loads = [frame, srcdoc].map(
      (element) =>
        new Promise((resolve) =>
          element.addEventListener("load", resolve, { once: true })
        )
    )
    document.body.append(frame, srcdoc)
    await Promise.all(loads)
  }, blocked)
  const frames = page.frames()
  assert.equal(frames.length, 3)
  const popup = await context.newPage()
  t.after(() => popup.close())
  await popup.goto("chrome-extension://" + id + "/popup.html")

  for (const state of ["initial", "Disable", "Enable"]) {
    if (state !== "initial")
      await popup.getByRole("button", { name: state, exact: true }).click()
    const active = state !== "Disable"
    for (const frame of frames) {
      await frame.waitForSelector(style, {
        state: active ? "attached" : "detached"
      })
      const results = await frame.locator("input").evaluate((field) => {
        const options = { bubbles: true, cancelable: true }
        const dispatch = (event) => field.dispatchEvent(event)
        const key = (modifiers) =>
          dispatch(new KeyboardEvent("keydown", { ...options, ...modifiers }))
        const input = (inputType) =>
          dispatch(new InputEvent("beforeinput", { ...options, inputType }))
        return {
          paste: dispatch(new ClipboardEvent("paste", options)),
          copy: dispatch(new ClipboardEvent("copy", options)),
          cut: dispatch(new ClipboardEvent("cut", options)),
          ctrlV: key({ key: "v", ctrlKey: true }),
          cmdV: key({ key: "v", metaKey: true }),
          shiftInsert: key({ key: "Insert", shiftKey: true }),
          pasteInput: input("insertFromPaste"),
          otherKey: key({ key: "b", ctrlKey: true }),
          typing: input("insertText")
        }
      })
      assert.deepEqual(
        results,
        {
          paste: active,
          copy: active,
          cut: active,
          ctrlV: active,
          cmdV: active,
          shiftInsert: active,
          pasteInput: active,
          otherKey: false,
          typing: false
        },
        state + " " + frame.url()
      )
    }
  }
})
