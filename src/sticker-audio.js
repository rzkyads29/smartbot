const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { Exif } = require("wa-sticker-formatter");

const MAX_INPUT_MB = Number(process.env.STICKER_AUDIO_MAX_MB || 32);
const STICKER_SECONDS = Number(process.env.STICKER_AUDIO_SECONDS || 15);
const AUDIO_SECONDS = Number(process.env.STICKER_AUDIO_SOUND_SECONDS || 15);
const STICKER_MAX_BYTES = Number(process.env.STICKER_MAX_BYTES || 500 * 1024);
const STICKER_SIZE = Number(process.env.STICKER_AUDIO_SIZE || 512);
const STICKER_FPS = Number(process.env.STICKER_AUDIO_FPS || 15);

// VPS cuma 892 MB. Satu encoder jalan, yang lain ditolak supaya ffmpeg
// tidak berebut RAM dengan Chrome scraper.
let encoderBusy = false;

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 120000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, stderr });
      if (err.code === "ENOENT") {
        return reject(new Error(`${bin} tidak ditemukan di server.`));
      }
      const detail = String(stderr || err.message || "").trim().split("\n").slice(-2).join(" ");
      reject(new Error(`${bin} gagal: ${detail}`));
    });
  });
}

// Pakai ffmpeg saja (tanpa ffprobe) supaya hanya butuh satu binary yang
// memang sudah dipakai perintah .suara.
async function hasAudioStream(filePath) {
  try {
    const { stderr } = await run("ffmpeg", [
      "-hide_banner",
      "-i", filePath,
      "-t", "1",
      "-f", "null", "-",
    ]);
    return /\bStream #\d+:\d+.*\bAudio:/i.test(stderr);
  } catch (err) {
    if (err.code === "ENOENT" || String(err.message).includes("tidak ditemukan")) throw err;
    return false;
  }
}

async function encodeSticker(videoPath, stickerPath, { seconds, fps, quality, size }) {
  const filter = [
    `fps=${fps}`,
    `scale=${size}:${size}:force_original_aspect_ratio=decrease`,
    "format=rgba",
    `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
  ].join(",");

  await run("ffmpeg", [
    "-hide_banner",
    "-loglevel", "error",
    "-nostats",
    "-threads", "1",
    "-filter_threads", "1",
    "-y",
    "-i", videoPath,
    "-t", String(seconds),
    "-an",
    "-vf", filter,
    "-c:v", "libwebp",
    "-lossless", "0",
    "-q:v", String(quality),
    "-loop", "0",
    stickerPath,
  ]);
}

async function encodeStickerWithinBudget(videoPath, stickerPath, { seconds, fps, quality, size }) {
  // Pertahankan frame rate agar gerakan tidak patah-patah. Kecilkan resolusi
  // dan kualitas lebih dulu untuk memenuhi batas ukuran; fps baru diturunkan
  // sedikit sebagai pilihan terakhir. Durasi tetap sama dengan audio.
  const ladder = [
    { fps, quality, size },
    { fps, quality: Math.max(25, quality - 10), size },
    { fps, quality: Math.max(25, quality - 10), size: Math.max(384, size - 64) },
    { fps, quality: 30, size: Math.max(320, size - 128) },
    { fps, quality: 20, size: Math.max(320, size - 128) },
    { fps: Math.max(12, fps - 3), quality: 15, size: Math.max(320, size - 192) },
    { fps: 10, quality: 10, size: 320 },
  ];
  let lastError;
  for (const attempt of ladder) {
    await encodeSticker(videoPath, stickerPath, { seconds, ...attempt });
    const fileSize = fs.statSync(stickerPath).size;
    if (fileSize <= STICKER_MAX_BYTES) return { seconds, ...attempt, fileSize };
    lastError = new Error(
      `Stiker ${fileSize} byte melebihi batas ${STICKER_MAX_BYTES} byte.`,
    );
  }
  throw lastError;
}

// WhatsApp mobile menolak klip sound sticker yang di-encode sekali jalan
// (video -> Opus mono) dengan "Couldn't play sticker sound". Encode dua tahap
// dulu: video -> Opus stereo 64k, lalu file Ogg itu -> Opus mono 32k. Cara ini
// yang dipakai implementasi sound sticker yang terbukti bunyi di HP.
async function encodeAudio(videoPath, oggPath, m4aPath) {
  const stepPath = `${oggPath}.step1.ogg`;

  try {
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostats",
      "-threads", "1", "-filter_threads", "1",
      "-y", "-i", videoPath, "-vn", "-t", String(AUDIO_SECONDS),
      "-map", "0:a:0",
      "-c:a", "libopus", "-b:a", "64k",
      "-map_metadata", "-1", "-f", "ogg",
      stepPath,
    ]);

    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostats",
      "-threads", "1", "-filter_threads", "1",
      "-y", "-i", stepPath,
      "-ac", "1",
      "-c:a", "libopus", "-b:a", "32k",
      "-f", "ogg",
      oggPath,
    ]);
    return { path: oggPath, mimetype: "audio/ogg; codecs=opus" };
  } catch (err) {
    if (String(err.message).includes("tidak ditemukan")) throw err;
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostats",
      "-threads", "1", "-filter_threads", "1",
      "-y", "-i", videoPath, "-t", String(AUDIO_SECONDS), "-vn",
      "-ac", "1", "-ar", "44100",
      "-c:a", "aac", "-b:a", "64k",
      m4aPath,
    ]);
    return { path: m4aPath, mimetype: "audio/mp4" };
  } finally {
    try {
      fs.unlinkSync(stepPath);
    } catch (err) {
      // File antara mungkin tidak sempat dibuat; abaikan.
    }
  }
}

// Rebuild animated WebP with EXIF so WhatsApp shows a sticker pack name.
async function addStickerMetadata(stickerPath, outputPath, name) {
  const image = new (require("node-webpmux").Image)();
  await image.load(stickerPath);
  const exif = await new Exif({ pack: name, author: "" }).add(image);
  await fs.promises.writeFile(outputPath, exif);
}

// Baileys computes AudioMessage.seconds with ffprobe; VPS may not have it.
// ffmpeg prints Duration during decode, so reuse its stderr as fallback.
async function probeAudioSeconds(oggPath, m4aPath) {
  const file = fs.existsSync(oggPath) ? oggPath : m4aPath;
  if (!fs.existsSync(file)) return 0;
  try {
    const { stderr } = await run("ffmpeg", ["-hide_banner", "-i", file, "-f", "null", "-"]);
    const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
    if (!match) return 0;
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    return Number.isFinite(seconds) ? Math.max(1, Math.round(seconds)) : 0;
  } catch (err) {
    return 0;
  }
}

async function createStickerWithAudio(videoBuffer) {
  if (encoderBusy) {
    throw new Error("Masih ada proses .saudio lain. Tunggu yang ini selesai ya.");
  }

  if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error("Video kosong atau gagal diunduh.");
  }

  const sizeMb = videoBuffer.length / 1024 / 1024;
  if (sizeMb > MAX_INPUT_MB) {
    throw new Error(`Video terlalu besar (${sizeMb.toFixed(1)} MB, maks ${MAX_INPUT_MB} MB).`);
  }

  const id = crypto.randomBytes(6).toString("hex");
  const dir = os.tmpdir();
  const videoPath = path.join(dir, `saudio-${id}.mp4`);
  const stickerPath = path.join(dir, `saudio-${id}.webp`);
  const oggPath = path.join(dir, `saudio-${id}.ogg`);
  const m4aPath = path.join(dir, `saudio-${id}.m4a`);
  const namedPath = path.join(dir, `saudio-${id}-named.webp`);

  encoderBusy = true;
  try {
    fs.writeFileSync(videoPath, videoBuffer);

    if (!(await hasAudioStream(videoPath))) {
      throw new Error("Video ini tidak punya suara. Kirim video yang ada audionya ya.");
    }

    const stickerEncoding = await encodeStickerWithinBudget(videoPath, stickerPath, {
      seconds: STICKER_SECONDS,
      fps: STICKER_FPS,
      quality: 45,
      size: STICKER_SIZE,
    });

    const audio = await encodeAudio(videoPath, oggPath, m4aPath);
    // AudioMessage.seconds helps WA decode sound stickers; Baileys ffprobe
    // fallback can fail on VPS without ffprobe, so supply it from ffmpeg.
    const audioSeconds = await probeAudioSeconds(oggPath, m4aPath);

    const stickerName = (process.env.STICKER_NAME || "SmartBot by RzkyAds").trim().slice(0, 24);
    await addStickerMetadata(stickerPath, namedPath, stickerName);

    const audioBuffer = fs.readFileSync(audio.path);

    return {
      sticker: fs.readFileSync(namedPath),
      audio: audioBuffer,
      audioMimetype: audio.mimetype,
      stickerBytes: fs.statSync(namedPath).size,
      stickerFps: stickerEncoding.fps,
      stickerSize: stickerEncoding.size,
      stickerName,
      audioSeconds,
      audioBytes: audioBuffer.length,
    };
  } finally {
    encoderBusy = false;
    for (const file of [videoPath, stickerPath, oggPath, m4aPath, namedPath]) {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        // File sementara mungkin belum dibuat; abaikan.
      }
    }
  }
}

module.exports = { createStickerWithAudio };
