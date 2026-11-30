import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const screenshotsDir = 'C:\\Users\\Rohit\\.gemini\\antigravity\\brain\\7d0f8dea-53f9-4e2c-9a05-f5e486aa43ea\\scratch\\screenshots_insights';
fs.mkdirSync(screenshotsDir, { recursive: true });

const BASE_URL = process.env.TEST_URL || 'http://localhost:5173';

async function run() {
  console.log('🚀 Starting Chrono Insights Line Chart & Back Navigation Browser Verification...');
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const page = await browser.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  const enterLocalMode = async () => {
    await page.waitForFunction(() => {
      return (
        !!document.querySelector('.nav-item') ||
        Array.from(document.querySelectorAll('button')).some(
          b => b.textContent && b.textContent.includes('Continue in Local Mode')
        )
      );
    }, { timeout: 10000 });

    const hasNav = await page.$('.nav-item');
    if (!hasNav) {
      await page.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(
          b => b.textContent && b.textContent.includes('Continue in Local Mode')
        );
        if (btn) btn.click();
      });
      await page.waitForSelector('.nav-item', { timeout: 10000 });
    }
  };

  try {
    await page.setViewport({ width: 1440, height: 900 });

    // Start from about:blank so there is a real previous page in browser history
    await page.goto('about:blank');
    await page.goto(BASE_URL, { waitUntil: 'networkidle0' });
    await enterLocalMode();

    // ── PART 1: Browser Back Button Navigation ─────────────────────────────
    console.log('\n▶ PART 1: Testing Browser Back Button across all pages...');

    const getActivePageName = () =>
      page.evaluate(() => document.querySelector('.breadcrumb b')?.textContent?.trim() || '');

    assert.equal(await getActivePageName(), 'Clock', 'Initial page must be Clock');

    // 1A: Clock -> Insights (sidebar) -> Back -> Clock
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
        b.textContent?.includes('Insights')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'Insights');
    assert.ok(page.url().endsWith('#insights'), `Expected #insights URL, got ${page.url()}`);

    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 350));
    assert.ok(page.url().startsWith(BASE_URL), `Back from Insights must stay in app, got ${page.url()}`);
    assert.equal(await getActivePageName(), 'Clock', 'Back from Insights must return to Clock');

    // 1B: Clock -> "See insights" link -> Back -> Clock
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b =>
        b.textContent?.includes('See insights')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'Insights');

    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'Clock', 'Back from See insights must return to Clock');

    // 1C: Clock -> "View all" -> Back -> Clock
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b =>
        b.textContent?.includes('View all')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'History');

    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'Clock', 'Back from History must return to Clock');

    // 1D: Clock -> Insights -> Settings -> History -> Calendar -> Back goes straight to Clock
    for (const label of ['Insights', 'Settings', 'History', 'Calendar']) {
      await page.evaluate(lbl => {
        const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
          b.textContent?.includes(lbl)
        );
        btn?.click();
      }, label);
      await new Promise(r => setTimeout(r, 200));
      assert.equal(await getActivePageName(), label);
    }
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 350));
    assert.ok(page.url().startsWith(BASE_URL), 'Back from Calendar must stay in app');
    assert.equal(await getActivePageName(), 'Clock', 'Back from any non-Clock page must return to Clock');

    // Forward -> Calendar, Back -> Clock
    await page.goForward({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await getActivePageName(), 'Calendar', 'Forward should return to Calendar');
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 300));
    assert.equal(await getActivePageName(), 'Clock');

    // 1E: Click Insights -> Click Clock in sidebar -> Back from Clock leaves app (no trap!)
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
        b.textContent?.includes('Insights')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 250));
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
        b.textContent?.includes('Clock')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'Clock');
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(page.url(), 'about:blank', 'Pressing Back on Clock itself should leave normally without trap');

    // 1F: Deep link directly to #settings -> Back goes to Clock
    await page.goto(`${BASE_URL}/#settings`, { waitUntil: 'networkidle0' });
    await enterLocalMode();
    assert.equal(await getActivePageName(), 'Settings');
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await new Promise(r => setTimeout(r, 350));
    assert.equal(await getActivePageName(), 'Clock', 'Back from deep-linked Settings must return to Clock');

    console.log('✔ All browser Back/Forward navigation checks passed!');

    // ── PART 2: Inject Realistic Multi-Day 24h Sessions ────────────────────
    console.log('\n▶ PART 2: Injecting 24h sample data & verifying Insights Line Chart...');
    await page.evaluate(() => {
      const now = new Date();
      const y = now.getFullYear();
      const m = now.getMonth();
      const d = now.getDate();

      const mk = (dayOffset, h1, m1, h2, m2, cat = 'college', sub = 'DSP', source = 'stopwatch') => {
        const start = new Date(y, m, d + dayOffset, h1, m1, 0, 0).getTime();
        const end = new Date(y, m, d + dayOffset, h2, m2, 0, 0).getTime();
        return {
          id: `demo_${dayOffset}_${h1}_${m1}_${Math.random().toString(36).slice(2, 6)}`,
          start,
          end,
          duration: Math.round((end - start) / 1000),
          category: cat,
          subcategory: sub,
          source,
        };
      };

      const raw = localStorage.getItem('chrono-v1');
      const store = raw ? JSON.parse(raw) : {};
      store.dayStartHour = 4;
      store.theme = 'dark';
      store.sessions = [
        // Late night crossing midnight yesterday -> today (before 4 AM)
        mk(-1, 22, 30, 25, 30, 'college', 'Machine Learning', 'focus'),
        mk(-1, 14, 0, 16, 45, 'work', 'Projects', 'stopwatch'),
        mk(-1, 19, 15, 21, 0, 'learning', 'Programming', 'timer'),
        // 2 days ago
        mk(-2, 5, 30, 8, 15, 'college', 'Lectures', 'focus'),
        mk(-2, 11, 0, 13, 30, 'college', 'Assignments', 'stopwatch'),
        mk(-2, 16, 0, 18, 15, 'work', 'Freelancing', 'focus'),
        mk(-2, 21, 15, 23, 30, 'learning', 'Reading', 'timer'),
        // 5 days ago
        mk(-5, 7, 0, 9, 45, 'college', 'Embedded Systems', 'focus'),
        mk(-5, 13, 15, 15, 45, 'work', 'Projects', 'stopwatch'),
        mk(-5, 20, 0, 22, 30, 'college', 'Exams', 'focus'),
        // 12 days ago (shows difference between 7D and 30D)
        mk(-12, 9, 30, 12, 0, 'learning', 'Online courses', 'focus'),
        mk(-12, 17, 0, 19, 30, 'work', 'Internship', 'stopwatch'),
        // Today (after 4 AM if morning, or morning/afternoon)
        mk(0, 6, 15, 8, 30, 'college', 'DSP', 'focus'),
        mk(0, 9, 0, 9, 45, 'learning', 'Philosophy', 'timer'),
        // Break that should be excluded from study curves
        mk(0, 8, 30, 9, 0, 'personal', 'Break', 'break'),
      ];
      localStorage.setItem('chrono-v1', JSON.stringify(store));
    });

    await page.goto(BASE_URL, { waitUntil: 'networkidle0' });
    await enterLocalMode();

    // Capture Clock page with 24h Today's Rhythm
    await new Promise(r => setTimeout(r, 500));
    await page.screenshot({ path: path.join(screenshotsDir, 'clock-24h-dark.png') });

    // Navigate to Insights
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
        b.textContent?.includes('Insights')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 600));

    // Verify chart elements, 24h labels, dot pattern, day-start marker
    const chartCheck = await page.evaluate(() => {
      const root = document.querySelector('.insights-line-chart');
      const svg = root?.querySelector('.insights-chart-svg');
      const ticks = Array.from(root?.querySelectorAll('.insights-axis-text') || []).map(t => t.textContent?.trim());
      const dayStartPill = root?.querySelector('.insights-daystart-pill')?.textContent?.trim();
      const hasPattern = !!svg?.querySelector('pattern circle');
      const hasMask = !!svg?.querySelector('mask');
      const hasClip = !!svg?.querySelector('clipPath');
      const hasDayStartMarker = !!svg?.querySelector('.insights-daystart-marker');
      const metrics = Array.from(root?.querySelectorAll('.insights-metric-value') || []).map(m => m.textContent?.trim());
      const trend = root?.querySelector('.insights-trend-badge')?.textContent?.trim();
      const rangeButtons = Array.from(root?.querySelectorAll('.insights-range-pill') || []).map(b => b.textContent?.trim());
      const paths = Array.from(svg?.querySelectorAll('path') || []).map(p => p.getAttribute('d') || '');

      return {
        hasRoot: !!root,
        hasSvg: !!svg,
        ticks,
        dayStartPill,
        hasPattern,
        hasMask,
        hasClip,
        hasDayStartMarker,
        metrics,
        trend,
        rangeButtons,
        nonEmptyPaths: paths.filter(d => d.length > 10).length,
        theme: document.documentElement.dataset.theme,
      };
    });

    console.log('Insights chart DOM check (Dark):', chartCheck);
    assert.ok(chartCheck.hasRoot && chartCheck.hasSvg, 'Insights line chart must render');
    assert.equal(chartCheck.ticks[0], '12 AM', 'Axis must start at 12 AM');
    assert.equal(chartCheck.ticks[chartCheck.ticks.length - 1], '12 AM', 'Axis must end at 12 AM (24h)');
    assert.ok(chartCheck.ticks.includes('3 AM') && chartCheck.ticks.includes('9 PM'), 'Axis must span all 24 hours');
    assert.ok(chartCheck.dayStartPill?.includes('Day starts · 4:00 AM'), `Day start pill mismatch: ${chartCheck.dayStartPill}`);
    assert.ok(chartCheck.hasPattern && chartCheck.hasMask && chartCheck.hasClip, 'Dot-matrix mask & area clip must be present');
    assert.ok(chartCheck.hasDayStartMarker, 'Day start SVG marker must be rendered');
    assert.deepEqual(chartCheck.rangeButtons, ['Today', '7D', '30D', 'All']);
    assert.ok(chartCheck.nonEmptyPaths >= 3, 'Area + glow + main curve SVG paths must render');

    // Screenshot Dark Desktop
    await page.screenshot({ path: path.join(screenshotsDir, 'insights-dark-desktop.png') });

    // Test hover scrubbing over the SVG curve
    const svgBox = await page.$eval('.insights-chart-svg', el => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    });
    await page.mouse.move(svgBox.left + svgBox.width * 0.62, svgBox.top + svgBox.height * 0.5);
    await new Promise(r => setTimeout(r, 200));

    const scrubState = await page.evaluate(() => {
      const hoverMarker = document.querySelector('.insights-hover-marker');
      const trendText = document.querySelector('.insights-trend-badge.scrubbing')?.textContent?.trim();
      return { hasHoverMarker: !!hoverMarker, trendText };
    });
    console.log('Hover scrub check:', scrubState);
    assert.ok(scrubState.hasHoverMarker, 'Hover crosshair & dot must appear when hovering chart');
    assert.ok(scrubState.trendText && scrubState.trendText.includes('in 15m slot'), 'Scrub header must show 15m slot details');
    await page.screenshot({ path: path.join(screenshotsDir, 'insights-hover-scrub.png') });

    // Move mouse away and verify range pills update totals
    await page.mouse.move(10, 10);
    await new Promise(r => setTimeout(r, 150));

    const totalAll = await page.$eval('.insights-metric-value', el => el.textContent?.trim());
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.insights-range-pill')).find(b =>
        b.textContent?.trim() === 'Today'
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 200));
    const totalToday = await page.$eval('.insights-metric-value', el => el.textContent?.trim());
    console.log(`Range switch check: All="${totalAll}", Today="${totalToday}"`);
    assert.notEqual(totalAll, totalToday, 'Switching from All to Today must update chart total');

    // Switch back to All
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.insights-range-pill')).find(b =>
        b.textContent?.trim() === 'All'
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 200));

    // Switch to Light theme and screenshot
    await page.click('.serene-theme-toggle');
    await new Promise(r => setTimeout(r, 400));
    const lightTheme = await page.evaluate(() => document.documentElement.dataset.theme);
    assert.equal(lightTheme, 'light');
    await page.screenshot({ path: path.join(screenshotsDir, 'insights-light-desktop.png') });

    // Switch back to Dark theme and verify Mobile 390px layout (no horizontal overflow)
    await page.click('.serene-theme-toggle');
    await new Promise(r => setTimeout(r, 350));
    await page.setViewport({ width: 390, height: 844 });
    await new Promise(r => setTimeout(r, 400));

    const mobileMetrics = await page.evaluate(() => {
      const doc = document.documentElement;
      const pill = document.querySelector('.insights-daystart-pill')?.getBoundingClientRect();
      const canvas = document.querySelector('.insights-chart-canvas')?.getBoundingClientRect();
      const ticks = Array.from(document.querySelectorAll('.insights-axis-text')).map(t => t.textContent?.trim());
      return {
        overflow: doc.scrollWidth > doc.clientWidth,
        pillLeft: pill ? Math.round(pill.left) : null,
        canvasLeft: canvas ? Math.round(canvas.left) : null,
        pillRight: pill ? Math.round(pill.right) : null,
        canvasRight: canvas ? Math.round(canvas.right) : null,
        ticks,
      };
    });
    console.log('Mobile 390px Insights metrics:', mobileMetrics);
    assert.equal(mobileMetrics.overflow, false, 'Mobile Insights page must have zero horizontal overflow');
    assert.ok(
      mobileMetrics.pillLeft !== null &&
        mobileMetrics.canvasLeft !== null &&
        mobileMetrics.pillLeft >= mobileMetrics.canvasLeft - 4,
      'Day-start pill must not clip left on mobile'
    );
    await page.screenshot({ path: path.join(screenshotsDir, 'insights-dark-mobile.png') });

    // Verify Settings change of dayStartHour updates the Insights chart marker
    await page.setViewport({ width: 1440, height: 900 });
    await new Promise(r => setTimeout(r, 300));
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
        b.textContent?.includes('Settings')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 300));
    await page.click('.setting-row:nth-child(2) .custom-select-trigger');
    await new Promise(r => setTimeout(r, 200));
    await page.evaluate(() => {
      const opt = Array.from(document.querySelectorAll('.setting-row:nth-child(2) .custom-select-option')).find(o =>
        o.textContent?.includes('06:00 AM')
      );
      opt?.click();
    });
    await new Promise(r => setTimeout(r, 250));
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('.nav-item')).find(b =>
        b.textContent?.includes('Insights')
      );
      btn?.click();
    });
    await new Promise(r => setTimeout(r, 350));
    const updatedDayStart = await page.$eval('.insights-daystart-pill', el => el.textContent?.trim());
    console.log('Updated Day Start pill after Settings change:', updatedDayStart);
    assert.ok(updatedDayStart?.includes('6:00 AM'), 'Insights chart marker must dynamically reflect updated user dayStartHour');

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);

    console.log('\n🎉 ALL INSIGHTS CHART & BACK NAVIGATION VERIFICATIONS PASSED!');
  } finally {
    await browser.close();
  }
}

run().catch(err => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
