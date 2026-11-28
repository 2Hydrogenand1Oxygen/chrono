import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const targetUrl = process.env.CHRONO_URL || 'http://localhost:5173';

(async () => {
  console.log('🚀 Starting end-to-end Puppeteer verification for Mini Clock (Focus Session, Timer & Stopwatch)...');
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: false,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });

  page.on('console', msg => console.log('BROWSER LOG:', msg.text()));
  page.on('pageerror', err => console.log('BROWSER ERROR:', err.message));

  try {
    await page.goto(targetUrl, { waitUntil: 'networkidle0' });

    // Bypass login screen into Local Mode if shown
    await page.waitForFunction(() => {
      return !!document.querySelector('.nav-item') || Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('Continue in Local Mode'));
    }, { timeout: 10000 });

    const hasNav = await page.$('.nav-item');
    if (!hasNav) {
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Continue in Local Mode'));
        if (btn) btn.click();
      });
      await page.waitForSelector('.nav-item', { timeout: 10000 });
    }

    const readPipState = async () => {
      return page.evaluate(() => {
        const w = window.documentPictureInPicture?.window;
        if (!w || w.closed) return null;
        const btns = Array.from(w.document.querySelectorAll('.pip-action-btn'))
          .filter(el => !el.hidden)
          .map(el => el.textContent?.trim());
        return {
          label: w.document.querySelector('.label')?.textContent?.trim(),
          time: w.document.querySelector('.time')?.textContent?.trim(),
          status: w.document.querySelector('.status')?.textContent?.trim(),
          buttons: btns,
          title: w.document.title,
          theme: w.document.body.dataset.theme,
          tone: w.document.body.dataset.tone,
        };
      });
    };

    const clickPipButton = async (index = 0) => {
      const clicked = await page.evaluate((idx) => {
        const w = window.documentPictureInPicture?.window;
        if (!w || w.closed) return false;
        const btns = Array.from(w.document.querySelectorAll('.pip-action-btn')).filter(el => !el.hidden);
        if (!btns[idx]) return false;
        btns[idx].click();
        return true;
      }, index);
      assert.ok(clicked, `Expected visible PiP button at index ${index}`);
    };

    // 1. Switch to Focus Session tab & select Extended Focus (90m -> HH:MM:SS)
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.mode-switch button')).find(b => b.textContent?.includes('Focus Session'));
      if (btn) btn.click();
    });
    await new Promise(r => setTimeout(r, 250));

    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.focus-presets-bar button')).find(b => b.textContent?.includes('Extended Focus'));
      if (btn) btn.click();
    });
    await new Promise(r => setTimeout(r, 200));

    // Start Focus Session
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Start focus session'));
      if (btn) btn.click();
    });
    await new Promise(r => setTimeout(r, 400));

    // Open Mini clock via real click (user gesture)
    await page.click('.embedded-pip-btn');
    await page.waitForFunction(() => !!window.documentPictureInPicture?.window, { timeout: 5000 });
    await new Promise(r => setTimeout(r, 400));

    const pipState1 = await readPipState();
    console.log('Focus Mini window #1:', pipState1);
    assert.ok(pipState1, 'Mini clock PiP window must open');
    assert.equal(pipState1.label, 'FOCUS · CYCLE 1/2');
    assert.ok(pipState1.time?.startsWith('01:29:'), `Expected live 01:29:xx in mini window, got ${pipState1.time}`);
    assert.equal(pipState1.status, 'FOCUS IN PROGRESS');
    assert.deepEqual(pipState1.buttons, ['Pause']);

    // Wait 1.5s and verify live countdown
    await new Promise(r => setTimeout(r, 1500));
    const pipState2 = await readPipState();
    console.log('Focus Mini window #2 (after 1.5s):', pipState2);
    assert.notEqual(pipState2.time, pipState1.time, `Mini window timer must count down (${pipState1.time} -> ${pipState2.time})`);

    // Pause directly from Mini window
    await clickPipButton(0);
    await new Promise(r => setTimeout(r, 400));
    const pausedPip = await readPipState();
    const pausedMain = await page.evaluate(() => document.querySelector('.clock-status')?.textContent?.trim());
    console.log('After Pause in Mini window:', pausedPip, 'Main:', pausedMain);
    assert.equal(pausedPip.status, 'PAUSED');
    assert.equal(pausedPip.tone, 'paused');
    assert.deepEqual(pausedPip.buttons, ['Resume']);
    assert.equal(pausedMain, 'PAUSED');

    // Verify frozen time while paused
    await new Promise(r => setTimeout(r, 1200));
    const pausedLater = await readPipState();
    assert.equal(pausedLater.time, pausedPip.time, 'Paused mini window time must stay frozen');

    // Resume directly from Mini window
    await clickPipButton(0);
    await new Promise(r => setTimeout(r, 400));
    const resumedPip = await readPipState();
    console.log('After Resume in Mini window:', resumedPip);
    assert.equal(resumedPip.status, 'FOCUS IN PROGRESS');
    assert.deepEqual(resumedPip.buttons, ['Pause']);

    // Toggle Dark Theme and verify PiP window updates live without reopening
    await page.click('.serene-theme-toggle');
    await new Promise(r => setTimeout(r, 300));
    const darkPip = await readPipState();
    console.log('Dark theme in open Mini window:', darkPip?.theme);
    assert.equal(darkPip?.theme, 'dark', 'Mini window must dynamically sync theme changes');

    // Switch back to light theme
    await page.click('.serene-theme-toggle');
    await new Promise(r => setTimeout(r, 200));

    // Discard focus session -> Mini window must reflect idle Focus setup instead of stale running state
    await page.evaluate(() => {
      const discardBtn = document.querySelector('.unified-controls button[title="Discard session"]');
      if (discardBtn) discardBtn.click();
    });
    await new Promise(r => setTimeout(r, 300));
    const idleFocusPip = await readPipState();
    console.log('Idle Focus Mini window:', idleFocusPip);
    assert.equal(idleFocusPip?.label, 'FOCUS · 2 CYCLES');
    assert.equal(idleFocusPip?.time, '01:30:00');
    assert.equal(idleFocusPip?.status, 'READY TO FOCUS');

    // Switch to Stopwatch and start from Mini window
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.mode-switch button')).find(b => b.textContent?.includes('Stopwatch'));
      if (btn) btn.click();
    });
    await new Promise(r => setTimeout(r, 250));
    await clickPipButton(0); // Start stopwatch
    await new Promise(r => setTimeout(r, 1200));
    const swPip = await readPipState();
    console.log('Stopwatch Mini window:', swPip);
    assert.equal(swPip?.label, 'STOPWATCH');
    assert.ok(swPip?.time?.startsWith('00:00:0') && swPip?.time !== '00:00:00', `Stopwatch should tick in HH:MM:SS, got ${swPip?.time}`);

    // Discard stopwatch & close Mini clock via toggle click
    await page.evaluate(() => {
      const pauseBtn = document.querySelector('.primary-btn.clock-start');
      if (pauseBtn) pauseBtn.click();
    });
    await new Promise(r => setTimeout(r, 200));
    await page.evaluate(() => {
      const discardBtn = document.querySelector('.unified-controls button[title="Discard session"]');
      if (discardBtn) discardBtn.click();
    });
    await page.click('.embedded-pip-btn');
    await new Promise(r => setTimeout(r, 300));
    const closedPip = await readPipState();
    assert.equal(closedPip, null, 'Clicking Mini clock button while open must cleanly close PiP window');

    console.log('\n🎉 ALL MINI CLOCK LIVE BROWSER VERIFICATIONS PASSED!');
  } finally {
    await browser.close();
  }
})();
