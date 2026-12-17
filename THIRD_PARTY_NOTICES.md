# Third-party notices

This project's own code is licensed under the MIT License (see [LICENSE](LICENSE)).

## Bundled at runtime

### Mediabunny 1.66.7

- Project: https://github.com/Vanilagy/mediabunny
- License: Mozilla Public License 2.0 (MPL-2.0)
- File distributed unmodified: `extension/vendor/mediabunny.mjs` (from `dist/bundles/mediabunny.min.mjs` of npm package `mediabunny@1.66.7`).
- License text: `extension/vendor/MEDIABUNNY-LICENSE.txt`.
- Source for the MPL-covered code is available from the upstream repository and the published npm package. The build script verifies the vendored file matches the installed package.

## Development and test dependencies (not part of the extension zip)

### playwright-core 1.66.0

- Project: https://github.com/microsoft/playwright
- License: Apache-2.0
- Used only to drive a real Chromium instance during automated tests over CDP.

### @xmldom/xmldom 0.9.x

- Project: https://github.com/xmldom/xmldom
- License: MIT
- Used only by Node unit tests as a DOMParser implementation for exercising the MPD parser.

### MediaBunny package (node_modules)

- Listed as a development dependency so `npm run build` can verify the vendored bundle and reproduce it. The runtime copy is already included under `extension/vendor/`.

## Test fixtures and tools

- All HTML/CSS/JS test pages, poster artwork and icons in this repository were created for this project.
- The short audio/video fixtures under `tests/fixtures/media` were generated locally with ffmpeg's synthetic `testsrc2` and `sine` sources (H.264/AAC, HLS TS, HLS with a separate audio rendition, AES-128-encrypted HLS with a test key, and single-period DASH). They contain no third-party footage or music.
- ffmpeg/ffprobe are used only during development/testing and are not redistributed by this project.
