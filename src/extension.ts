import * as crypto from 'crypto';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

interface MoovInfo {
  hasAudio: boolean;
  nativeAudio: boolean;
  isHevc: boolean;
  label: string;
}

const CACHE_DIR = path.join(os.tmpdir(), 'hear-mp4-cache');
const MAX_CACHE_FILES = 24;
let cachedFfmpeg: string | null | undefined;
const inFlightJobs = new Map<string, Promise<string>>();

/** 1. Fast FFmpeg discovery: check local files first (<0.2 ms) before spawning PATH lookup. */
async function resolveFfmpeg(customPath?: string): Promise<string | null> {
  if (customPath && fs.existsSync(customPath)) return customPath;
  if (cachedFfmpeg !== undefined) return cachedFfmpeg;

  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pyRoot = path.join(localApp, 'Programs', 'Python');
    if (fs.existsSync(pyRoot)) {
      for (const sub of fs.readdirSync(pyRoot).sort().reverse()) {
        const binDir = path.join(pyRoot, sub, 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries');
        if (fs.existsSync(binDir)) {
          const hit = fs.readdirSync(binDir).filter((f) => f.startsWith('ffmpeg-') && f.endsWith('.exe')).sort().reverse()[0];
          if (hit) return (cachedFfmpeg = path.join(binDir, hit));
        }
      }
    }
    for (const p of [
      path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
      'C:\\ffmpeg\\bin\\ffmpeg.exe'
    ]) {
      if (fs.existsSync(p)) return (cachedFfmpeg = p);
    }
  } else {
    for (const p of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
      if (fs.existsSync(p)) return (cachedFfmpeg = p);
    }
  }

  const cmd = process.platform === 'win32' ? 'where' : 'which';
  cachedFfmpeg = await new Promise<string | null>((resolve) => {
    execFile(cmd, ['ffmpeg'], { timeout: 2000 }, (err, out) => {
      const first = !err && out ? out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s)) : undefined;
      resolve(first || null);
    });
  });
  return cachedFfmpeg;
}

/** 2. Zero-subprocess ~1 ms MP4/MOV moov box sniffer (skips mdat without reading video bytes). */
function inspectMoov(filePath: string): MoovInfo {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.webm') return { hasAudio: true, nativeAudio: true, isHevc: false, label: 'WebM 原生有声' };
  if (ext === '.mkv') return { hasAudio: true, nativeAudio: false, isHevc: false, label: 'MKV 音轨直解' };

  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= stat.size) {
      const n = fs.readSync(fd, hdr, 0, Math.min(16, stat.size - pos), pos);
      if (n < 8) break;
      let sz = hdr.readUInt32BE(0);
      const type = hdr.toString('latin1', 4, 8);
      let hLen = 8;
      if (sz === 1 && n >= 16) {
        sz = Number(hdr.readBigUInt64BE(8));
        hLen = 16;
      } else if (sz === 0) {
        sz = stat.size - pos;
      }
      if (sz < hLen) break;

      if (type === 'moov') {
        const buf = Buffer.alloc(Math.min(sz - hLen, 4 * 1024 * 1024));
        fs.readSync(fd, buf, 0, buf.length, pos + hLen);
        const hasAudio = buf.includes('soun');
        const isHevc = buf.includes('hvc1') || buf.includes('hev1');
        if (!hasAudio) return { hasAudio: false, nativeAudio: true, isHevc, label: '无音轨' };
        if (buf.includes('.mp3') || buf.includes('Opus') || buf.includes('fLaC') || buf.includes('sowt') || buf.includes('twos')) {
          return { hasAudio: true, nativeAudio: true, isHevc, label: '原生有声秒开' };
        }
        if (buf.includes('mp4a')) {
          let idx = 0;
          while ((idx = buf.indexOf('esds', idx)) !== -1) {
            const sl = buf.subarray(idx, Math.min(buf.length, idx + 64));
            for (let k = 8; k < sl.length - 5; k++) {
              if (sl[k] === 0x04) {
                let p = k + 1;
                while (p < sl.length - 2 && (sl[p] & 0x80)) p++;
                if (sl[p + 1] === 0x6b || sl[p + 1] === 0x69) {
                  return { hasAudio: true, nativeAudio: true, isHevc, label: 'MP3 原生秒开' };
                }
                break;
              }
            }
            idx += 4;
          }
          return { hasAudio: true, nativeAudio: false, isHevc, label: 'AAC 音轨直解' };
        }
        return { hasAudio: true, nativeAudio: false, isHevc, label: '音轨直解' };
      }
      pos += sz;
    }
  } catch {
    // fallback below
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return { hasAudio: true, nativeAudio: false, isHevc: false, label: '音轨直解' };
}

/** 3. Extract audio-only PCM WAV (~0.2 s, zero video copy!) or fallback H.264 transcode for HEVC. */
async function runCachedFfmpeg(srcPath: string, ffmpegExe: string, fullVideoTranscode: boolean): Promise<string> {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const st = fs.statSync(srcPath);
  const modeKey = fullVideoTranscode ? 'av' : 'wav';
  const hash = crypto.createHash('sha1').update(`${path.resolve(srcPath)}|${st.mtimeMs}|${st.size}|${modeKey}`).digest('hex').slice(0, 18);
  const ext = fullVideoTranscode ? '.mp4' : '.wav';
  const outPath = path.join(CACHE_DIR, `${hash}${ext}`);

  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 128) return outPath;
  const inflight = inFlightJobs.get(outPath);
  if (inflight) return inflight;

  const job = new Promise<string>((resolve, reject) => {
    const tmp = `${outPath}.tmp_${process.pid}${ext}`;
    const args = fullVideoTranscode
      ? ['-y', '-loglevel', 'error', '-i', srcPath, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame', '-q:a', '3', '-movflags', '+faststart', tmp]
      : ['-y', '-loglevel', 'error', '-i', srcPath, '-vn', '-ac', '2', '-c:a', 'pcm_s16le', tmp];

    execFile(ffmpegExe, args, { timeout: 120000 }, (err, _out, stderr) => {
      if (err) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
        reject(new Error(stderr || err.message));
        return;
      }
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
        fs.renameSync(tmp, outPath);
      } catch {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      pruneCache(outPath);
      resolve(outPath);
    });
  }).finally(() => inFlightJobs.delete(outPath));

  inFlightJobs.set(outPath, job);
  return job;
}

function pruneCache(keepPath: string): void {
  try {
    const entries = fs.readdirSync(CACHE_DIR)
      .map((f) => { const full = path.join(CACHE_DIR, f); return { full, mtime: fs.statSync(full).mtimeMs }; })
      .sort((a, b) => b.mtime - a.mtime);
    entries.slice(MAX_CACHE_FILES).forEach((e) => {
      if (e.full !== keepPath) try { fs.unlinkSync(e.full); } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
}

/** 4. Zero-wait Custom Readonly Editor: paints <video> at 0 ms and attaches sidecar WAV asynchronously. */
class HearMp4Provider implements vscode.CustomReadonlyEditorProvider {
  public static readonly viewType = 'hearMp4.player';

  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: () => {} };
  }

  async resolveCustomEditor(doc: vscode.CustomDocument, panel: vscode.WebviewPanel): Promise<void> {
    const srcPath = doc.uri.fsPath;
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.dirname(srcPath)), vscode.Uri.file(CACHE_DIR)]
    };

    let disposed = false;
    let resumeAt = 0;

    const mountPlayer = (preserveTime: boolean) => {
      if (disposed || !fs.existsSync(srcPath)) return;
      const cfg = vscode.workspace.getConfiguration('hearMp4');
      const autoplay = cfg.get<boolean>('autoplay', false);
      const fps = cfg.get<number>('defaultFps', 24);
      const customFfmpeg = cfg.get<string>('ffmpegPath', '');

      const info = inspectMoov(srcPath);
      const rawUri = `${panel.webview.asWebviewUri(doc.uri).toString()}?v=${Date.now()}`;

      panel.webview.html = buildHtml(
        panel.webview,
        path.basename(srcPath),
        info.isHevc ? '' : rawUri,
        info.nativeAudio ? `🔊 ${info.label}` : '⏳ 正在挂载音轨...',
        fps,
        autoplay,
        preserveTime ? resumeAt : 0
      );

      if (info.isHevc || !info.nativeAudio) {
        const t0 = Date.now();
        void (async () => {
          const ff = await resolveFfmpeg(customFfmpeg);
          if (!ff || disposed) {
            if (!disposed) void panel.webview.postMessage({ type: 'badge', text: '⚠ 未检测到 FFmpeg (静音)' });
            return;
          }
          try {
            const out = await runCachedFfmpeg(srcPath, ff, info.isHevc);
            if (disposed) return;
            const uri = `${panel.webview.asWebviewUri(vscode.Uri.file(out)).toString()}?v=${Date.now()}`;
            const ms = Date.now() - t0;
            if (info.isHevc) {
              void panel.webview.postMessage({ type: 'replaceVideo', url: uri, badge: `🔊 HEVC 已转码 (${ms}ms)` });
            } else {
              void panel.webview.postMessage({ type: 'attachAudio', url: uri, badge: `🔊 ${info.label} (${ms}ms)` });
            }
          } catch {
            if (!disposed) void panel.webview.postMessage({ type: 'badge', text: '🔇 原片无音轨' });
          }
        })();
      }
    };

    panel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;
      if (msg.type === 'time') resumeAt = msg.t || 0;
      else if (msg.type === 'copy') {
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.setStatusBarMessage(`已复制视频时间点: ${msg.text}`, 2200);
      } else if (msg.type === 'external') {
        await vscode.env.openExternal(doc.uri);
      } else if (msg.type === 'videoError') {
        const ff = await resolveFfmpeg(vscode.workspace.getConfiguration('hearMp4').get<string>('ffmpegPath', ''));
        if (ff && !disposed) {
          const out = await runCachedFfmpeg(srcPath, ff, true);
          if (!disposed) {
            const uri = `${panel.webview.asWebviewUri(vscode.Uri.file(out)).toString()}?v=${Date.now()}`;
            void panel.webview.postMessage({ type: 'replaceVideo', url: uri, badge: '🔊 兼容转码直放' });
          }
        }
      }
    }, undefined, this.context.subscriptions);

    let timer: NodeJS.Timeout | undefined;
    fs.watchFile(srcPath, { interval: 1000 }, (c, p) => {
      if (c.mtimeMs !== p.mtimeMs || c.size !== p.size) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { if (!disposed && fs.existsSync(srcPath) && fs.statSync(srcPath).size > 1024) mountPlayer(true); }, 400);
      }
    });

    panel.onDidDispose(() => {
      disposed = true;
      if (timer) clearTimeout(timer);
      fs.unwatchFile(srcPath);
    });

    mountPlayer(false);
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildHtml(wv: vscode.Webview, name: string, src: string, badge: string, fps: number, autoplay: boolean, resumeAt: number): string {
  const csp = `default-src 'none'; media-src ${wv.cspSource} blob: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';`;
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: flex; flex-direction: column; background: #0d1017; color: #e5e9f0; font-family: system-ui, -apple-system, sans-serif; overflow: hidden; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 14px; background: #161b26; border-bottom: 1px solid #262e40; font-size: 12px; flex-wrap: wrap; }
  .row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .name { font-weight: 600; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge { padding: 2px 9px; border-radius: 99px; background: rgba(76,201,138,.15); color: #7ee2b0; border: 1px solid rgba(76,201,138,.32); font-size: 11.5px; }
  button, select { background: #232b3d; color: #e5e9f0; border: 1px solid #34405a; border-radius: 6px; padding: 3px 8px; font-size: 12px; cursor: pointer; }
  button:hover, select:hover { background: #2e3951; }
  button.on { background: #36527a; border-color: #6ea4f4; }
  .tm { font-family: Consolas, monospace; color: #9ec5ff; min-width: 62px; text-align: right; }
  .stage { flex: 1; display: flex; align-items: center; justify-content: center; padding: 10px; min-height: 0; }
  video { max-width: 100%; max-height: 100%; border-radius: 6px; background: #000; box-shadow: 0 8px 28px rgba(0,0,0,.55); }
</style></head>
<body>
  <div class="bar">
    <div class="row"><span class="name" title="${esc(name)}">${esc(name)}</span><span class="badge" id="bdg">${esc(badge)}</span></div>
    <div class="row">
      <span class="tm" id="tm">00.00s</span>
      <button id="pf" title="上一帧 (,)">⏮ -1帧</button>
      <button id="nf" title="下一帧 (.)">+1帧 ⏭</button>
      <select id="sp"><option value="0.5">0.5x</option><option value="0.75">0.75x</option><option value="1" selected>1.0x</option><option value="1.25">1.25x</option><option value="1.5">1.5x</option><option value="2">2.0x</option></select>
      <button id="lp">🔁 循环</button>
      <button id="cp">📋 复制秒数</button>
      <button id="ex">↗ 外部打开</button>
    </div>
  </div>
  <div class="stage"><video id="v" controls preload="auto" ${autoplay ? 'autoplay' : ''} ${src ? `src="${src}"` : ''}></video><audio id="a" preload="auto"></audio></div>
  <script>
    const vscode = acquireVsCodeApi(), v = document.getElementById('v'), a = document.getElementById('a'), bdg = document.getElementById('bdg'), tm = document.getElementById('tm');
    const step = 1 / ${fps > 0 ? fps : 24}, resume = ${resumeAt > 0 ? resumeAt : 0};
    let hasSidecar = false, fallbackSent = false;

    v.addEventListener('loadedmetadata', () => { if (resume > 0 && resume < v.duration) v.currentTime = resume; });
    v.addEventListener('error', () => { if (!fallbackSent && v.getAttribute('src')) { fallbackSent = true; bdg.textContent = '⏳ 视频流转码中...'; vscode.postMessage({ type: 'videoError' }); } });

    const sync = (forceSeek) => {
      if (!hasSidecar) return;
      if ((v.webkitAudioDecodedByteCount || 0) > 0) { hasSidecar = false; a.pause(); a.removeAttribute('src'); return; }
      a.playbackRate = v.playbackRate; a.volume = v.volume; a.muted = v.muted;
      if (forceSeek || Math.abs(a.currentTime - v.currentTime) > 0.045) a.currentTime = v.currentTime;
      if (!v.paused && a.paused) a.play().catch(() => {});
      else if (v.paused && !a.paused) a.pause();
    };
    ['play', 'playing', 'pause', 'waiting', 'ratechange', 'volumechange'].forEach((ev) => v.addEventListener(ev, () => sync(false)));
    ['seeking', 'seeked'].forEach((ev) => v.addEventListener(ev, () => sync(true)));
    v.addEventListener('timeupdate', () => { const t = v.currentTime || 0; tm.textContent = t.toFixed(2) + 's'; vscode.postMessage({ type: 'time', t }); sync(false); });

    window.addEventListener('message', ({ data }) => {
      if (!data) return;
      if (data.badge) bdg.textContent = data.badge;
      if (data.type === 'attachAudio') { hasSidecar = true; a.src = data.url; a.load(); sync(true); }
      else if (data.type === 'replaceVideo') { hasSidecar = false; a.pause(); a.removeAttribute('src'); fallbackSent = true; v.src = data.url; v.load(); }
    });

    document.getElementById('pf').onclick = () => { v.pause(); v.currentTime = Math.max(0, v.currentTime - step); };
    document.getElementById('nf').onclick = () => { v.pause(); v.currentTime = Math.min(v.duration || 1e9, v.currentTime + step); };
    document.getElementById('sp').onchange = (e) => { v.playbackRate = +e.target.value || 1; };
    const lp = document.getElementById('lp'); lp.onclick = () => { v.loop = !v.loop; lp.classList.toggle('on', v.loop); };
    document.getElementById('cp').onclick = () => vscode.postMessage({ type: 'copy', text: (v.currentTime || 0).toFixed(2) + 's' });
    document.getElementById('ex').onclick = () => vscode.postMessage({ type: 'external' });
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space') { e.preventDefault(); v.paused ? v.play() : v.pause(); }
      else if (e.key === ',') { e.preventDefault(); v.pause(); v.currentTime = Math.max(0, v.currentTime - step); }
      else if (e.key === '.') { e.preventDefault(); v.pause(); v.currentTime = Math.min(v.duration || 1e9, v.currentTime + step); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); v.currentTime = Math.max(0, v.currentTime - 2); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 2); }
    });
  </script>
</body></html>`;
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(HearMp4Provider.viewType, new HearMp4Provider(context), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false
    }),
    vscode.commands.registerCommand('hearMp4.openWithHearMp4', async (uri?: vscode.Uri) => {
      const target = uri || vscode.window.activeTextEditor?.document.uri;
      if (target) await vscode.commands.executeCommand('vscode.openWith', target, HearMp4Provider.viewType);
    }),
    vscode.commands.registerCommand('hearMp4.clearCache', () => {
      let n = 0;
      if (fs.existsSync(CACHE_DIR)) {
        for (const f of fs.readdirSync(CACHE_DIR)) {
          try { fs.unlinkSync(path.join(CACHE_DIR, f)); n++; } catch { /* ignore */ }
        }
      }
      vscode.window.showInformationMessage(`HearMP4 已清理 ${n} 个视频音轨缓存文件。`);
    })
  );
}

export function deactivate(): void {}
