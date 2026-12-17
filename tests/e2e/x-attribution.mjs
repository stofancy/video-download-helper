// Synthetic x.com origin: three opaque <video> cards + three HLS requests in
// visual order. Verifies each network-only stream gets its owning author/copy
// instead of the shared page title. Fully local; no request reaches x.com.
import assert from 'node:assert/strict';
import { launchExtensionBrowser, openPopup, waitFor, delay } from './harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const app=await launchExtensionBrowser({extensionPath:EXTENSION});
try {
  const tweets=[
    {handle:'alice_dev',text:'xQc vibe-coded a duck hunting game in 40 seconds and the chat is losing it'},
    {handle:'bob_clips',text:'He asked for Jigglypuff-style ducks and immediately wondered if he would get sued'},
    {handle:'carol_ai',text:'Day eight of vibe coding games: the stream is the product now'},
  ];
  const fixtureHtml = `<!doctype html><html><head><title>Home / X</title><meta property="og:title" content="X 上的 Home (@home) / X"></head><body><main>${tweets.map((t) => `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${t.handle}">@${t.handle}</a></div><div data-testid="tweetText">${t.text}</div><div data-testid="videoPlayer"><video muted playsinline></video></div></article>`).join('')}</main><script>window.__setup=async()=>{for(const v of document.querySelectorAll('video')){const u=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:'video/mp4'}));v.src=u;}for(const name of ['alice','bob','carol'])await fetch('/media/'+name+'-hls.m3u8',{cache:'no-store'}).catch(()=>{});};window.__setup();</script></body></html>`;
  await app.context.route('https://x.com/x-attribution-fixture', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: fixtureHtml }));
  await app.context.route('https://x.com/media/*', (route) => route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', headers: { 'access-control-allow-origin': '*' }, body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nseg1.ts\n#EXT-X-ENDLIST\n' }));
  const page = await app.context.newPage(); await page.setViewportSize({ width: 1100, height: 850 });
  await page.goto('https://x.com/x-attribution-fixture', { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => [...document.querySelectorAll('video')].every((v) => v.currentSrc.startsWith('blob:'))), { timeout: 5000, label: 'opaque video sources' });
  const sw = app.sw;
  const tabs = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
  const tab = tabs.find((t) => t.url.includes('x-attribution-fixture')); assert.ok(tab);
  const state = await waitFor(async () => { const stored = await sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), tab.id); const value = stored['vdh.tab.v1:' + tab.id]; return value && value.network?.length >= 3 && value.domFrames?.['0']?.opaqueVideos?.length === 3 ? value : null; }, { timeout: 10000, label: '三条不透明视频与网络清单持久化' });
  // Page URL must never be mistaken for a poster when no image metadata exists.
  assert.ok(state.domFrames['0'].opaqueVideos.every((item) => item.poster === ''), JSON.stringify(state.domFrames['0'].opaqueVideos));
  const popup = await openPopup(app.context, app, tab.id);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 3, { label: '三条 HLS 候选出现' });
  const cardTexts = await popup.locator('[data-testid=candidate-card]').allInnerTexts();
  tweets.forEach((tweet, index) => { assert.ok(cardTexts[index].includes('@' + tweet.handle), cardTexts[index]); assert.ok(cardTexts[index].includes(tweet.text), cardTexts[index]); assert.ok(!cardTexts[index].includes('Home (@home)'), 'must not fall back to shared page title'); });
  // The in-video save button must work for blob/MSE videos too. Hover the
  // second tweet's video, let the background confirm its mapped stream, then
  // click that exact overlay and verify the job targets bob's manifest only.
  const secondVideo = page.locator('video').nth(1);
  await secondVideo.scrollIntoViewIfNeeded();
  await secondVideo.hover();
  await waitFor(async () => await page.evaluate(() => document.querySelectorAll('[data-vdh-overlay-host]')[1]?.classList.contains('visible') === true), { timeout: 5000, label: '第二条推文的视频悬浮按钮显现' });
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-vdh-overlay-host]').length), 3, '每条实际视频应有自己的悬浮按钮');
  const savedBefore = await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return (stored['vdh.jobs.v1'] || []).map((job) => job.id); });
  assert.equal(savedBefore.length, 0);
  await page.locator('.vdh-save').nth(1).click({ force: true });
  const job = await waitFor(async () => { const jobs = await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return stored['vdh.jobs.v1'] || []; }); return jobs.find((item) => !savedBefore.includes(item.id)) || null; }, { timeout: 8000, label: '点击第二条推文的悬浮按钮创建任务' });
  assert.match(job.source.url, /bob-hls\.m3u8$/);
  assert.ok(job.title.includes('@bob_clips') && job.title.includes(tweets[1].text), job.title);
  assert.equal(job.kind, 'hls');
  console.log('PASS synthetic X timeline attributed three opaque videos and overlay click downloaded the matching tweet stream');
} finally { await app.close(); }
