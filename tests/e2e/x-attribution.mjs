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
  const fixtureHtml = `<!doctype html><html><head><title>Home / X</title><meta property="og:title" content="X 上的 Home (@home) / X"><meta property="og:image" content="https://x.com/media/shared-x-logo.jpg"></head><body><style>.video-wrap{position:relative;display:inline-block}.click-layer{position:absolute;inset:0;z-index:5;cursor:pointer}</style><main>${tweets.map((t) => `<article data-testid="tweet"><div data-testid="User-Name"><a href="/${t.handle}">@${t.handle}</a></div><div data-testid="tweetText">${t.text}</div><div data-testid="tweetPhoto"><img src="https://x.com/media/thumb-${t.handle}.jpg" alt=""></div><div data-testid="videoPlayer"><div class="video-wrap"><video muted playsinline></video><div class="click-layer" aria-hidden="true"></div></div></div></article>`).join('')}</main><script>window.__setup=async()=>{for(const v of document.querySelectorAll('video')){const u=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:'video/mp4'}));v.src=u;}for(const name of ['alice','bob','carol'])await fetch('/media/'+name+'-hls.m3u8',{cache:'no-store'}).catch(()=>{});};window.__setup();</script></body></html>`;
  await app.context.route('https://x.com/x-attribution-fixture', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: fixtureHtml }));
  await app.context.route('https://x.com/media/*', (route) => route.fulfill({ status: 200, contentType: 'application/vnd.apple.mpegurl', headers: { 'access-control-allow-origin': '*' }, body: '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nseg1.ts\n#EXT-X-ENDLIST\n' }));
  const page = await app.context.newPage(); await page.setViewportSize({ width: 1100, height: 850 });
  await page.goto('https://x.com/x-attribution-fixture', { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => [...document.querySelectorAll('video')].every((v) => v.currentSrc.startsWith('blob:'))), { timeout: 5000, label: 'opaque video sources' });
  const sw = app.sw;
  const tabs = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
  const tab = tabs.find((t) => t.url.includes('x-attribution-fixture')); assert.ok(tab);
  const state = await waitFor(async () => { const stored = await sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), tab.id); const value = stored['vdh.tab.v1:' + tab.id]; return value && value.network?.length >= 3 && value.domFrames?.['0']?.opaqueVideos?.length === 3 ? value : null; }, { timeout: 10000, label: '三条不透明视频与网络清单持久化' });
  // Each video carries its own tweet thumbnail, never the shared timeline logo.
  const posters = state.domFrames['0'].opaqueVideos.map((item) => item.poster);
  assert.deepEqual(posters, tweets.map((tweet) => `https://x.com/media/thumb-${tweet.handle}.jpg`));
  assert.ok(posters.every((url) => !url.includes('shared-x-logo')));
  const popup = await openPopup(app.context, app, tab.id);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 3, { label: '三条 HLS 候选出现' });
  const cardTexts = await popup.locator('[data-testid=candidate-card]').allInnerTexts();
  tweets.forEach((tweet, index) => { assert.ok(cardTexts[index].includes('@' + tweet.handle), cardTexts[index]); assert.ok(cardTexts[index].includes(tweet.text), cardTexts[index]); assert.ok(!cardTexts[index].includes('Home (@home)'), 'must not fall back to shared page title'); });
  // The in-video save button must work for blob/MSE videos too. Hover the
  // second tweet's video, let the background confirm its mapped stream, then
  // click that exact overlay and verify the job targets bob's manifest only.
  const secondVideo = page.locator('video').nth(1);
  await secondVideo.scrollIntoViewIfNeeded();
  const videoBox = await secondVideo.boundingBox();
  const pointerX = Math.round(videoBox.x + videoBox.width / 2); const pointerY = Math.round(videoBox.y + videoBox.height / 2);
  const topElement = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className || '', [pointerX, pointerY]);
  assert.match(topElement, /click-layer/, '回归条件：真实指针命中的是视频上方覆盖层，而不是 video 本身');
  await page.mouse.move(pointerX, pointerY);
  await waitFor(async () => await page.evaluate(() => document.querySelectorAll('[data-vdh-overlay-host]')[1]?.classList.contains('visible') === true), { timeout: 5000, label: '第二条推文的视频悬浮按钮显现' });
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-vdh-overlay-host]').length), 3, '每条实际视频应有自己的悬浮按钮');
  const savedBefore = await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return (stored['vdh.jobs.v1'] || []).map((job) => job.id); });
  assert.equal(savedBefore.length, 0);
  await page.locator('.vdh-save').nth(1).click({ force: true });
  const job = await waitFor(async () => { const jobs = await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return stored['vdh.jobs.v1'] || []; }); return jobs.find((item) => !savedBefore.includes(item.id)) || null; }, { timeout: 8000, label: '点击第二条推文的悬浮按钮创建任务' });
  assert.match(job.source.url, /bob-hls\.m3u8$/);
  assert.ok(job.title.includes('@bob_clips') && job.title.includes(tweets[1].text), job.title);
  assert.equal(job.kind, 'hls');
  // Focused permalink whose MSE video is portaled outside the article: it is
  // safe to borrow the single conversation's copy/handle on that URL only.
  const soloText = 'xQc vibe-coded a game live and this is the focused tweet copy';
  await app.context.route('https://x.com/solo_dev/status/12345', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><html><head><title>X 上的 Solo (@solo_dev) / X</title></head><body><article data-testid="tweet"><div data-testid="User-Name"><a href="/solo_dev">@solo_dev</a></div><div data-testid="tweetText">${soloText}</div></article><section data-testid="portal-video"><video muted playsinline></video></section><script>window.__solo=async()=>{const v=document.querySelector('video');v.src=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:'video/mp4'}));await fetch('/media/solo-hls.m3u8',{cache:'no-store'}).catch(()=>{});};window.__solo();</script></body></html>` }));
  const focused = await app.context.newPage(); await focused.setViewportSize({ width: 1000, height: 800 }); await focused.goto('https://x.com/solo_dev/status/12345', { waitUntil: 'domcontentloaded' });
  await waitFor(() => focused.evaluate(() => document.querySelector('video')?.currentSrc?.startsWith('blob:') === true), { timeout: 5000, label: 'focused blob video ready' });
  const focusedTab = await waitFor(async () => { const tabsNow = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' }))); return tabsNow.find((t) => t.url === 'https://x.com/solo_dev/status/12345') || null; }, { timeout: 5000, label: 'focused tab' });
  const focusedState = await waitFor(async () => { const stored = await sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), focusedTab.id); const value = stored['vdh.tab.v1:' + focusedTab.id]; return value && value.network?.length >= 1 && value.domFrames?.['0']?.opaqueVideos?.length === 1 ? value : null; }, { timeout: 10000, label: 'focused fallback snapshot' });
  assert.equal(focusedState.domFrames['0'].opaqueVideos[0].title, '@solo_dev：' + soloText);
  assert.equal(focusedState.domFrames['0'].opaqueVideos[0].poster, '', 'no shared generic poster on focused page');
  // Real X timelines load manifests after the first hover and replace rows.
  // Hover a blob video before its HLS exists; the button must stay hidden then
  // appear once the mapping arrives without requiring a full page reload.
  const lateUrl = 'https://x.com/late_dev/status/54321';
  const lateText = 'A late-loading X video should show its save button after its HLS manifest arrives';
  await app.context.route(lateUrl, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><html><head><title>Home / X</title></head><body><style>.wrap{position:relative;display:inline-block}.cover{position:absolute;inset:0;z-index:5}</style><article data-testid="tweet"><div data-testid="User-Name"><a href="/late_dev">@late_dev</a></div><div data-testid="tweetText">${lateText}</div><div class="wrap"><video muted playsinline></video><div class="cover"></div></div></article><script>const v=document.querySelector('video');v.src=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:'video/mp4'}));setTimeout(()=>fetch('/media/late-hls.m3u8',{cache:'no-store'}).catch(()=>{}),1500);</script></body></html>` }));
  const latePage = await app.context.newPage(); await latePage.setViewportSize({ width: 1000, height: 800 }); await latePage.goto(lateUrl, { waitUntil: 'domcontentloaded' });
  await waitFor(() => latePage.evaluate(() => document.querySelector('video')?.currentSrc?.startsWith('blob:') === true), { timeout: 5000, label: 'late-mapping blob video ready' });
  const lateBox = await latePage.locator('video').boundingBox();
  const lateX = Math.round(lateBox.x + lateBox.width / 2); const lateY = Math.round(lateBox.y + lateBox.height / 2);
  assert.match(await latePage.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className || '', [lateX, lateY]), /cover/, 'late-mapping hover goes through a covering layer');
  await latePage.mouse.move(lateX, lateY);
  await delay(400);
  assert.equal(await latePage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), false, 'before any HLS exists, no fake save button is shown');
  const lateTab = await waitFor(async () => { const tabsNow = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' }))); return tabsNow.find((t) => t.url === lateUrl) || null; }, { timeout: 5000, label: 'late-mapping tab' });
  await waitFor(async () => { const stored = await sw.evaluate(async (id) => await chrome.storage.session.get('vdh.tab.v1:' + id), lateTab.id); const value = stored['vdh.tab.v1:' + lateTab.id]; return Boolean(value && value.network?.some((item) => /late-hls\.m3u8$/.test(item.url)) && value.domFrames?.['0']?.opaqueVideos?.length === 1); }, { timeout: 10000, label: 'late HLS manifest recorded in tab registry' });
  // Pointer has remained over the video while the manifest arrived. The overlay must recover; later pointer movement also retries immediately.
  const lateVisible = await waitFor(async () => await latePage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 5000, label: 'sticky-false hover recovered after HLS mapping arrived' });
  assert.equal(lateVisible, true);
  await latePage.locator('.vdh-save').click({ force: true });
  const lateJob = await waitFor(async () => {
    const lateJobs = await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return stored['vdh.jobs.v1'] || []; });
    return lateJobs.find((item) => item.kind === 'hls' && item.title.includes('@late_dev')) || null;
  }, { timeout: 8000, label: '点击延迟映射视频的悬浮按钮创建并持久化 @late_dev 任务' });
  assert.equal(lateJob.kind, 'hls');
  console.log('PASS synthetic X timeline attributed three opaque videos, overlay click downloaded matching stream, focused fallback attributed solo tweet, delayed HLS mapping recovered hover');
} finally { await app.close(); }
