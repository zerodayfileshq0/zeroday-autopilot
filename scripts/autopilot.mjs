import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { GoogleGenAI, Type } from '@google/genai';

const OUT_DIR = path.resolve('output');
fs.mkdirSync(OUT_DIR, { recursive: true });

const CHANNEL_NAME = process.env.CHANNEL_NAME || "ZeroDay Files";
const CHANNEL_HANDLE = process.env.CHANNEL_HANDLE || "@ZeroDayFilesHQ";
const CHANNEL_NICHE = process.env.CHANNEL_NICHE || "True-Crime Cyber Heists, Corporate Data Breaches & Digital Forensics";
const VOICE_NAME = process.env.VOICE_NAME || "Charon";
const DEFAULT_VISIBILITY = process.env.DEFAULT_VISIBILITY || "public";
const EVENT_SCHEDULE = (process.env.GITHUB_EVENT_SCHEDULE || '').trim();
const LONG_CRON = (process.env.LONG_CRON || '').trim();
const AUTO_SCHEDULE_FORMAT = EVENT_SCHEDULE && LONG_CRON && EVENT_SCHEDULE === LONG_CRON ? 'long-16x9' : 'short-9x16';
const VIDEO_FORMAT = process.env.VIDEO_FORMAT || (EVENT_SCHEDULE ? AUTO_SCHEDULE_FORMAT : 'short-9x16');
const CUSTOM_TOPIC = process.env.CUSTOM_TOPIC || '';

if (!process.env.GEMINI_API_KEY) {
  throw new Error('Missing GEMINI_API_KEY secret in GitHub Repository Secrets.');
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const ttsAi = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, apiVersion: 'v1beta' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runWithRetryAndFallback(models, label, fn) {
  let lastErr;
  for (const model of models) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(`  -> Trying ${label} with ${model} (attempt ${attempt}/3)...`);
        return await fn(model);
      } catch (err) {
        lastErr = err;
        const status = err?.status || err?.code || '';
        const msg = String(err?.message || err);
        const retryable = status === 503 || status === 429 || status === 500 || /503|429|UNAVAILABLE|high demand|overloaded|fetch failed/i.test(msg);
        console.warn(`  !! ${model} failed (attempt ${attempt}/3): ${msg.slice(0, 180)}`);
        if (!retryable) break;
        if (attempt < 3) {
          const waitSec = attempt * 8;
          console.log(`  -> Waiting ${waitSec}s before retry...`);
          await sleep(waitSec * 1000);
        }
      }
    }
    console.log(`  -> Switching to next fallback model for ${label}...`);
  }
  throw lastErr;
}

async function fetchRecentReleaseTitles() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return [];
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list.map((r) => String(r.name || '')).filter(Boolean) : [];
  } catch {
    return [];
  }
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

function writeSrtFromText(scriptText, durationSec, srtPath) {
  const words = scriptText.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  const chunks = [];
  for (let i = 0; i < words.length; i += 5) {
    chunks.push(words.slice(i, i + 5).join(' '));
  }
  const step = Math.max(1.1, durationSec / Math.max(1, chunks.length));
  const fmt = (s) => {
    const h = String(Math.floor(s / 3600)).padStart(2, '0');
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const sec = String(Math.floor(s % 60)).padStart(2, '0');
    const ms = String(Math.floor((s % 1) * 1000)).padStart(3, '0');
    return `${h}:${m}:${sec},${ms}`;
  };
  const body = chunks
    .map((line, i) => `${i + 1}\n${fmt(i * step)} --> ${fmt((i + 1) * step)}\n${line}\n`)
    .join('\n');
  fs.writeFileSync(srtPath, body, 'utf8');
}

async function uploadMp4ToGitHubRelease(mp4Path, title) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) {
    throw new Error('GITHUB_TOKEN or GITHUB_REPOSITORY not available.');
  }
  const tag = `episode-${process.env.GITHUB_RUN_NUMBER || Date.now()}-${Date.now().toString().slice(-4)}`;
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
      body: 'Auto-rendered by TubeForge 24/7 Autopilot.',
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
  return String(asset.browser_download_url);
}

async function main() {
  const pastTopics = await fetchRecentReleaseTitles();
  console.log(`[1/5] Generating unique ${VIDEO_FORMAT} topic, script & SEO for ${CHANNEL_NAME} (avoiding ${pastTopics.length} past episodes)...`);
  const isShort = VIDEO_FORMAT !== 'long-16x9';
  const avoidBlock = pastTopics.length > 0
    ? `DO NOT REPEAT any of these previously covered topics: ${pastTopics.join(' | ')}.`
    : '';
  const planRes = await runWithRetryAndFallback(
    ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    'script-and-seo',
    (model) =>
      ai.models.generateContent({
        model,
        contents: `You are the autonomous 24/7 showrunner for faceless channel "${CHANNEL_NAME}" (${CHANNEL_HANDLE}) in niche: ${CHANNEL_NICHE}.
Follow the 5-Hour YouTube Automation Course formula: immediate 0-5s tension hook (no "Welcome back"), open curiosity loop, concrete real numbers, punchy CTA mentioning ${CHANNEL_HANDLE}.
${CUSTOM_TOPIC ? `Focus topic: ${CUSTOM_TOPIC}` : 'Autonomously pick ONE brand-new high-CTR breakout true-story topic with strong global Tier-1 appeal.'}
${avoidBlock}
Format: ${isShort ? '45-second vertical Short/Reel (~105 crisp spoken words)' : '2-minute 16:9 YouTube deep-dive feature (~280 crisp spoken words)'}.
Return strict JSON with: title (<60 chars), thumbnailText (2-3 uppercase words), script (clean spoken narration only), description (2 engaging SEO paragraphs + subscribe CTA), tags (10 items), hashtags (5 items starting with #), tiktokCaption, instagramCaption, facebookCaption.`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              thumbnailText: { type: Type.STRING },
              script: { type: Type.STRING },
              description: { type: Type.STRING },
              tags: { type: Type.ARRAY, items: { type: Type.STRING } },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
              tiktokCaption: { type: Type.STRING },
              instagramCaption: { type: Type.STRING },
              facebookCaption: { type: Type.STRING },
            },
            required: ['title', 'thumbnailText', 'script', 'description', 'tags', 'hashtags', 'tiktokCaption', 'instagramCaption', 'facebookCaption'],
          },
        },
      })
  );

  const pkg = JSON.parse(planRes.text);
  fs.writeFileSync(path.join(OUT_DIR, 'metadata.json'), JSON.stringify(pkg, null, 2));
  console.log('Selected Topic:', pkg.title);

  console.log('[2/5] Synthesizing studio voiceover via Gemini 3.8 TTS...');
  const ttsRes = await runWithRetryAndFallback(
    ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'],
    'studio-voiceover',
    (model) =>
      ttsAi.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: pkg.script.slice(0, 2600) }] }],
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

  const durationSec = parseFloat(
    execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', wavPath,
    ]).toString().trim()
  ) || 42;

  console.log(`[3/5] Auto-editing ${VIDEO_FORMAT} MP4 (${durationSec.toFixed(1)}s) with burned-in captions via FFmpeg...`);
  const srtPath = path.join(OUT_DIR, 'captions.srt');
  writeSrtFromText(pkg.script, durationSec, srtPath);

  const mp4Path = path.join(OUT_DIR, 'zeroday-video.mp4');
  const dims = isShort ? '1080x1920' : '1920x1080';
  const safeTitle = pkg.thumbnailText.replace(/[:'"\\%]/g, '').toUpperCase().slice(0, 32);

  const bgImage = path.resolve('assets/bg.jpg');
  const hasBg = fs.existsSync(bgImage);
  const inputArgs = hasBg
    ? ['-loop', '1', '-i', bgImage, '-i', wavPath]
    : ['-f', 'lavfi', '-i', `color=c=#0B1120:s=${dims}:d=${durationSec.toFixed(2)}`, '-i', wavPath];

  const vf = [
    hasBg ? `scale=${dims}:force_original_aspect_ratio=increase,crop=${dims},eq=brightness=-0.12:contrast=1.1` : 'null',
    `drawbox=x=0:y=${isShort ? 160 : 80}:w=iw:h=10:color=#DC2626@0.9:t=fill`,
    `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:expansion=none:text='${safeTitle}':fontcolor=white:fontsize=${isShort ? 64 : 72}:x=(w-text_w)/2:y=${isShort ? 220 : 120}`,
    `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:expansion=none:text='${CHANNEL_HANDLE}':fontcolor=#94A3B8:fontsize=28:x=(w-text_w)/2:y=h-90`,
    `subtitles=output/captions.srt:force_style='FontName=DejaVu Sans,FontSize=${isShort ? 16 : 20},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Alignment=2,MarginV=${isShort ? 75 : 44}'`,
  ].join(',');

  // Uses -movflags +faststart & 48kHz AAC stereo so Instagram Reels, YouTube & TikTok accept it cleanly
  execFileSync('ffmpeg', [
    '-y', ...inputArgs,
    '-vf', vf,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '30', '-movflags', '+faststart',
    '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k', '-shortest',
    mp4Path,
  ], { stdio: 'inherit' });

  console.log('[4/5] Publishing MP4 to GitHub Release for direct public videoUrl...');
  const videoUrl = await uploadMp4ToGitHubRelease(mp4Path, pkg.title);
  console.log('Public MP4 Ready:', videoUrl);

  console.log('[5/5] Triggering Active Make.com Webhook (Facebook + Instagram Reels + YouTube + Buffer/TikTok)...');
  if (!process.env.MAKE_WEBHOOK_URL) {
    throw new Error('Missing MAKE_WEBHOOK_URL secret in GitHub Repository Secrets.');
  }

  const fullDescription = `${pkg.description}\n\n${pkg.hashtags.join(' ')}`;
  const webhookPayload = {
    event: 'tubeforge.autopilot.ready',
    runId: `gh-${Date.now()}`,
    createdAt: new Date().toISOString(),
    videoUrl,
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
    script: pkg.script,
    socialPosts: [
      { platformId: 'facebook', caption: pkg.facebookCaption, hashtags: pkg.hashtags },
      { platformId: 'instagram', caption: pkg.instagramCaption, hashtags: pkg.hashtags },
      { platformId: 'tiktok', caption: pkg.tiktokCaption, hashtags: pkg.hashtags },
    ],
  };

  const hookRes = await fetch(process.env.MAKE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(webhookPayload),
  });
  if (!hookRes.ok) {
    throw new Error(`Make.com webhook responded with HTTP ${hookRes.status}`);
  }
  console.log('SUCCESS! Dispatched MP4 + Metadata to all 4 linked platforms via Make.com.');
}

main().catch((err) => {
  console.error('Autopilot failed:', err);
  process.exit(1);
});
