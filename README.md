# HearMP4 (`hear-mp4`) — Instant Audio-Synced Video Player for VS Code

[English](README.md) | [简体中文](README.zh-CN.md)

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Zero Runtime Dependencies](https://img.shields.io/badge/dependencies-zero-brightgreen.svg)

VS Code's built-in media preview runs on open-source Electron/Chromium, which **does not bundle proprietary `AAC` / `AC3` audio decoders**—causing 99% of standard `.mp4` and `.mov` videos to play **completely silent** inside VS Code.

**HearMP4** replaces the default `.mp4`, `.mov`, `.m4v`, and `.mkv` preview with a **0 ms zero-wait** audio-synced player:

## How It Stays Instant

1. **Zero-subprocess ~1 ms `moov` sniffer**: Reads only the MP4/MOV `moov` metadata header in pure Node.js (skipping `mdat` video bytes completely).
2. **`0 ms` first-frame video paint**: Paints `<video>` immediately using the original file—no loading spinner, no 100 MB video file copying.
3. **~200 ms background sidecar WAV attach**:
   - If the video already uses Chromium-native audio (`MP3`, `Opus`, `Vorbis`, `FLAC`, `PCM`) or has no audio track, **zero FFmpeg processes are spawned**.
   - If the video carries `AAC` / `AC3` audio, FFmpeg (`-vn -ac 2 -c:a pcm_s16le`) decodes **only the audio track** into an auto-pruned temp WAV cache in ~0.2 s and locks it to `<video>` playback, scrubbing, speed, and volume—**never modifying your source file**.
   - Falls back to ultrafast `H.264` transcoding automatically only when opening non-Chromium video codecs such as `HEVC / H.265`.

## Built-in Review Controls

- **Frame-by-frame stepping**: `-1帧` / `+1帧` buttons or `,` / `.` hotkeys
- **Playback speed & loop**: `0.5x` – `2.0x` + one-click loop toggle
- **Exact timestamp copy**: Copy current timestamp (`14.17s`) to clipboard for editing feedback
- **Live hot-reload**: Automatically refreshes while preserving playback position when a render script updates the video on disk

## FFmpeg Discovery

HearMP4 automatically locates `ffmpeg` with zero configuration from:
1. `hearMp4.ffmpegPath` user setting (optional)
2. Local Python `imageio_ffmpeg` binary (`pip install imageio-ffmpeg`)
3. Winget / Scoop / Homebrew / system `PATH`

## Build & Install from Source

```bash
npm install
npm run package
code --install-extension hear-mp4-0.1.0.vsix --force
```

To ensure HearMP4 overrides VS Code's silent built-in media preview by default, add to your VS Code User `settings.json`:

```json
"workbench.editorAssociations": {
  "*.mp4": "hearMp4.player",
  "*.mov": "hearMp4.player",
  "*.m4v": "hearMp4.player",
  "*.mkv": "hearMp4.player"
}
```
