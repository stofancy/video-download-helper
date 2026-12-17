import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DOMParser } from '@xmldom/xmldom';
import { parseMpd, parseIsoDuration, parseFrameRate, parseByteRange, expandDashTemplate } from '../../extension/src/shared/mpd.js';

const parse = (xml, url = 'https://media.test/path/manifest.mpd') => parseMpd(xml, url, { DOMParserImpl: DOMParser });
const MPD = (inner, attrs = 'type="static" mediaPresentationDuration="PT10S"') => `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}>${inner}</MPD>`;

test('duration, framerate, byte range and template helpers', () => {
  assert.equal(parseIsoDuration('PT3.0S'), 3);
  assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(parseIsoDuration('P1DT2H'), 93600);
  assert.equal(parseIsoDuration('garbage'), null);
  assert.equal(parseFrameRate('30/1'), 30);
  assert.equal(parseFrameRate('30000/1001') > 29.97, true);
  assert.equal(parseFrameRate(''), null);
  assert.deepEqual(parseByteRange('0-99'), { start: 0, end: 99 });
  assert.equal(parseByteRange('99-0'), null);
  assert.equal(expandDashTemplate('a-$Number%04d$-$$-$Bandwidth$-$Missing$', { Number: 7, Bandwidth: 5000 }), 'a-0007-$-5000-$Missing$');
});

test('parses the generated SegmentTimeline DASH fixture', () => {
  const xml = fs.readFileSync(new URL('../fixtures/media/dash/manifest.mpd', import.meta.url), 'utf8');
  const mpd = parseMpd(xml, 'http://127.0.0.1:8787/media/dash/manifest.mpd', { DOMParserImpl: DOMParser });
  assert.equal(mpd.type, 'static');
  assert.equal(mpd.duration, 3);
  assert.equal(mpd.periodCount, 1);
  const period = mpd.periods[0];
  assert.equal(period.video.length, 1); assert.equal(period.audio.length, 1);
  const video = period.video[0]; const audio = period.audio[0];
  assert.equal(video.id, '0'); assert.equal(video.width, 640); assert.equal(video.height, 360);
  assert.equal(video.init.url, 'http://127.0.0.1:8787/media/dash/init-stream0.m4s');
  assert.equal(video.segments.length, 3);
  assert.equal(video.segments[0].url, 'http://127.0.0.1:8787/media/dash/chunk-stream0-00001.m4s');
  assert.equal(video.segments[1].duration, 1); assert.equal(video.segments[2].startTime, 2);
  assert.equal(audio.segments.length, 4);
  assert.equal(audio.segments[3].duration, 0.013333333333333334);
  assert.equal(video.single, false); assert.equal(video.init.range, undefined);
});

test('SegmentTemplate with duration, startNumber and $Number$ padding', () => {
  const xml = MPD('<Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v1" bandwidth="1000000" width="1280" height="720"><SegmentTemplate timescale="1000" duration="2000" startNumber="3" initialization="init-$RepresentationID$.mp4" media="seg-$RepresentationID$-$Number%04d$-$Bandwidth$-$$.m4s"/></Representation></AdaptationSet></Period>', 'type="static" mediaPresentationDuration="PT10.5S"');
  const mpd = parse(xml);
  const rep = mpd.periods[0].video[0];
  assert.equal(rep.init.url, 'https://media.test/path/init-v1.mp4');
  assert.equal(rep.segments.length, 6);
  assert.equal(rep.segments[0].url, 'https://media.test/path/seg-v1-0003-1000000-$.m4s');
  assert.equal(rep.segments[5].url, 'https://media.test/path/seg-v1-0008-1000000-$.m4s');
  assert.equal(rep.segments[0].duration, 2);
  assert.equal(rep.duration, 10.5); assert.equal(rep.bandwidth, 1000000);
});

test('SegmentTimeline handles repeats, open-ended repeats and presentationTimeOffset', () => {
  const xml = MPD('<Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="500000"><SegmentTemplate timescale="1000" initialization="init.mp4" media="chunk-$Number%05d$-$Time$.m4s" startNumber="10" presentationTimeOffset="1000"><SegmentTimeline><S t="1000" d="1000" r="1"/><S d="500" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period>', 'type="static" mediaPresentationDuration="PT5S"');
  const rep = parse(xml).periods[0].video[0];
  assert.equal(rep.segments.length, 8);
  assert.equal(rep.segments[0].url, 'https://media.test/path/chunk-00010-1000.m4s');
  assert.equal(rep.segments[0].startTime, 0);
  assert.equal(rep.segments[2].url, 'https://media.test/path/chunk-00012-3000.m4s');
  assert.equal(rep.segments[7].url, 'https://media.test/path/chunk-00017-5500.m4s');
  assert.equal(rep.segments[7].startTime, 4.5);
});

test('SegmentList and nested BaseURL resolve with byte ranges', () => {
  const xml = MPD('<BaseURL>https://cdn.test/a/</BaseURL><Period><BaseURL>b/</BaseURL><AdaptationSet contentType="audio" mimeType="audio/mp4"><Representation id="au" bandwidth="128000"><BaseURL>audio.m4a?x=1</BaseURL><SegmentList timescale="1" duration="2"><Initialization range="0-99" sourceURL="init.mp4"/><SegmentURL media="s1.m4s" mediaRange="100-199"/><SegmentURL media="s2.m4s"/></SegmentList></Representation></AdaptationSet></Period>');
  const rep = parse(xml).periods[0].audio[0];
  assert.equal(rep.init.url, 'https://cdn.test/a/b/init.mp4');
  assert.deepEqual(rep.init.range, { start: 0, end: 99 });
  assert.equal(rep.segments.length, 2);
  assert.equal(rep.segments[0].url, 'https://cdn.test/a/b/s1.m4s');
  assert.deepEqual(rep.segments[0].range, { start: 100, end: 199 });
  assert.equal(rep.segments[1].url, 'https://cdn.test/a/b/s2.m4s');
  assert.equal(rep.segments[0].duration, 2);
});

test('SegmentBase and plain BaseURL representations become single-file downloads', () => {
  const xml = MPD('<Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="main" bandwidth="850000" width="640" height="360"><BaseURL>movie.mp4</BaseURL><SegmentBase indexRange="100-199"><Initialization range="0-99"/></SegmentBase></Representation></AdaptationSet></Period>');
  const rep = parse(xml).periods[0].video[0];
  assert.equal(rep.single, true);
  assert.equal(rep.singleUrl, 'https://media.test/path/movie.mp4');
  assert.deepEqual(rep.segments, []);
  assert.equal(rep.init, null);
});

test('multi-period and dynamic manifests expose their structure', () => {
  const xml = MPD('<Period id="a" start="PT0S" duration="PT4S"><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="100"><SegmentTemplate timescale="1000" duration="2000" media="$Number$.m4s"/></Representation></AdaptationSet></Period><Period id="b" start="PT4S"><AdaptationSet contentType="audio" mimeType="audio/mp4"><Representation id="a" bandwidth="10"><SegmentTemplate timescale="1000" duration="2000" media="$Number$.m4s"/></Representation></AdaptationSet></Period>', 'type="static" mediaPresentationDuration="PT12S"');
  const mpd = parse(xml);
  assert.equal(mpd.periodCount, 2);
  assert.equal(mpd.periods[0].duration, 4);
  assert.equal(mpd.periods[1].duration, 8);
  assert.equal(mpd.periods[0].video[0].segments.length, 2);
  const dynamic = parse(MPD('<Period/>', 'type="dynamic"'));
  assert.equal(dynamic.type, 'dynamic');
  assert.throws(() => parse('<not-mpd/>'), /MPD/);
});
