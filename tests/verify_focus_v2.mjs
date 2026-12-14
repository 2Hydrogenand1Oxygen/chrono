import puppeteer from 'puppeteer-core'
import assert from 'node:assert/strict'

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const targetUrl = process.env.CHRONO_URL || 'http://localhost:4173'

async function enterLocalMode(page) {
  await page.waitForFunction(() => {
    return !!document.querySelector('.nav-item') || Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('Continue in Local Mode'))
  }, { timeout: 10000 })

  const hasNav = await page.$('.nav-item')
  if (!hasNav) {
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Continue in Local Mode'))
      if (btn) btn.click()
    })
    await page.waitForSelector('.nav-item', { timeout: 10000 })
  }
}

async function navigateTo(page, navLabel) {
  await page.evaluate((label) => {
    const items = Array.from(document.querySelectorAll('.nav-item'))
    const target = items.find(el => el.textContent?.includes(label))
    if (target) target.click()
  }, navLabel)
  await new Promise(r => setTimeout(r, 350))
}

;(async () => {
  console.log(`🚀 Starting Focus Sessions V2 Puppeteer E2E Verification against ${targetUrl}...`)
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })

  const page = await browser.newPage()
  await page.setViewport({ width: 1280, height: 860 })
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  page.on('dialog', async dialog => {
    await dialog.accept()
  })

  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)

    // ── 0. Temporary Version Summary Popup ──────────────────────────────────
    console.log('▶ 0. Verifying temporary V2 version summary popup & dismissal...')
    await page.waitForSelector('.whats-new-popup', { timeout: 5000 })
    const whatsNewText = await page.evaluate(() => document.querySelector('.whats-new-popup')?.textContent?.trim())
    assert.ok(whatsNewText?.includes('Flexible Time Management'), 'Popup must summarize Flexible Time Management features')
    assert.ok(whatsNewText?.includes('Extend Time') && whatsNewText?.includes('Early Transitions'), 'Popup must list key new features')
    assert.ok(whatsNewText?.includes('Determine'), 'Popup primary dismiss button must read Determine')
    await page.click('.whats-new-gotit-btn')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(await page.$('.whats-new-popup'), null, 'Clicking Determine must dismiss version summary popup')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 250))
    assert.equal(await page.$('.whats-new-popup'), null, 'Dismissed version summary popup must remain hidden across refresh')
    console.log('  ✔ Temporary V2 version summary popup & persistence verified.')

    // ── 1. Settings -> Focus Sessions Verification ──────────────────────────
    console.log('▶ 1. Verifying Settings → Focus Sessions controls & persistence...')
    await navigateTo(page, 'Settings')

    const settingsTitle = await page.evaluate(() => document.querySelector('.focus-settings-header h2')?.textContent?.trim())
    assert.equal(settingsTitle, 'Flexible Time Management')

    // Click Custom threshold, test invalid input, then valid 5m preset
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.focus-threshold-segmented button'))
      const customBtn = btns.find(b => b.textContent?.trim() === 'Custom')
      if (customBtn) customBtn.click()
    })
    await new Promise(r => setTimeout(r, 150))

    await page.evaluate(() => {
      const inp = document.querySelector('input[aria-label="Custom extension threshold in minutes"]')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(inp, '0')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('.focus-threshold-apply')
    await new Promise(r => setTimeout(r, 150))
    const errText = await page.evaluate(() => document.querySelector('.focus-settings-panel .focus-inline-error')?.textContent)
    assert.ok(errText && errText.length > 0, 'Invalid 0m threshold must show validation error')

    // Select 5m preset for testing threshold visibility
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.focus-threshold-segmented button'))
      const b5 = btns.find(b => b.textContent?.trim() === '5m')
      if (b5) b5.click()
    })
    await new Promise(r => setTimeout(r, 150))

    // Configure Focus reminder = 2m, Break reminder = 1m, test Preview button
    const previewBtns = await page.$$('.focus-preview-btn')
    assert.equal(previewBtns.length, 2, 'Must have independent Focus and Break preview buttons')
    await previewBtns[0].click()
    await previewBtns[1].click()

    // Reload and verify persistence
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await navigateTo(page, 'Settings')
    const persistedThreshold = await page.evaluate(() => {
      const sel = document.querySelector('.focus-threshold-segmented button.selected')
      return sel?.textContent?.trim()
    })
    assert.equal(persistedThreshold, '5m', 'Threshold 5m must persist across reload')
    console.log('  ✔ Settings → Focus Sessions verified and persisted.')

    // ── 2. Threshold Visibility, Non-Shifting Layout & Double-Click Extension ──
    console.log('▶ 2. Verifying extension threshold visibility, 0px layout shift & double-click dedupe...')
    await navigateTo(page, 'Clock')
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.mode-switch button')).find(b => b.textContent?.includes('Focus Session'))
      if (btn) btn.click()
    })
    await new Promise(r => setTimeout(r, 250))

    // Configure 15m focus, 5m short break, 3 cycles
    await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.focus-config-item input'))
      const setVal = (inp, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(inp, val)
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        inp.dispatchEvent(new Event('change', { bubbles: true }))
      }
      setVal(inputs[0], '15')
      setVal(inputs[1], '5')
      setVal(inputs[3], '3')
    })
    await new Promise(r => setTimeout(r, 150))

    // Start Focus session
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Start focus session'))
      if (btn) btn.click()
    })
    await new Promise(r => setTimeout(r, 350))

    // Above threshold (15m > 5m): extension controls MUST be hidden
    const aboveThresholdDock = await page.$('.focus-extension-dock')
    assert.equal(aboveThresholdDock, null, 'Extension controls must be hidden above 5m threshold')

    const rectBefore = await page.evaluate(() => {
      window.scrollTo(0, 0)
      const card = document.querySelector('.unified-clock-card').getBoundingClientRect()
      const digits = document.querySelector('.unified-clock-display').getBoundingClientRect()
      return { cardTop: card.top + window.scrollY, cardHeight: card.height, digitsTop: digits.top + window.scrollY }
    })

    // Shift phaseStartedAt back by 11 minutes so 4m remain (<= 5m threshold) and reload
    await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      store.activeFocus.phaseStartedAt = Date.now() - 11 * 60 * 1000
      localStorage.setItem('chrono-v1', JSON.stringify(store))
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 550))

    const belowThresholdDock = await page.$('.focus-extension-dock')
    assert.ok(belowThresholdDock, 'Extension controls must appear once remaining <= 5m threshold')

    const rectAfter = await page.evaluate(() => {
      window.scrollTo(0, 0)
      const card = document.querySelector('.unified-clock-card').getBoundingClientRect()
      const digits = document.querySelector('.unified-clock-display').getBoundingClientRect()
      return { cardTop: card.top + window.scrollY, cardHeight: card.height, digitsTop: digits.top + window.scrollY }
    })
    assert.ok(Math.abs(rectAfter.cardHeight - rectBefore.cardHeight) <= 1, `Clock card height must not change (${rectBefore.cardHeight} -> ${rectAfter.cardHeight})`)
    assert.ok(Math.abs(rectAfter.cardTop - rectBefore.cardTop) <= 1, `Clock card must not shift vertically (${rectBefore.cardTop} -> ${rectAfter.cardTop})`)
    assert.ok(Math.abs(rectAfter.digitsTop - rectBefore.digitsTop) <= 1, `Clock digits must not shift vertically (${rectBefore.digitsTop} -> ${rectAfter.digitsTop})`)

    // Double-click +5m rapidly -> must record only ONE +5m extension
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.focus-ext-btn'))
      const plus5 = btns.find(b => b.textContent?.trim() === '+5m')
      if (plus5) {
        plus5.click()
        plus5.click()
      }
    })
    await new Promise(r => setTimeout(r, 300))

    const extHistoryLen = await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      return {
        len: store.activeFocus.extensionHistory.length,
        dur: store.activeFocus.phaseDuration,
      }
    })
    assert.equal(extHistoryLen.len, 1, 'Double-clicking +5m must record exactly 1 extension event')
    assert.equal(extHistoryLen.dur, 20 * 60, '15m + 5m = 20m (1200s)')
    assert.equal(await page.$('.focus-extension-dock'), null, 'Controls hide again when extended above threshold (9m > 5m)')
    console.log('  ✔ Threshold visibility, 0px layout shift & double-click dedupe verified.')

    // ── 3. Early Transition ("Take Break Now"), Refresh-Safe Allocation, Custom Ext & "End Break Now" ──
    console.log('▶ 3. Verifying Take Break Now, allocation persistence, custom validation & End Break Now...')
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.unified-controls button')).find(b => b.textContent?.includes('Take Break Now'))
      if (btn) btn.click()
    })
    await new Promise(r => setTimeout(r, 350))

    // Allocation modal must appear & break must be running immediately
    const modalVisible = await page.$('.allocation-modal')
    assert.ok(modalVisible, 'Allocation dialog must appear when Take Break Now is clicked with ask policy')
    const badgeInBreak = await page.evaluate(() => document.querySelector('.focus-phase-badge')?.textContent?.trim())
    assert.ok(badgeInBreak?.includes('SHORT BREAK'), `Break must start immediately, got ${badgeInBreak}`)

    // Refresh browser WHILE allocation modal is open -> modal MUST remain open!
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 550))
    assert.ok(await page.$('.allocation-modal'), 'Allocation modal must survive browser refresh')

    // Choose "Distribute across remaining focus sessions"
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.allocation-option-btn'))
      const dist = btns.find(b => b.textContent?.includes('Distribute across remaining focus sessions'))
      if (dist) dist.click()
    })
    await new Promise(r => setTimeout(r, 300))
    assert.equal(await page.$('.allocation-modal'), null, 'Modal closes after allocation choice')

    // Verify 5m break shows extension controls (5m <= 5m threshold); test Custom invalid & valid input
    assert.ok(await page.$('.focus-extension-dock'), 'Short break (5m) within 5m threshold shows extension controls')
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.focus-ext-btn'))
      const custom = btns.find(b => b.textContent?.trim() === 'Custom')
      if (custom) custom.click()
    })
    await new Promise(r => setTimeout(r, 150))

    await page.type('.focus-ext-custom-form input', '1.5')
    await page.click('.focus-ext-submit')
    await new Promise(r => setTimeout(r, 150))
    assert.ok(await page.$('.focus-ext-error'), 'Decimal custom extension must display validation error')

    await page.evaluate(() => {
      const inp = document.querySelector('.focus-ext-custom-form input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(inp, '3')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('.focus-ext-submit')
    await new Promise(r => setTimeout(r, 300))

    const breakAfterExt = await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      return store.activeFocus.phaseDuration
    })
    assert.equal(breakAfterExt, 8 * 60, '5m break + 3m custom = 8m')

    // Click End Break Now -> immediately transitions to Cycle 2 Focus with distributed bonus
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.unified-controls button')).find(b => b.textContent?.includes('End Break Now'))
      if (btn) btn.click()
    })
    await new Promise(r => setTimeout(r, 350))

    const cycle2State = await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      const badge = document.querySelector('.focus-phase-badge')?.textContent?.trim()
      const status = document.querySelector('.clock-status')?.textContent?.trim()
      return {
        badge,
        status,
        phaseDuration: store.activeFocus.phaseDuration,
      }
    })
    assert.ok(cycle2State.badge?.includes('FOCUS') && cycle2State.badge?.includes('CYCLE 2 OF 3'))
    assert.equal(cycle2State.status, 'FOCUS IN PROGRESS')
    assert.ok(cycle2State.phaseDuration > 15 * 60, 'Cycle 2 Focus received distributed unused time from Cycle 1')
    console.log('  ✔ Early transitions, allocation dialog persistence, custom validation & End Break Now verified.')

    // ── 4. Transition Reminder Toast & Refresh Deduplication ─────────────────
    console.log('▶ 4. Verifying transition reminder toast & no duplicate on refresh...')
    await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      // Set phaseStartedAt so ~1m 50s remains (inside 2m focus reminder offset)
      const remTarget = 110 // seconds
      const elapsedSec = store.activeFocus.phaseDuration - remTarget
      store.activeFocus.phaseStartedAt = Date.now() - elapsedSec * 1000
      store.activeFocus.phaseElapsed = 0
      localStorage.setItem('chrono-v1', JSON.stringify(store))
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await page.waitForSelector('.chrono-toast', { timeout: 5000 })
    const toastText = await page.evaluate(() => document.querySelector('.chrono-toast')?.textContent?.trim())
    assert.ok(toastText?.includes('Focus ending soon'), `Expected focus reminder toast, got: ${toastText}`)

    // Reload again -> already fired for this phaseId, must NOT replay toast!
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 800))
    assert.equal(await page.$('.chrono-toast'), null, 'Reminder toast must not replay after refresh')
    console.log('  ✔ Transition reminder toast & refresh deduplication verified.')

    // ── 5. Dark Theme & Mobile 390px Layout Check ───────────────────────────
    console.log('▶ 5. Verifying dark theme and 390px mobile responsiveness...')
    await page.click('.serene-theme-toggle')
    await page.setViewport({ width: 390, height: 844 })
    await new Promise(r => setTimeout(r, 350))

    // Put active focus inside threshold on mobile so extension dock renders
    await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      const elapsedSec = store.activeFocus.phaseDuration - 180
      store.activeFocus.phaseStartedAt = Date.now() - elapsedSec * 1000
      localStorage.setItem('chrono-v1', JSON.stringify(store))
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 550))

    const mobileClockOverflow = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      theme: document.documentElement.dataset.theme,
      hasDock: !!document.querySelector('.focus-extension-dock'),
    }))
    assert.equal(mobileClockOverflow.overflow, false, 'Mobile 390px Clock with extension dock must have zero horizontal overflow')
    assert.equal(mobileClockOverflow.hasDock, true, 'Extension dock must render on mobile')

    // Check Settings on mobile 390px
    await page.click('.mobile-nav-trigger')
    await new Promise(r => setTimeout(r, 250))
    await navigateTo(page, 'Settings')
    const mobileSettingsOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert.equal(mobileSettingsOverflow, false, 'Mobile 390px Settings must have zero horizontal overflow')

    // Clean up Focus session and verify Countdown Timer V2 Extensions (Section 6)
    await page.click('.mobile-nav-trigger')
    await new Promise(r => setTimeout(r, 250))
    await navigateTo(page, 'Clock')
    await page.evaluate(() => {
      const discardBtn = document.querySelector('.unified-controls button[title="Discard session"]')
      if (discardBtn) discardBtn.click()
    })
    await new Promise(r => setTimeout(r, 250))

    console.log('▶ 6. Verifying Countdown Timer extension controls, threshold, dedupe & history...')
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.mode-switch button')).find(b => b.textContent?.includes('Timer'))
      if (btn) btn.click()
    })
    await new Promise(r => setTimeout(r, 200))

    // Start 15m timer (Settings threshold is 5m from section 1 -> dock hidden initially)
    await page.evaluate(() => {
      const presets = Array.from(document.querySelectorAll('.duration-presets button'))
      const p15 = presets.find(b => b.textContent?.trim() === '15m')
      if (p15) p15.click()
    })
    await new Promise(r => setTimeout(r, 150))
    await page.click('.primary-btn.clock-start')
    await new Promise(r => setTimeout(r, 300))

    assert.equal(await page.$('.focus-extension-dock'), null, 'Timer extension controls must stay hidden above 5m threshold')

    // Shift timer startedAt back 12m so 3m remain (<= 5m threshold) and reload (verifies refresh recovery to Timer tab too)
    await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      store.active.startedAt = Date.now() - 12 * 60 * 1000
      localStorage.setItem('chrono-v1', JSON.stringify(store))
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 550))

    const timerDock = await page.$('.focus-extension-dock')
    assert.ok(timerDock, 'Timer extension controls must appear once remaining <= 5m threshold')
    const timerOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert.equal(timerOverflow, false, 'Mobile 390px Timer with extension dock must have zero horizontal overflow')

    // Double-click +5m quickly -> only ONE +5m extension (15m -> 20m, remaining ~8m > 5m so dock hides again)
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.focus-ext-btn'))
      const plus5 = btns.find(b => b.textContent?.trim() === '+5m')
      if (plus5) {
        plus5.click()
        plus5.click()
      }
    })
    await new Promise(r => setTimeout(r, 300))
    const timerAfter5m = await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      return {
        duration: store.active.duration,
        extLen: store.active.extensionHistory.length,
        hasToast: !!document.querySelector('.chrono-toast')?.textContent?.includes('Timer extended'),
      }
    })
    assert.equal(timerAfter5m.duration, 20 * 60, '15m Timer + 5m = 20m without double-click duplicate')
    assert.equal(timerAfter5m.extLen, 1, 'Double-click must record only 1 timer extension event')
    assert.equal(timerAfter5m.hasToast, true, 'Timer extension must show confirmation toast')
    assert.equal(await page.$('.focus-extension-dock'), null, 'Timer dock hides again when extended above 5m threshold')

    // Bring inside threshold again, verify pause disables extend, resume enables custom extend +2m, finish & verify History
    await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      store.active.startedAt = Date.now() - 17 * 60 * 1000
      localStorage.setItem('chrono-v1', JSON.stringify(store))
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await enterLocalMode(page)
    await new Promise(r => setTimeout(r, 550))

    // Pause -> extension buttons disabled
    await page.click('.primary-btn.clock-start')
    await new Promise(r => setTimeout(r, 150))
    const disabledWhilePaused = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.focus-ext-btn'))
      return btns.every(b => b.disabled)
    })
    assert.equal(disabledWhilePaused, true, 'Paused timer must disable extension buttons')

    // Resume -> test custom decimal rejection + valid custom +2m
    await page.click('.primary-btn.clock-start')
    await new Promise(r => setTimeout(r, 150))
    await page.evaluate(() => {
      const custom = Array.from(document.querySelectorAll('.focus-ext-btn')).find(b => b.textContent?.trim() === 'Custom')
      if (custom) custom.click()
    })
    await new Promise(r => setTimeout(r, 150))
    await page.type('.focus-ext-custom-form input', '2.5')
    await page.click('.focus-ext-submit')
    await new Promise(r => setTimeout(r, 150))
    assert.ok(await page.$('.focus-ext-error'), 'Decimal timer extension must show validation error')

    await page.evaluate(() => {
      const inp = document.querySelector('.focus-ext-custom-form input')
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(inp, '2')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await page.click('.focus-ext-submit')
    await new Promise(r => setTimeout(r, 300))

    const timerAfterCustom = await page.evaluate(() => {
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      return {
        duration: store.active.duration,
        extendedDuration: store.active.extendedDuration,
      }
    })
    assert.equal(timerAfterCustom.duration, 22 * 60, '20m + 2m custom = 22m')
    assert.equal(timerAfterCustom.extendedDuration, 7 * 60, '5m + 2m = 7m extended')

    // Finish timer and verify saved session has extended metadata
    await page.evaluate(() => {
      const finishBtn = Array.from(document.querySelectorAll('.unified-controls button')).find(b => b.textContent?.includes('Finish'))
      if (finishBtn) finishBtn.click()
    })
    await new Promise(r => setTimeout(r, 250))
    const savedExtMeta = await page.evaluate(() => {
      const keepBtn = Array.from(document.querySelectorAll('.modal button')).find(b => b.textContent?.includes('Keep uncategorized'))
      if (keepBtn) keepBtn.click()
      const store = JSON.parse(localStorage.getItem('chrono-v1'))
      return store.sessions[0]?.focusMetadata?.extendedDuration
    })
    assert.equal(savedExtMeta, 7 * 60, 'Completed Timer session preserves extendedDuration metadata')
    console.log('  ✔ Countdown Timer extension controls, threshold, dedupe & history verified.')

    // Verify Stopwatch unaffected
    await page.evaluate(() => {
      const swBtn = Array.from(document.querySelectorAll('.mode-switch button')).find(b => b.textContent?.includes('Stopwatch'))
      if (swBtn) swBtn.click()
    })
    await new Promise(r => setTimeout(r, 200))
    await page.click('.primary-btn.clock-start')
    await new Promise(r => setTimeout(r, 400))
    const swStatus = await page.evaluate(() => document.querySelector('.clock-status')?.textContent?.trim())
    assert.equal(swStatus, 'IN PROGRESS', 'Stopwatch must continue working normally')
    assert.equal(await page.$('.focus-extension-dock'), null, 'Stopwatch must never show extension dock')

    assert.equal(pageErrors.length, 0, `Unexpected browser errors: ${pageErrors.join('; ')}`)
    console.log('\n🎉 ALL FOCUS SESSIONS V2 E2E BROWSER VERIFICATIONS PASSED!')
  } finally {
    await browser.close()
  }
})()
