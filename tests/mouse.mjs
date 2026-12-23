import assert from "node:assert/strict"

export async function checkMouse(page) {
  const url = "http://127.0.0.1/mouse"
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        <style>
          div { width: 120px; line-height: 48px; text-align: center }
          span { user-select: none; font: 24px monospace }
        </style>
        <button>Widget</button>
        <div draggable="true">Move me</div>
        <div id="target" ondragover="event.preventDefault()"
             ondrop="this.textContent = event.dataTransfer.getData('text/plain')">Drop here</div>
        <span onselectstart="return false">Example text</span>
        <script>
          window.received = []
          const button = document.querySelector("button")
          for (const type of ["mousedown", "wheel", "touchstart", "touchend"]) {
            button.addEventListener(type, () => received.push(type))
          }
          document.querySelector("[draggable]").addEventListener("dragstart", e => {
            e.dataTransfer.setData("text/plain", "Moved")
          })
          document.addEventListener("contextmenu", e => e.preventDefault())
        </script>`
    })
  )
  await page.goto(url)
  await page.waitForSelector("#paste-enabler-styles", { state: "attached" })

  const widget = page.locator("button")
  await widget.click()
  await page.mouse.wheel(0, 120)
  await page.waitForFunction(() => window.received.includes("wheel"), null, {
    timeout: 2000
  })
  await widget.dispatchEvent("touchstart")
  await widget.dispatchEvent("touchend")
  assert.deepEqual(await page.evaluate(() => window.received), [
    "mousedown",
    "wheel",
    "touchstart",
    "touchend"
  ])

  const target = page.locator("#target")
  await page.locator("[draggable=true]").dragTo(target, { timeout: 2000 })
  assert.equal(await target.textContent(), "Moved")

  const text = page.locator("span")
  const { x, y, width, height } = await text.boundingBox()
  await page.mouse.move(x + 1, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + width - 1, y + height / 2, { steps: 10 })
  await page.mouse.up()
  assert.equal(
    await page.evaluate(() => getSelection().toString()),
    "Example text"
  )
  const allowed = await text.evaluate((element) =>
    element.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    )
  )
  assert.ok(allowed)
}
