#!/usr/bin/env bash
# Regenerate the small synthetic media fixtures used by tests and screenshots.
# Requires ffmpeg with libx264 and aac. Generated media contains no third-party footage.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MEDIA="$ROOT/tests/fixtures/media"
cd "$MEDIA"
mkdir -p hls/hi hls/lo hls-alt/video hls-alt/audio hls-enc dash

ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=640x360:rate=30 -f lavfi -i 'sine=frequency=440:sample_rate=48000' -t 3 \
  -c:v libx264 -pix_fmt yuv420p -preset ultrafast -profile:v main -g 30 -keyint_min 30 -sc_threshold 0 \
  -c:a aac -b:a 96k -movflags +faststart sample.mp4

# HLS: two muxed variants (640x360 and 320x180).
ffmpeg -hide_banner -loglevel error -y -i sample.mp4 -c copy -f hls -hls_time 1 -hls_playlist_type vod \
  -hls_segment_filename hls/hi/seg_%03d.ts -hls_flags independent_segments hls/hi/stream.m3u8
ffmpeg -hide_banner -loglevel error -y -i sample.mp4 -vf scale=320:180 -c:v libx264 -pix_fmt yuv420p -preset ultrafast \
  -profile:v baseline -level 3.0 -b:v 220k -maxrate 280k -bufsize 440k -g 30 -keyint_min 30 -sc_threshold 0 \
  -c:a aac -b:a 64k -ar 48000 -f hls -hls_time 1 -hls_playlist_type vod -hls_flags independent_segments \
  -hls_segment_filename hls/lo/seg_%03d.ts hls/lo/stream.m3u8
cat > hls/master.m3u8 <<'EOF'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-STREAM-INF:BANDWIDTH=2090000,AVERAGE-BANDWIDTH=1900000,RESOLUTION=640x360,FRAME-RATE=30.000,CODECS="avc1.4d401e,mp4a.40.2"
hi/stream.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=310000,AVERAGE-BANDWIDTH=290000,RESOLUTION=320x180,FRAME-RATE=30.000,CODECS="avc1.42c01e,mp4a.40.2"
lo/stream.m3u8
EOF

# HLS: separate audio rendition group.
ffmpeg -hide_banner -loglevel error -y -i sample.mp4 -map 0:v:0 -c:v copy -f hls -hls_time 1 -hls_playlist_type vod \
  -hls_segment_filename hls-alt/video/seg_%03d.ts hls-alt/video/stream.m3u8
ffmpeg -hide_banner -loglevel error -y -i sample.mp4 -map 0:a:0 -c:a copy -f hls -hls_time 1 -hls_playlist_type vod \
  -hls_segment_filename hls-alt/audio/seg_%03d.ts hls-alt/audio/stream.m3u8
cat > hls-alt/master.m3u8 <<'EOF'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",LANGUAGE="zh",DEFAULT=YES,AUTOSELECT=YES,URI="audio/stream.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1995000,RESOLUTION=640x360,FRAME-RATE=30.000,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
video/stream.m3u8
EOF

# HLS: standard AES-128 encryption with a throwaway public test key.
head -c 16 /dev/urandom > hls-enc/key.bin
KEYINFO="$(mktemp)"
trap 'rm -f "$KEYINFO"' EXIT
printf 'key.bin\n%s\n' "$PWD/hls-enc/key.bin" > "$KEYINFO"
ffmpeg -hide_banner -loglevel error -y -i sample.mp4 -c copy -f hls -hls_time 1 -hls_playlist_type vod \
  -hls_key_info_file "$KEYINFO" -hls_segment_filename hls-enc/seg_%03d.ts hls-enc/stream.m3u8

# DASH: one video + one audio representation, SegmentTemplate with SegmentTimeline.
ffmpeg -hide_banner -loglevel error -y -i sample.mp4 -map 0:v:0 -map 0:a:0 -c copy -f dash -seg_duration 1 \
  -use_template 1 -use_timeline 1 -init_seg_name 'init-stream$RepresentationID$.m4s' \
  -media_seg_name 'chunk-stream$RepresentationID$-$Number%05d$.m4s' dash/manifest.mpd
echo "Fixtures regenerated under $MEDIA"
