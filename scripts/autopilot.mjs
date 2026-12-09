import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const OUT_DIR = path.resolve('output');
const MEDIA_DIR = path.join(OUT_DIR, 'evidence');
const CLIPS_DIR = path.join(OUT_DIR, 'clips');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });

const CHANNEL_NAME = process.env.CHANNEL_NAME || "ZeroDay Files";
const CHANNEL_HANDLE = process.env.CHANNEL_HANDLE || "@ZeroDayFilesHQ";
const CHANNEL_NICHE = process.env.CHANNEL_NICHE || "True-Crime Cyber Heists, Corporate Data Breaches & Digital Forensics";
const VOICE_NAME = process.env.VOICE_NAME || "Charon";
const DEFAULT_VISIBILITY = process.env.DEFAULT_VISIBILITY || "public";
const EVENT_SCHEDULE = (process.env.GITHUB_EVENT_SCHEDULE || '').trim();
const LONG_CRONS = (process.env.LONG_CRONS || process.env.LONG_CRON || '').split(',').map((s) => s.trim()).filter(Boolean);
const PUBLISH_CRONS = (process.env.PUBLISH_CRONS || '').split(',').map((s) => s.trim()).filter(Boolean);
const IS_PRIME_PUBLISH_RUN = Boolean(EVENT_SCHEDULE && PUBLISH_CRONS.includes(EVENT_SCHEDULE));
const AUTO_SCHEDULE_FORMAT = EVENT_SCHEDULE && LONG_CRONS.includes(EVENT_SCHEDULE) ? 'long-16x9' : 'short-9x16';
const VIDEO_FORMAT = process.env.VIDEO_FORMAT || (EVENT_SCHEDULE ? AUTO_SCHEDULE_FORMAT : 'short-9x16');
const CUSTOM_TOPIC = process.env.CUSTOM_TOPIC || '';

const WIKI_UA = `TubeForgeDocumentaryEngine/3.0 (${CHANNEL_HANDLE}; automated documentary research)`;
const PEXELS_API_KEY = (process.env.PEXELS_API_KEY || '').trim();
const FALLBACK_EVIDENCE_QUERIES = [
  'server room data center rack',
  'Wall Street New York financial district night',
  'cybersecurity computer code screen terminal',
  'bank vault security steel door',
  'FBI headquarters Washington building',
  'courtroom gavel justice law',
  'fiber optic network cables hardware',
  'stock exchange trading floor',
  'surveillance security camera night',
  'cryptocurrency bitcoin hardware ledger',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sanitizeDrawtext(str, maxLen = 40) {
  return String(str || '')
    .replace(/[^a-zA-Z0-9 @.,#&$/+\-_|()]/g, '')
    .replace(/[:'"\\%]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function runWithRetryAndFallback(models, label, fn) {
  let lastErr;
  for (let round = 1; round <= 4; round++) {
    for (const model of models) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          console.log(`  -> Trying ${label} with ${model} (round ${round}/4, attempt ${attempt}/3)...`);
          return await fn(model);
        } catch (err) {
          lastErr = err;
          const status = err?.status || err?.code || '';
          const msg = String(err?.message || err);
          const retryable = status === 503 || status === 429 || status === 500 || /503|429|UNAVAILABLE|high demand|overloaded|fetch failed/i.test(msg);
          console.warn(`  !! ${model} failed (attempt ${attempt}/3): ${msg.slice(0, 180)}`);
          if (!retryable) break;
          if (attempt < 3) {
            const waitSec = attempt * 15 + Math.floor(Math.random() * 5);
            console.log(`  -> Waiting ${waitSec}s before retry...`);
            await sleep(waitSec * 1000);
          }
        }
      }
      console.log(`  -> Switching to next fallback model for ${label}...`);
    }
    if (round < 4) {
      const coolSec = 40 + round * 15;
      console.log(`  -> High demand spike detected; cooling down ${coolSec}s before round ${round + 1}/4...`);
      await sleep(coolSec * 1000);
    }
  }
  throw lastErr;
}

async function fetchRecentReleases() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return [];
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function fetchRecentReleaseTitles(releases) {
  return (releases || []).map((r) => String(r.name || '')).filter(Boolean);
}

function alreadyPublishedFormatRecently(releases, isShort, hoursWindow = 14) {
  const prefix = isShort ? 'short-' : 'long-';
  const cutoffMs = Date.now() - hoursWindow * 3600 * 1000;
  return (releases || []).some((r) => {
    const createdMs = Date.parse(r.created_at || '');
    if (!Number.isFinite(createdMs) || createdMs < cutoffMs) return false;
    const tag = String(r.tag_name || '');
    return tag.startsWith(prefix) || (isShort && tag.startsWith('episode-'));
  });
}

async function searchPexelsVideo(query, isShort, usedUrls) {
  if (!PEXELS_API_KEY) return null;
  const cleanQ = String(query || '').replace(/[^a-zA-Z0-9 -]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return null;
  try {
    const orientation = isShort ? 'portrait' : 'landscape';
    const url = `https://api.pexels.com/videos/search?query=${encodeURIComponent(cleanQ)}&orientation=${orientation}&per_page=8&size=medium`;
    const res = await fetch(url, { headers: { Authorization: PEXELS_API_KEY } });
    if (!res.ok) return null;
    const data = await res.json();
    for (const v of data?.videos || []) {
      const files = (v.video_files || [])
        .filter((f) => f.file_type === 'video/mp4' && f.width >= 640 && f.width <= 1920 && f.link)
        .sort((a, b) => Math.abs((b.width || 0) - 1080) - Math.abs((a.width || 0) - 1080));
      const pick = files[0];
      if (pick && !usedUrls.has(pick.link)) {
        return { url: pick.link, kind: 'video', ext: 'mp4', credit: `Pexels Video #${v.id} (${cleanQ})` };
      }
    }
  } catch {}
  return null;
}

async function searchWikimediaVideo(query, usedUrls) {
  const cleanQ = String(query || '').replace(/[^a-zA-Z0-9 -]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return null;
  try {
    const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent('filetype:video ' + cleanQ)}&gsrnamespace=6&gsrlimit=8&prop=imageinfo&iiprop=url|size|mime&format=json`;
    const res = await fetch(url, { headers: { 'User-Agent': WIKI_UA } });
    if (!res.ok) return null;
    const data = await res.json();
    const pages = Object.values(data?.query?.pages || {});
    for (const p of pages) {
      const info = p?.imageinfo?.[0];
      if (!info) continue;
      const mime = String(info.mime || '');
      const src = info.url;
      const size = Number(info.size || 0);
      if (
        (mime.includes('webm') || mime.includes('mp4')) &&
        src && size > 150000 && size < 28 * 1024 * 1024 &&
        !usedUrls.has(src)
      ) {
        const ext = mime.includes('mp4') ? 'mp4' : 'webm';
        return { url: src, kind: 'video', ext, credit: String(p.title || cleanQ).replace(/^File:/i, '') };
      }
    }
  } catch {}
  return null;
}

async function searchWikimediaEvidence(query, usedUrls) {
  const cleanQ = String(query || '').replace(/[^a-zA-Z0-9 -]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanQ) return null;
  const bannedPattern = /logo|icon|flag|map|coat_of_arms|svg|symbol|diagram|chart|signature|museum|antique|vintage_19|xerox_alto|enigma|statue|painting|drawing|cartoon/i;

  // 1) Try Wikipedia lead documentary photograph first (best for real banks, people, landmarks, incidents)
  try {
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(cleanQ)}&gsrlimit=5&prop=pageimages&piprop=thumbnail|original&pithumbsize=1600&format=json`;
    const res = await fetch(wikiUrl, { headers: { 'User-Agent': WIKI_UA } });
    if (res.ok) {
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});
      for (const p of pages) {
        const src = p?.thumbnail?.source || p?.original?.source;
        const w = p?.thumbnail?.width || p?.original?.width || 0;
        if (src && w >= 500 && /\.(jpe?g|png)(\?|$)/i.test(src) && !bannedPattern.test(src) && !bannedPattern.test(p.title || '') && !usedUrls.has(src)) {
          return { url: src, kind: 'image', ext: src.toLowerCase().includes('.png') ? 'png' : 'jpg', credit: p.title || cleanQ };
        }
      }
    }
  } catch {}

  // 2) Search Wikimedia Commons real archival photography
  try {
    const commonsUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent('filetype:bitmap ' + cleanQ)}&gsrnamespace=6&gsrlimit=12&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1600&format=json`;
    const res = await fetch(commonsUrl, { headers: { 'User-Agent': WIKI_UA } });
    if (res.ok) {
      const data = await res.json();
      const pages = Object.values(data?.query?.pages || {});
      for (const p of pages) {
        const info = p?.imageinfo?.[0];
        if (!info) continue;
        const mime = String(info.mime || '');
        const src = info.thumburl || info.url;
        const w = info.thumbwidth || info.width || 0;
        const h = info.thumbheight || info.height || 0;
        if (
          (mime === 'image/jpeg' || mime === 'image/png') &&
          src && w >= 600 && h >= 400 &&
          !bannedPattern.test(p.title || '') &&
          !usedUrls.has(src)
        ) {
          return { url: src, kind: 'image', ext: mime === 'image/png' ? 'png' : 'jpg', credit: String(p.title || cleanQ).replace(/^File:/i, '') };
        }
      }
    }
  } catch {}

  return null;
}

async function downloadEvidenceAsset(scene, index, isShort, usedUrls) {
  const preferVideo = scene.visualType === 'video_broll';
  const queries = [
    scene.searchQuery,
    scene.fallbackQuery,
    FALLBACK_EVIDENCE_QUERIES[index % FALLBACK_EVIDENCE_QUERIES.length],
    FALLBACK_EVIDENCE_QUERIES[(index + 3) % FALLBACK_EVIDENCE_QUERIES.length],
  ].filter(Boolean);

  const tryFetchAsset = async (found) => {
    if (!found) return null;
    try {
      const res = await fetch(found.url, { headers: { 'User-Agent': WIKI_UA } });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 15000) return null;
      const outPath = path.join(MEDIA_DIR, `scene_${index}.${found.ext}`);
      fs.writeFileSync(outPath, buf);
      execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', outPath]);
      usedUrls.add(found.url);
      console.log(`  [Evidence ${index + 1}] Real ${found.kind.toUpperCase()} downloaded: ${found.credit.slice(0, 62)}`);
      return { path: outPath, kind: found.kind };
    } catch {
      return null;
    }
  };

  for (const query of queries) {
    if (preferVideo) {
      const pexels = await tryFetchAsset(await searchPexelsVideo(query, isShort, usedUrls));
      if (pexels) return pexels;
      const wikiVid = await tryFetchAsset(await searchWikimediaVideo(query, usedUrls));
      if (wikiVid) return wikiVid;
    }
    const wikiImg = await tryFetchAsset(await searchWikimediaEvidence(query, usedUrls));
    if (wikiImg) return wikiImg;
    if (!preferVideo) {
      const pexelsFallback = await tryFetchAsset(await searchPexelsVideo(query, isShort, usedUrls));
      if (pexelsFallback) return pexelsFallback;
    }
  }
  return null;
}

function ensureWavBuffer(rawBuf, sampleRate = 24000) {
  if (rawBuf.length >= 4 && rawBuf.subarray(0, 4).toString('ascii') === 'RIFF') {
    return rawBuf;
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + rawBuf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(rawBuf.length, 40);
  return Buffer.concat([header, rawBuf]);
}

function writeSrtFromScenes(scenes, totalDurationSec, srtPath) {
  const allWords = scenes
    .map((s) => String(s.narration || '').replace(/\[[^\]]*\]/g, ' '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const chunks = [];
  for (let i = 0; i < allWords.length; i += 4) {
    chunks.push(allWords.slice(i, i + 4).join(' '));
  }
  const step = Math.max(0.85, totalDurationSec / Math.max(1, chunks.length));
  const fmt = (s) => {
    const clamped = Math.max(0, s);
    const h = String(Math.floor(clamped / 3600)).padStart(2, '0');
    const m = String(Math.floor((clamped % 3600) / 60)).padStart(2, '0');
    const sec = String(Math.floor(clamped % 60)).padStart(2, '0');
    const ms = String(Math.floor((clamped % 1) * 1000)).padStart(3, '0');
    return `${h}:${m}:${sec},${ms}`;
  };
  const body = chunks
    .map((line, i) => `${i + 1}\n${fmt(i * step)} --> ${fmt(Math.min(totalDurationSec, (i + 1) * step))}\n${line}\n`)
    .join('\n');
  fs.writeFileSync(srtPath, body, 'utf8');
}

function renderDocumentarySceneClip({ asset, scene, index, durationSec, isShort, headline }) {
  const outW = isShort ? 1080 : 1920;
  const outH = isShort ? 1920 : 1080;
  const preW = Math.round(outW * 1.18);
  const preH = Math.round(outH * 1.18);
  const fps = 30;
  const frames = Math.max(30, Math.round(durationSec * fps));
  const clipPath = path.join(CLIPS_DIR, `clip_${index}.mp4`);

  const motion = scene.motion || ['zoom-in', 'pan-right', 'zoom-out', 'pan-left'][index % 4];
  let zExpr = `min(zoom+0.0009,1.12)`;
  let xExpr = `iw/2-(iw/zoom/2)`;
  let yExpr = `ih/2-(ih/zoom/2)`;
  if (motion === 'zoom-out') {
    zExpr = `max(1.12-0.0009*on,1.0)`;
  } else if (motion === 'pan-right') {
    zExpr = `1.10`;
    xExpr = `min((iw-iw/zoom)*on/${frames},iw-iw/zoom)`;
  } else if (motion === 'pan-left') {
    zExpr = `1.10`;
    xExpr = `max((iw-iw/zoom)*(1-on/${frames}),0)`;
  }

  const evidenceTag = sanitizeDrawtext(scene.evidenceTag || `EXHIBIT 0${index + 1} // VERIFIED RECORD`, 34).toUpperCase();
  const statText = sanitizeDrawtext(scene.statCallout || '', 22).toUpperCase();
  const hookText = index === 0 ? sanitizeDrawtext(headline, 28).toUpperCase() : '';
  const handleSafe = sanitizeDrawtext(CHANNEL_HANDLE, 28);

  const filters = [];
  if (asset?.kind === 'video') {
    filters.push(
      `scale=${outW}:${outH}:force_original_aspect_ratio=increase`,
      `crop=${outW}:${outH}`,
      `fps=${fps}`,
      `eq=contrast=1.08:saturation=0.82:brightness=-0.06`,
      `vignette=PI/4.5`
    );
  } else if (asset?.kind === 'image') {
    filters.push(
      `scale=${preW}:${preH}:force_original_aspect_ratio=increase`,
      `crop=${preW}:${preH}`,
      `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${outW}x${outH}:fps=${fps}`,
      `eq=contrast=1.10:saturation=0.78:brightness=-0.07`,
      `vignette=PI/4.2`,
      `noise=alls=4:allf=t+u`
    );
  } else {
    filters.push(`noise=alls=6:allf=t+u`, `vignette=PI/4`);
  }

  // Documentary dark cinematic header & lower gradient bands for human-edited readability
  const topBarH = isShort ? 250 : 140;
  const botBarH = isShort ? 500 : 250;
  filters.push(
    `drawbox=x=0:y=0:w=iw:h=${topBarH}:color=black@0.56:t=fill`,
    `drawbox=x=0:y=ih-${botBarH}:w=iw:h=${botBarH}:color=black@0.60:t=fill`,
    `drawbox=x=${isShort ? 54 : 72}:y=${isShort ? 132 : 54}:w=10:h=44:color=#DC2626@0.95:t=fill`,
    `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf:expansion=none:text='${evidenceTag}':fontcolor=#F8FAFC:fontsize=${isShort ? 25 : 24}:x=${isShort ? 78 : 96}:y=${isShort ? 142 : 64}`,
    `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf:expansion=none:text='REC | ${handleSafe}':fontcolor=#CBD5E1@0.88:fontsize=${isShort ? 22 : 20}:x=w-text_w-${isShort ? 54 : 72}:y=${isShort ? 76 : 66}`
  );

  if (hookText) {
    filters.push(
      `drawbox=x=${isShort ? 54 : 180}:y=${isShort ? 276 : 180}:w=iw-${isShort ? 108 : 360}:h=${isShort ? 116 : 112}:color=black@0.72:t=fill`,
      `drawbox=x=${isShort ? 54 : 180}:y=${isShort ? 276 : 180}:w=iw-${isShort ? 108 : 360}:h=6:color=#DC2626@0.95:t=fill`,
      `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:expansion=none:text='${hookText}':fontcolor=white:fontsize=${isShort ? 52 : 62}:x=(w-text_w)/2:y=${isShort ? 310 : 210}`
    );
  } else if (statText) {
    const statY = isShort ? 305 : 195;
    filters.push(
      `drawbox=x=${isShort ? 54 : 72}:y=${statY}:w=${isShort ? 440 : 420}:h=84:color=#0F172A@0.82:t=fill`,
      `drawbox=x=${isShort ? 54 : 72}:y=${statY}:w=8:h=84:color=#DC2626@0.95:t=fill`,
      `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:expansion=none:text='${statText}':fontcolor=#F8FAFC:fontsize=${isShort ? 44 : 44}:x=${isShort ? 80 : 98}:y=${statY + 19}`
    );
  }

  const inputArgs =
    asset?.kind === 'video'
      ? ['-stream_loop', '-1', '-i', asset.path]
      : asset?.kind === 'image'
        ? ['-i', asset.path]
        : ['-f', 'lavfi', '-i', `color=c=#0B1120:s=${outW}x${outH}:r=${fps}:d=${durationSec.toFixed(2)}`];

  execFileSync('ffmpeg', [
    '-y', ...inputArgs,
    '-vf', filters.join(','),
    '-t', durationSec.toFixed(2),
    '-r', String(fps),
    '-video_track_timescale', '30000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-an',
    clipPath,
  ], { stdio: 'pipe' });

  return clipPath;
}

function assembleDocumentaryMaster({ clipPaths, clipDurations, wavPath, srtPath, totalDurationSec, isShort, mp4Path }) {
  const xfadeDur = 0.35;
  const inputArgs = [];
  for (const cp of clipPaths) {
    inputArgs.push('-i', cp);
  }
  const voiceIdx = clipPaths.length;
  inputArgs.push('-i', wavPath);

  // Build smooth crossfade chain across all documentary scenes
  const vFilters = [];
  let currentLabel = '[0:v]';
  let elapsed = clipDurations[0];
  for (let i = 1; i < clipPaths.length; i++) {
    const offset = Math.max(0.1, elapsed - xfadeDur);
    const nextOut = i === clipPaths.length - 1 ? '[vxf]' : `[vx${i}]`;
    vFilters.push(`${currentLabel}[${i}:v]xfade=transition=fade:duration=${xfadeDur}:offset=${offset.toFixed(2)}${nextOut}`);
    currentLabel = nextOut;
    elapsed = offset + clipDurations[i];
  }
  const videoBeforeSubs = clipPaths.length === 1 ? '[0:v]' : '[vxf]';
  const subStyle = `FontName=DejaVu Sans,Bold=1,FontSize=${isShort ? 15 : 19},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BackColour=&H90000000,BorderStyle=1,Outline=2.5,Shadow=1,Alignment=2,MarginV=${isShort ? 78 : 42}`;
  vFilters.push(`${videoBeforeSubs}subtitles=output/captions.srt:force_style='${subStyle}'[vout]`);

  // Subtle dark investigative underscore drone mixed quietly (-24dB) under broadcast-normalized voiceover
  const durStr = totalDurationSec.toFixed(2);
  const fadeOutStart = Math.max(0, totalDurationSec - 2.2).toFixed(2);
  const aFilters = [
    `sine=frequency=55:sample_rate=48000:duration=${durStr},volume=0.055[d1]`,
    `sine=frequency=82.41:sample_rate=48000:duration=${durStr},volume=0.035[d2]`,
    `anoisesrc=color=brown:sample_rate=48000:duration=${durStr},lowpass=f=220,volume=0.045[d3]`,
    `[d1][d2][d3]amix=inputs=3:normalize=0,afade=t=in:st=0:d=1.5,afade=t=out:st=${fadeOutStart}:d=2.0[bed]`,
    `[${voiceIdx}:a]aresample=48000,highpass=f=75,acompressor=threshold=-18dB:ratio=3:attack=10:release=120,volume=1.35[vox]`,
    `[vox][bed]amix=inputs=2:duration=first:dropout_transition=2,loudnorm=I=-14:TP=-1.5:LRA=11[aout]`,
  ];

  const filterComplex = [...vFilters, ...aFilters].join(';');

  execFileSync('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30', '-movflags', '+faststart',
    '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
    '-shortest',
    mp4Path,
  ], { stdio: 'inherit' });
}

async function uploadReleaseBundle({ mp4Path, title, isShort, queueForPrimeTime, buildPayload }) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) {
    throw new Error('GITHUB_TOKEN or GITHUB_REPOSITORY not available.');
  }
  const tag = `${isShort ? 'short' : 'long'}-ep-${process.env.GITHUB_RUN_NUMBER || Date.now()}-${Date.now().toString().slice(-4)}`;
  const statusMarker = queueForPrimeTime ? 'STATUS:QUEUED_FOR_UK_USA_PRIME' : 'STATUS:PUBLISHED_IMMEDIATE';
  const createRes = await fetch(`https://api.github.com/repos/${repo}/releases`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      tag_name: tag,
      name: title.slice(0, 80),
      body: `${statusMarker}\nAuto-produced documentary episode by TubeForge 24/7 Autopilot.`,
      draft: false,
      prerelease: false,
    }),
  });
  if (!createRes.ok) {
    throw new Error(`GitHub Release creation failed: ${createRes.status} ${await createRes.text()}`);
  }
  const release = await createRes.json();
  const uploadBase = String(release.upload_url).replace(/\{[^}]*\}$/, '');
  const fileName = 'zeroday-video.mp4';
  const fileBuf = fs.readFileSync(mp4Path);

  const assetRes = await fetch(`${uploadBase}?name=${encodeURIComponent(fileName)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'video/mp4',
    },
    body: fileBuf,
  });
  if (!assetRes.ok) {
    throw new Error(`GitHub Release asset upload failed: ${assetRes.status} ${await assetRes.text()}`);
  }
  const asset = await assetRes.json();
  const videoUrl = String(asset.browser_download_url);
  const webhookPayload = buildPayload(videoUrl);

  // Attach webhook-payload.json so Stage 2 (UK+USA Prime-Time Publish) can fire instantly with ZERO Gemini calls
  const payloadRes = await fetch(`${uploadBase}?name=webhook-payload.json`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(webhookPayload, null, 2),
  });
  if (!payloadRes.ok) {
    throw new Error(`GitHub Release payload upload failed: ${payloadRes.status} ${await payloadRes.text()}`);
  }

  return { videoUrl, webhookPayload, releaseId: release.id };
}

async function dispatchQueuedPrimeTimeRelease(recentReleases, isShort) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!process.env.MAKE_WEBHOOK_URL) {
    throw new Error('Missing MAKE_WEBHOOK_URL secret in GitHub Repository Secrets.');
  }
  const prefix = isShort ? 'short-' : 'long-';
  const queued = (recentReleases || []).find(
    (r) =>
      String(r.tag_name || '').startsWith(prefix) &&
      String(r.body || '').includes('STATUS:QUEUED_FOR_UK_USA_PRIME')
  );
  if (!queued) {
    console.log(`[UK/USA PRIME PUBLISH] No queued ${VIDEO_FORMAT} episode waiting to publish right now.`);
    return;
  }
  const payloadAsset = (queued.assets || []).find((a) => a.name === 'webhook-payload.json');
  if (!payloadAsset?.browser_download_url) {
    throw new Error(`Queued release ${queued.tag_name} is missing webhook-payload.json.`);
  }
  console.log(`[UK/USA PRIME PUBLISH] Dispatching pre-rendered episode "${queued.name}" at UK/USA peak hour...`);
  const payloadRes = await fetch(payloadAsset.browser_download_url);
  if (!payloadRes.ok) {
    throw new Error(`Failed to download queued payload: HTTP ${payloadRes.status}`);
  }
  const webhookPayload = await payloadRes.json();
  webhookPayload.createdAt = new Date().toISOString();

  const hookRes = await fetch(process.env.MAKE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(webhookPayload),
  });
  if (!hookRes.ok) {
    throw new Error(`Make.com webhook responded with HTTP ${hookRes.status}`);
  }

  if (token && repo && queued.id) {
    await fetch(`https://api.github.com/repos/${repo}/releases/${queued.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        body: `STATUS:PUBLISHED_UK_USA_PRIME (${new Date().toISOString()})\nPublished live at UK/USA prime time by TubeForge 24/7 Autopilot.`,
      }),
    });
  }
  console.log(`SUCCESS! Published "${queued.name}" LIVE across all linked platforms at UK/USA Prime Time!`);
}

async function main() {
  const recentReleases = await fetchRecentReleases();
  const isShort = VIDEO_FORMAT !== 'long-16x9';

  // STAGE 2: Instant UK + USA Prime-Time Dispatch (Zero Gemini API calls -> 0% 503 risk!)
  if (IS_PRIME_PUBLISH_RUN) {
    await dispatchQueuedPrimeTimeRelease(recentReleases, isShort);
    return;
  }

  // STAGE 1: Off-Peak Autonomous Video Production
  if (EVENT_SCHEDULE && alreadyPublishedFormatRecently(recentReleases, isShort, 14)) {
    console.log(`[SKIP] A ${VIDEO_FORMAT} episode was already produced within the last 14 hours. Backup retry slot not needed!`);
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    throw new Error('Missing GEMINI_API_KEY secret in GitHub Repository Secrets.');
  }
  const { GoogleGenAI, Type } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const ttsAi = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, apiVersion: 'v1beta' });

  const pastTopics = await fetchRecentReleaseTitles(recentReleases);
  const sceneCount = isShort ? 7 : 12;

  console.log(`[1/6] Planning real-world documentary case & ${sceneCount} evidence scenes for ${CHANNEL_NAME} (avoiding ${pastTopics.length} past episodes)...`);
  const avoidBlock = pastTopics.length > 0
    ? `DO NOT REPEAT any of these previously covered topics: ${pastTopics.join(' | ')}.`
    : '';

  const planRes = await runWithRetryAndFallback(
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    'documentary-storyboard',
    (model) =>
      ai.models.generateContent({
        model,
        contents: `You are the executive documentary producer for "${CHANNEL_NAME}" (${CHANNEL_HANDLE}) in niche: ${CHANNEL_NICHE}.
Follow the 5-Hour YouTube Automation Course + elite documentary storytelling formula:
- Pick ONE real, historically verified true-crime / cyber heist / digital forensics case that ACTUALLY happened in the real world.
- Immediate 0-4s tension hook with concrete real numbers, city, or year (NEVER say "Welcome back" or "In this video").
- Sound 100% human, investigative, and grounded like a journalist (avoid robotic AI buzzwords like "delve", "tapestry", "testament", "unravel").
- End with a sharp twist or punchy CTA mentioning ${CHANNEL_HANDLE}.
${CUSTOM_TOPIC ? `Focus topic: ${CUSTOM_TOPIC}` : 'Autonomously select a brand-new high-CTR real-world case with global Tier-1 appeal.'}
${avoidBlock}
Format: ${isShort ? '45-55s vertical Documentary Short/Reel split into EXACTLY 7 visual evidence scenes (~15-18 spoken words per scene)' : '2-minute 16:9 Investigative Documentary split into EXACTLY 12 visual evidence scenes (~22-26 spoken words per scene)'}.
For EACH scene provide:
- narration: clean spoken voiceover sentences for that beat
- visualType: use "historical_photo" when showing a specific real place, building, bank, or person from the case, and "video_broll" when showing live-action scenes (like typing on laptop, ATM cash, CCTV surveillance, server lights, police cars, city skyline at night)
- searchQuery: 2-4 crisp English words that EXACTLY match the spoken line (for historical_photo: exact real landmark/organization/city; for video_broll: clean cinematic action like "ATM machine cash", "hacker typing dark room", "server room lights", "security camera cctv")
- fallbackQuery: broader modern documentary query (e.g. "modern data center", "New York financial district night", "bank vault steel door")
- evidenceTag: short documentary forensic stamp like "EXHIBIT 01 // DHAKA 2016" or "FORENSIC LOG // 04:12 AM"
- statCallout: optional bold 1-3 word key fact like "$81 MILLION" or "1 TYPO" (or "" if no stat on this beat)
- motion: one of "zoom-in", "zoom-out", "pan-left", "pan-right" (alternate so cuts feel human-edited!)
Return strict JSON.`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              thumbnailText: { type: Type.STRING },
              description: { type: Type.STRING },
              tags: { type: Type.ARRAY, items: { type: Type.STRING } },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
              tiktokCaption: { type: Type.STRING },
              instagramCaption: { type: Type.STRING },
              facebookCaption: { type: Type.STRING },
              scenes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    narration: { type: Type.STRING },
                    visualType: { type: Type.STRING },
                    searchQuery: { type: Type.STRING },
                    fallbackQuery: { type: Type.STRING },
                    evidenceTag: { type: Type.STRING },
                    statCallout: { type: Type.STRING },
                    motion: { type: Type.STRING },
                  },
                  required: ['narration', 'visualType', 'searchQuery', 'fallbackQuery', 'evidenceTag', 'statCallout', 'motion'],
                },
              },
            },
            required: ['title', 'thumbnailText', 'description', 'tags', 'hashtags', 'tiktokCaption', 'instagramCaption', 'facebookCaption', 'scenes'],
          },
        },
      })
  );

  const pkg = JSON.parse(planRes.text);
  const scenes = Array.isArray(pkg.scenes) && pkg.scenes.length > 0
    ? pkg.scenes.slice(0, isShort ? 8 : 14)
    : [{ narration: pkg.description, visualType: 'video_broll', searchQuery: 'cybersecurity server room', fallbackQuery: 'data center', evidenceTag: 'CASE FILE // 01', statCallout: '', motion: 'zoom-in' }];
  const fullScript = scenes.map((s) => s.narration.trim()).join(' ');
  pkg.script = fullScript;

  fs.writeFileSync(path.join(OUT_DIR, 'metadata.json'), JSON.stringify(pkg, null, 2));
  console.log('Selected Real Case:', pkg.title, `(${scenes.length} documentary scenes, Pexels B-roll: ${PEXELS_API_KEY ? 'ENABLED' : 'Wikimedia fallback'})`);

  console.log('[2/6] Gathering real-world documentary video clips & archival evidence photos...');
  const usedUrls = new Set();
  const evidenceAssets = [];
  for (let i = 0; i < scenes.length; i++) {
    const asset = await downloadEvidenceAsset(scenes[i], i, isShort, usedUrls);
    evidenceAssets.push(asset);
  }

  console.log('[3/6] Synthesizing human-paced documentary narration via Gemini 3.8 TTS...');
  const ttsRes = await runWithRetryAndFallback(
    ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'],
    'studio-voiceover',
    (model) =>
      ttsAi.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: fullScript.slice(0, 3200),
                speechMetadata: {
                  style: 'Calm, authoritative investigative true-crime documentary narrator with natural human cadence and dramatic pauses',
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE_NAME } },
          },
        },
      })
  );
  const audioBase64 = ttsRes.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
  if (!audioBase64) throw new Error('Gemini TTS returned no audio data.');
  const wavPath = path.join(OUT_DIR, 'voiceover.wav');
  fs.writeFileSync(wavPath, ensureWavBuffer(Buffer.from(audioBase64, 'base64')));

  const totalDurationSec = parseFloat(
    execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', wavPath,
    ]).toString().trim()
  ) || 45;

  console.log(`[4/6] Rendering ${scenes.length} documentary video/photo scenes + crossfades + tension underscore (${totalDurationSec.toFixed(1)}s)...`);
  const srtPath = path.join(OUT_DIR, 'captions.srt');
  writeSrtFromScenes(scenes, totalDurationSec, srtPath);

  const wordCounts = scenes.map((s) => Math.max(4, String(s.narration || '').trim().split(/\s+/).length));
  const totalWords = wordCounts.reduce((a, b) => a + b, 0);
  const xfadeOverlap = 0.35;
  const targetSum = totalDurationSec + xfadeOverlap * Math.max(0, scenes.length - 1);
  const clipDurations = wordCounts.map((wc) => Math.max(3.2, (wc / totalWords) * targetSum));

  const clipPaths = [];
  for (let i = 0; i < scenes.length; i++) {
    const cp = renderDocumentarySceneClip({
      asset: evidenceAssets[i],
      scene: scenes[i],
      index: i,
      durationSec: clipDurations[i],
      isShort,
      headline: pkg.thumbnailText,
    });
    clipPaths.push(cp);
  }

  const mp4Path = path.join(OUT_DIR, 'zeroday-video.mp4');
  assembleDocumentaryMaster({
    clipPaths,
    clipDurations,
    wavPath,
    srtPath,
    totalDurationSec,
    isShort,
    mp4Path,
  });

  const queueForPrimeTime = Boolean(EVENT_SCHEDULE);
  const fullDescription = `${pkg.description}\n\n${pkg.hashtags.join(' ')}`;

  console.log(`[5/6] Uploading finished documentary MP4 + metadata to GitHub Release (${queueForPrimeTime ? 'Queued for UK/USA Prime Time' : 'Immediate Live Publish'})...`);
  const { videoUrl, webhookPayload } = await uploadReleaseBundle({
    mp4Path,
    title: pkg.title,
    isShort,
    queueForPrimeTime,
    buildPayload: (url) => ({
      event: 'tubeforge.autopilot.ready',
      runId: `gh-${Date.now()}`,
      createdAt: new Date().toISOString(),
      videoUrl: url,
      privacyStatus: DEFAULT_VISIBILITY,
      channel: { name: CHANNEL_NAME, handle: CHANNEL_HANDLE },
      format: VIDEO_FORMAT,
      youtube: {
        title: pkg.title,
        description: fullDescription,
        tags: pkg.tags,
        privacyStatus: DEFAULT_VISIBILITY,
      },
      facebookText: `${pkg.title}\n\n${pkg.facebookCaption}\n\n${pkg.hashtags.join(' ')}`,
      instagramCaption: `${pkg.title}\n\n${pkg.instagramCaption}\n\n${pkg.hashtags.join(' ')}`,
      tiktokCaption: `${pkg.title} — ${pkg.tiktokCaption} ${pkg.hashtags.join(' ')}`,
      thumbnail: { headline: pkg.thumbnailText, metric: 'CASE FILE' },
      script: fullScript,
      socialPosts: [
        { platformId: 'facebook', caption: pkg.facebookCaption, hashtags: pkg.hashtags },
        { platformId: 'instagram', caption: pkg.instagramCaption, hashtags: pkg.hashtags },
        { platformId: 'tiktok', caption: pkg.tiktokCaption, hashtags: pkg.hashtags },
      ],
    }),
  });
  console.log('Public Documentary MP4 Ready:', videoUrl);

  if (queueForPrimeTime) {
    console.log('[6/6] QUEUED! Video is 100% rendered & ready — Stage 2 will automatically publish it LIVE at UK 5:00 PM / USA 12:00 PM EST (Shorts) or UK 7:15 PM / USA 2:15 PM EST (Long) with ZERO 503 risk!');
    return;
  }

  console.log('[6/6] Manual run detected — triggering Active Make.com Webhook immediately...');
  if (!process.env.MAKE_WEBHOOK_URL) {
    throw new Error('Missing MAKE_WEBHOOK_URL secret in GitHub Repository Secrets.');
  }

  const hookRes = await fetch(process.env.MAKE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(webhookPayload),
  });
  if (!hookRes.ok) {
    throw new Error(`Make.com webhook responded with HTTP ${hookRes.status}`);
  }
  console.log('SUCCESS! Documentary MP4 + Title/Description dispatched to all linked platforms via Make.com.');
}

main().catch((err) => {
  console.error('Autopilot failed:', err);
  process.exit(1);
});
