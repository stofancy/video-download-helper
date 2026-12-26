// Synthetic x.com naming regression: titles and filenames must never collapse to the site name "X".
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExtensionBrowser, openPopup, waitFor, waitForNewJob, getJobs, delay } from './harness.mjs';

const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const app = await launchExtensionBrowser({ extensionPath: EXTENSION });
try {
  await app.context.route('https://x.com/media/*', (route) => route.fulfill({
    status: 200, contentType: 'application/vnd.apple.mpegurl', headers: { 'access-control-allow-origin': '*' },
    body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nseg1.ts\n#EXT-X-ENDLIST\n',
  }));
  const alphaText = 'A portaled timeline video must keep its own author and copy';
  const betaText = 'Second portaled video without tweet copy';
  const html = [
    '<!doctype html><html><head><title>X</title></head><body style="margin:0">',
    '<main style="position:relative;width:620px;height:900px">',
    '<article data-testid="tweet" style="position:absolute;left:0;top:0;width:600px;height:300px;box-sizing:border-box;border:1px solid #ccc;padding:12px">',
    '<div data-testid="User-Name"><a href="/portal_alpha">@portal_alpha</a></div>',
    '<div data-testid="tweetText">' + alphaText + '</div></article>',
    '<article data-testid="tweet" style="position:absolute;left:0;top:300px;width:600px;height:300px;box-sizing:border-box;border:1px solid #ccc;padding:12px">',
    '<div data-testid="User-Name"><a href="/portal_beta">@portal_beta</a></div>',
    '<div data-testid="tweetPhoto"><img alt="" src="/media/thumb.jpg"></div></article>',
    '<div id="portal" style="position:absolute;inset:0;pointer-events:none">',
    '<video muted playsinline style="position:absolute;left:30px;top:80px;width:360px;height:200px"></video>',
    '<video muted playsinline style="position:absolute;left:30px;top:380px;width:360px;height:200px"></video>',
    '<video muted playsinline style="position:absolute;left:30px;top:650px;width:320px;height:180px"></video>',
    '</div></main>',
    '<script>const vids=[...document.querySelectorAll("video")];vids.forEach(v=>{v.src=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:"video/mp4"}));});setTimeout(async()=>{for(const name of ["portal-a","portal-b","portal-c"]){try{await fetch("/media/"+name+"-hls.m3u8",{cache:"no-store"});}catch{}}},300);</script>',
    '</body></html>',
  ].join('');
  await app.context.route('https://x.com/portal-fixture', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }));
  const page = await app.context.newPage(); await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('https://x.com/portal-fixture', { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => [...document.querySelectorAll('video')].length === 3 && [...document.querySelectorAll('video')].every((v) => v.currentSrc.startsWith('blob:'))), { timeout: 6000, label: 'portaled blob videos ready' });
  const tabs = await app.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
  const tab = tabs.find((t) => t.url === 'https://x.com/portal-fixture'); assert.ok(tab);
  const state = await waitFor(async () => {
    const stored = await app.sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), tab.id);
    const value = stored['vdh.tab.v1:' + tab.id];
    return value && value.network?.length >= 3 && value.domFrames?.['0']?.opaqueVideos?.length === 3 ? value : null;
  }, { timeout: 10000, label: 'portaled videos and HLS requests registered' });
  const titles = state.domFrames['0'].opaqueVideos.map((item) => item.title);
  assert.equal(titles[0], '@portal_alpha：' + alphaText);
  assert.equal(titles[1], '@portal_beta 的视频');
  assert.match(titles[2], /^X 视频 [a-z0-9]{4,10}$/);
  assert.ok(titles.every((title) => title !== 'X' && title !== 'Home / X'), JSON.stringify(titles));
  const popup = await openPopup(app.context, app, tab.id);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 3, { timeout: 12000, label: 'three X candidate cards' });
  const cards = await popup.locator('[data-testid=candidate-card]').allInnerTexts();
  assert.ok(cards[0].includes('@portal_alpha') && cards[0].includes(alphaText), cards[0]);
  assert.ok(cards[1].includes('@portal_beta'), cards[1]);
  assert.ok(cards[2].includes('X 视频 '), cards[2]);
  assert.ok(cards.every((text) => !/^X\s/.test(text.trim())), 'cards must not be titled just X: ' + JSON.stringify(cards));
  const firstBox = await page.locator('video').first().boundingBox();
  await page.mouse.move(Math.round(firstBox.x + firstBox.width / 2), Math.round(firstBox.y + firstBox.height / 2));
  await waitFor(() => page.evaluate(() => document.querySelectorAll('[data-vdh-overlay-host]')[0]?.classList.contains('visible') === true), { timeout: 5000, label: 'portaled first overlay visible' });
  const before = new Set((await getJobs(app.sw)).map((job) => job.id));
  await page.locator('.vdh-save').first().click({ force: true });
  const job = await waitForNewJob(app.sw, before);
  assert.equal(job.title, '@portal_alpha ' + alphaText);
  assert.equal(job.filename, 'Video Download Helper/@portal_alpha ' + alphaText + '.mp4');
  assert.notEqual(job.filename, 'Video Download Helper/X.mp4');
  await popup.close(); await page.close();

  const soloText = 'Focused video dialog stays attributed through the matching status article';
  const focusedHtml = [
    '<!doctype html><html><head><title>X</title></head><body>',
    '<article data-testid="tweet"><a href="/portaled_dev/status/77777">time</a>',
    '<div data-testid="User-Name"><a href="/portaled_dev">@portaled_dev</a></div>',
    '<div data-testid="tweetText">' + soloText + '</div></article>',
    '<div role="dialog" style="position:fixed;right:10px;top:10px;width:640px;height:360px"><video muted playsinline style="width:640px;height:360px"></video></div>',
    '<script>const v=document.querySelector("video");v.src=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:"video/mp4"}));</script>',
    '</body></html>',
  ].join('');
  await app.context.route('https://x.com/portaled_dev/status/77777', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: focusedHtml }));
  const focused = await app.context.newPage(); await focused.setViewportSize({ width: 1000, height: 800 });
  await focused.goto('https://x.com/portaled_dev/status/77777', { waitUntil: 'domcontentloaded' });
  await waitFor(() => focused.evaluate(() => document.querySelector('video')?.currentSrc?.startsWith('blob:') === true), { timeout: 5000, label: 'focused dialog blob ready' });
  const focusedTab = await waitFor(async () => {
    const now = await app.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
    return now.find((t) => t.url === 'https://x.com/portaled_dev/status/77777') || null;
  }, { timeout: 5000, label: 'focused dialog tab' });
  await waitFor(async () => {
    const stored = await app.sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), focusedTab.id);
    return stored['vdh.tab.v1:' + focusedTab.id]?.domFrames?.['0']?.opaqueVideos?.[0]?.title === '@portaled_dev：' + soloText;
  }, { timeout: 8000, label: 'focused dialog attributed via status article' });
  await focused.close();

  await app.context.route('https://x.com/bg-fixture', (route) => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><head><title>X</title></head><body><script>fetch("/media/bg-hls.m3u8",{cache:"no-store"}).catch(()=>{});</script></body></html>',
  }));
  const bgPage = await app.context.newPage(); await bgPage.setViewportSize({ width: 1000, height: 800 });
  await bgPage.goto('https://x.com/bg-fixture', { waitUntil: 'domcontentloaded' });
  const bgTab = await waitFor(async () => {
    const now = await app.sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
    return now.find((t) => t.url === 'https://x.com/bg-fixture') || null;
  }, { timeout: 5000, label: 'background-only fixture tab' });
  await waitFor(async () => {
    const stored = await app.sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), bgTab.id);
    return stored['vdh.tab.v1:' + bgTab.id]?.network?.length >= 1;
  }, { timeout: 8000, label: 'background HLS candidate registered' });
  const bgPopup = await openPopup(app.context, app, bgTab.id);
  await waitFor(async () => (await bgPopup.locator('[data-testid=candidate-card]').count()) >= 1, { timeout: 8000, label: 'background-only X candidate' });
  const bgTitle = await bgPopup.locator('[data-testid=candidate-card] .card-title').first().innerText();
  assert.match(bgTitle, /^X 视频 \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}$/, bgTitle);
  const beforeBg = new Set((await getJobs(app.sw)).map((item) => item.id));
  await bgPopup.locator('[data-testid=download-best]').first().click();
  const bgJob = await waitForNewJob(app.sw, beforeBg);
  assert.match(bgJob.filename, /^Video Download Helper\/X 视频 \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.mp4$/);
  assert.notEqual(bgJob.filename, 'Video Download Helper/X.mp4');
  await bgPopup.close(); await bgPage.close();
  console.log('PASS synthetic x.com portaled timeline keeps tweet titles, focused dialog keeps author/copy, unattributed X rows get distinct fallback filenames instead of X.mp4');
} finally { await app.close(); }
