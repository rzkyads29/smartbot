const path = require('path');
const os = require('os');
const fs = require('fs');
const { execSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeInMemoryStore } = require('@whiskeysockets/baileys');
const pino = require('pino');
const cron = require('node-cron');
const { loadData, saveData } = require('./src/database');
const { checkPortal, intensiveCheckPortal, syncJadwalTugas, closeAllBrowsers } = require('./src/ethol-scraper');
const { checkKasAndSend } = require('./src/kas-tricendes/kas-checker');
const { backupDatabase, isValidDbFile } = require('./src/backup');
const { sendOwnerAlert, queueOwnerAlert, flushOwnerAlerts } = require('./src/alerts');
const { handleMessage } = require('./src/commands');
const {
    capMentions,
    getBaileysVersion,
    getBlockedGroups,
    getEffectiveAllowedGroups,
    guardOutgoingMessage,
    isBlockedGroup,
    isFatalSendError,
    isSafeModeEnabled,
    withTimeout,
} = require('./src/chat-guard');

async function sendPremiumAnnouncement(client, groupId, text) {
    if (!groupId) return;
    if (isBlockedGroup(groupId)) {
        console.warn(`[ANNOUNCE] Grup ${groupId} diblokir; pengumuman tidak dikirim.`);
        return;
    }
    try {
        const fakeVerif = {
            key: { id: '12345678901234567890123456789012', fromMe: false, participant: '0@s.whatsapp.net', remoteJid: groupId },
            message: { conversation: "SMARTBOT by RzkyAds" }
        };
        let metadata = await client.groupMetadata(groupId);
        let mentions = capMentions(metadata.participants.map(p => p.id));
        await client.sendMessage(groupId, { text: text, mentions: mentions }, { quoted: fakeVerif });
    } catch (err) {
        console.error('Gagal mengirim premium announcement:', err?.message || err);
        if (isFatalSendError(err)) {
            console.error('[ANNOUNCE] Writer/koneksi bermasalah; fallback dibatalkan agar tidak memperparah timeout.');
            return;
        }
        try {
            await client.sendMessage(groupId, { text: text });
        } catch (e) {}
    }
}

function unwrapIncomingMessageContent(message) {
    let content = message;
    for (let depth = 0; depth < 5; depth++) {
        const wrapped = content?.ephemeralMessage?.message
            || content?.viewOnceMessage?.message
            || content?.viewOnceMessageV2?.message
            || content?.viewOnceMessageV2Extension?.message
            || content?.documentWithCaptionMessage?.message
            || content?.deviceSentMessage?.message;
        if (!wrapped) break;
        content = wrapped;
    }
    return content || {};
}

function isInteractiveIncomingMessage(message) {
    const content = unwrapIncomingMessageContent(message);
    return !!(
        content.interactiveResponseMessage
        || content.buttonsResponseMessage
        || content.listResponseMessage
        || content.templateButtonReplyMessage
    );
}

const ACADEMIC_PAUSE_ANNOUNCEMENT_MARKER = path.join(__dirname, '.academic-pause-announced');
let academicPauseAnnouncementInFlight = false;

async function sendAcademicPauseAnnouncement(client) {
    const groupId = String(process.env.TARGET_GROUP_ID || '').trim();
    if (!groupId || isBlockedGroup(groupId) || fs.existsSync(ACADEMIC_PAUSE_ANNOUNCEMENT_MARKER) || academicPauseAnnouncementInFlight) return;

    academicPauseAnnouncementInFlight = true;
    const text = [
        '⏸️ *PEMBERITAHUAN: FITUR KULIAH DIJEDA SEMENTARA*',
        '',
        'Karena Semester 4 masih libur dan jadwal kuliah belum keluar, fitur jadwal, tugas, automasi absensi, dan pengecekan portal kuliah SmartBot dimatikan sementara.',
        '',
        'Fitur lainnya—termasuk permainan, kas, dan perintah umum—tetap aktif seperti biasa. Fitur kuliah akan diaktifkan kembali setelah jadwal Semester 4 tersedia dan ada informasi lanjutan.',
        '',
        'Terima kasih 🙏',
    ].join('\n');

    try {
        await client.sendMessage(groupId, { text });
        fs.writeFileSync(ACADEMIC_PAUSE_ANNOUNCEMENT_MARKER, new Date().toISOString());
        console.log('[KULIAH] Pengumuman jeda kuliah terkirim ke grup kelas.');
    } catch (err) {
        console.error('[KULIAH] Gagal mengirim pengumuman jeda kuliah:', err?.message || err);
        throw err;
    } finally {
        academicPauseAnnouncementInFlight = false;
    }
}

let scheduledJobs = [];
let academicTimers = [];
let isBotStarted = false;
const SAFE_MODE = isSafeModeEnabled();
const ATTENDANCE_ONLY = (process.env.ATTENDANCE_ONLY || "").trim().toLowerCase() === "true";
let isShuttingDown = false;

function cleanupOrphanedChrome() {
    if (process.platform !== 'linux') return;

    try {
        execSync("pkill -f '[p]uppeteer_dev_chrome_profile' || true", { stdio: 'ignore' });
        console.log('[SISTEM] Membersihkan proses Chrome sisa (jika ada).');
    } catch (err) {
        // pkill tidak tersedia atau tidak ada proses Chrome; abaikan.
    }
}

async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[SISTEM] Menerima ${signal}. Menutup browser dan proses...`);
    markCleanShutdown();
    academicTimers.forEach((timer) => clearTimeout(timer));
    academicTimers = [];
    await closeAllBrowsers();
    process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Store to keep track of contacts
const store = makeInMemoryStore({ logger: pino().child({ level: 'silent', stream: 'store' }) })

// Mencegah crash akibat unhandled promise rejection (termasuk Bad MAC dari libsignal)
process.on('unhandledRejection', (reason, promise) => {
    // Abaikan error Bad MAC dan decrypt message yang sering terjadi dari Channel/Newsletter WhatsApp
    if (String(reason).includes('Bad MAC') || String(reason).includes('decrypt message')) {
        return; 
    }
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
    if (String(err).includes('Bad MAC') || String(err).includes('decrypt message')) {
        return;
    }
    console.error('Uncaught Exception:', err);
});

const SESSION_DIR = process.env.SESSION_DIR
    ? path.resolve(__dirname, process.env.SESSION_DIR)
    : path.join(__dirname, 'session');

const PORTAL_START_DELAY_MS = Number(process.env.PORTAL_START_DELAY_MS || 5 * 60 * 1000);
const ETHOL_SYNC_START_DELAY_MS = Number(process.env.ETHOL_SYNC_START_DELAY_MS || 2 * 60 * 1000);
const SCRAPER_ENABLED = process.env.SCRAPER_ENABLED !== 'false';
const ACADEMIC_FEATURES_ENABLED = process.env.ACADEMIC_FEATURES_ENABLED !== 'false';

const OFFICIAL_WA_VERSION_URL = 'https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/src/Defaults/baileys-version.json';
const WA_VERSION_CACHE_FILE = path.join(__dirname, '.wa-version-cache.json');
const FALLBACK_WA_VERSION = [2, 3000, 1057620564];

function readCachedWaVersion() {
    try {
        const cached = JSON.parse(fs.readFileSync(WA_VERSION_CACHE_FILE, 'utf8'));
        const version = cached?.version;
        if (Array.isArray(version) && version.length === 3 && version.every(Number.isInteger)) {
            return version;
        }
    } catch (_) { /* Cache belum ada atau rusak. */ }
    return null;
}

function saveWaVersionCache(version) {
    try {
        fs.writeFileSync(WA_VERSION_CACHE_FILE, JSON.stringify({
            version,
            savedAt: new Date().toISOString(),
        }));
    } catch (err) {
        console.warn(`[LOGIN] Gagal menyimpan cache versi: ${err.message}`);
    }
}

async function resolveWaWebVersion() {
    // Fork lilys-baileys mengambil versi dari URL yang sudah 404, lalu jatuh ke
    // versi lama yang bisa ditolak WhatsApp dengan status 405. Ambil versi
    // resmi Baileys terbaru dulu, lalu pakai cache/fallback kalau gagal.
    try {
        const response = await fetch(OFFICIAL_WA_VERSION_URL, {
            headers: { 'User-Agent': 'SmartBot/1.0' },
            signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (Array.isArray(data.version) && data.version.length === 3 && data.version.every(Number.isInteger)) {
            saveWaVersionCache(data.version);
            return { version: data.version, source: 'official' };
        }
        throw new Error('format versi tidak valid');
    } catch (err) {
        console.warn(`[LOGIN] Gagal mengambil versi Web WhatsApp resmi: ${err.message}`);
    }

    const cachedVersion = readCachedWaVersion();
    if (cachedVersion) {
        console.warn('[LOGIN] Memakai cache versi Web WhatsApp terakhir.');
        return { version: cachedVersion, source: 'cache' };
    }

    try {
        const latest = await fetchLatestBaileysVersion();
        return {
            version: latest.version,
            source: latest.isLatest ? 'baileys' : 'baileys-fallback',
        };
    } catch (err) {
        console.warn(`[LOGIN] Gagal mengambil versi fallback: ${err.message}`);
        return { version: FALLBACK_WA_VERSION, source: 'hardcoded-fallback' };
    }
}

// Penanda shutdown bersih. Kalau file ini tidak ada saat start, berarti proses
// sebelumnya berhenti tidak normal (crash / koneksi WA putus / OOM) sehingga
// owner perlu diberi tahu setelah bot tersambung lagi.
const CLEAN_SHUTDOWN_MARKER = path.join(__dirname, '.runtime-clean-shutdown');
const RUNTIME_ARMED_MARKER = path.join(__dirname, '.runtime-armed');
let previousRunClean = true;
try {
    previousRunClean = fs.existsSync(CLEAN_SHUTDOWN_MARKER);
    if (previousRunClean) fs.unlinkSync(CLEAN_SHUTDOWN_MARKER);
} catch (err) {
    previousRunClean = true;
}
// "Armed" mencegah alert palsu pada start pertama setelah fitur ini dipasang.
const runtimeArmedBefore = fs.existsSync(RUNTIME_ARMED_MARKER);
try {
    fs.writeFileSync(RUNTIME_ARMED_MARKER, new Date().toISOString());
} catch (err) {
    // abaikan
}
let restartAlertPending =
    !previousRunClean &&
    runtimeArmedBefore &&
    String(process.env.ALERT_ON_START || 'true') !== 'false' &&
    fs.existsSync(SESSION_DIR);

function markCleanShutdown() {
    try {
        fs.writeFileSync(CLEAN_SHUTDOWN_MARKER, new Date().toISOString());
    } catch (err) {
        // Abaikan; ini hanya penanda best-effort.
    }
}

function normalizePhoneNumber(input) {
    if (!input) return null;

    let digits = String(input).replace(/[^\d]/g, '');
    const countryCode = (process.env.PAIRING_COUNTRY_CODE || '62').replace(/[^\d]/g, '') || '62';

    // Nomor Indonesia sering ditulis 08xxx. Ubah otomatis ke format internasional 62xxx.
    if (digits.startsWith('0')) {
        digits = countryCode + digits.slice(1);
    }

    if (digits.length < 8 || digits.length > 15) return null;
    return digits;
}

function maskPhone(number) {
    if (!number) return '-';
    if (number.length <= 7) return number;
    return `${number.slice(0, 4)}****${number.slice(-3)}`;
}

function logSafetyConfig() {
    const allowed = getEffectiveAllowedGroups();
    const effectiveAllowed = allowed === null ? null : allowed.filter((id) => !isBlockedGroup(id));
    const blocked = getBlockedGroups();
    console.log(`[CONFIG] Baileys=${getBaileysVersion()}`);
    console.log(`[CONFIG] SAFE_MODE=${SAFE_MODE} ATTENDANCE_ONLY=${ATTENDANCE_ONLY} SCRAPER_ENABLED=${SCRAPER_ENABLED} ACADEMIC_FEATURES_ENABLED=${ACADEMIC_FEATURES_ENABLED}`);
    console.log(`[CONFIG] TARGET_GROUP_ID=${process.env.TARGET_GROUP_ID || '(kosong)'}`);
    console.log(`[CONFIG] COMMAND_ALLOWED_GROUPS=${process.env.COMMAND_ALLOWED_GROUPS || '(kosong)'}`);
    console.log(`[CONFIG] COMMAND_BLOCKED_GROUPS=${blocked.join(', ') || '(kosong)'}`);
    console.log(`[CONFIG] Effective allowed groups=${effectiveAllowed === null ? 'ALL (SAFE_MODE=false)' : (effectiveAllowed.length ? effectiveAllowed.join(', ') : 'NONE (fail-closed)')}`);
    console.log(`[CONFIG] SAFE_MODE_BLOCK_MEDIA=${process.env.SAFE_MODE_BLOCK_MEDIA || '(default true)'} SAFE_MODE_REACTIONS=${process.env.SAFE_MODE_REACTIONS || '(default false)'} WA_SEND_TIMEOUT_MS=${process.env.WA_SEND_TIMEOUT_MS || '(default 180000)'}`);
    console.log(`[CONFIG] ENABLE_BUTTONS=${process.env.ENABLE_BUTTONS || '(default false)'} MENU_STYLE=${process.env.MENU_STYLE || 'buttons'}`);
    if (process.env.TARGET_GROUP_ID && isBlockedGroup(process.env.TARGET_GROUP_ID)) {
        console.warn('[CONFIG] TARGET_GROUP_ID ada di daftar blokir! Notifikasi otomatis tidak akan dikirim ke grup itu.');
    }
}

function checkBaileysPatch() {
    try {
        const fs = require('fs');
        const newsletterPath = require.resolve('@whiskeysockets/baileys/lib/Socket/newsletter.js');
        const source = fs.readFileSync(newsletterPath, 'utf8');
        const autoJoinPatched = source.includes('Auto-join newsletter dinonaktifkan');
        const patrolPatched = source.includes('startSecurityPatrol() dinonaktifkan');
        if (autoJoinPatched && patrolPatched) {
            console.log('[SECURITY] Patch Baileys aktif (auto-join newsletter & security patrol mati).');
        } else {
            console.warn('[SECURITY] Patch Baileys BELUM aktif. Jalankan: npm run patch-baileys');
        }

        // Baileys 1.2.9 standar tidak punya kode bernama "writer".
        // Kalau strings ini muncul, kemungkinan ada patch kustom di VPS yang
        // justru menjadi sumber error "writer Timeout".
        const socketDir = path.dirname(newsletterPath);
        const writerFiles = fs.readdirSync(socketDir)
            .filter((name) => name.endsWith('.js'))
            .filter((name) => /writer/i.test(fs.readFileSync(path.join(socketDir, name), 'utf8')));
        if (writerFiles.length > 0) {
            console.warn(`[SECURITY] Ditemukan kode "writer" di Baileys Socket (${writerFiles.join(', ')}). Ini bukan Baileys 1.2.9 standar; cek patch kustom di VPS.`);
        }
    } catch (err) {
        console.warn('[SECURITY] Tidak bisa memeriksa patch Baileys:', err?.message || err);
    }
}

async function verifyTargetGroup(client) {
    const target = String(process.env.TARGET_GROUP_ID || '').trim();
    if (!target) {
        console.warn('[CONFIG] TARGET_GROUP_ID kosong. Notifikasi absen tidak akan dikirim.');
        return;
    }
    if (isBlockedGroup(target)) {
        console.warn(`[CONFIG] TARGET_GROUP_ID ${target} ada di daftar blokir. Notifikasi otomatis tidak akan dikirim.`);
        return;
    }
    try {
        const metadata = await client.groupMetadata(target);
        console.log(`[CONFIG] Target group OK: "${metadata.subject || '(tanpa nama)'}" (${target}), ${metadata.participants?.length || 0} peserta.`);
    } catch (err) {
        console.warn(`[CONFIG] Tidak bisa membaca TARGET_GROUP_ID ${target}: ${err?.message || err}. Pastikan nomor bot sudah masuk ke grup itu.`);
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestPairingLogin(client, phoneNumber) {
    try {
        console.log('[LOGIN] Menunggu koneksi WhatsApp siap untuk pairing code...');
        await client.waitForSocketOpen();
        await sleep(2000);

        const code = await client.requestPairingCode(phoneNumber);
        const prettyCode = code ? code.match(/.{1,4}/g).join('-') : code;

        console.log('');
        console.log('==================================================');
        console.log(`   KODE PAIRING WHATSAPP: ${prettyCode}`);
        console.log('==================================================');
        console.log(`Nomor bot: ${maskPhone(phoneNumber)}`);
        console.log('Cara memasukkan kode:');
        console.log('1. Buka WhatsApp di HP yang memakai nomor bot.');
        console.log('2. Masuk ke Pengaturan > Perangkat Tertaut.');
        console.log('3. Ketuk "Tautkan Perangkat" lalu "Tautkan dengan nomor telepon".');
        console.log('4. Masukkan kode di atas.');
        console.log('Kode berlaku sekitar 60 detik.');
        console.log('Jika kedaluwarsa, restart bot untuk mendapatkan kode baru.');
        console.log('');
    } catch (err) {
        console.error('[LOGIN] Gagal meminta pairing code:', err?.message || err);
        console.error('[LOGIN] Cek kembali PAIRING_NUMBER di .env, lalu restart bot.');
    }
}

async function startBot() {
    cleanupOrphanedChrome();
    logSafetyConfig();
    checkBaileysPatch();

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version, source: versionSource } = await resolveWaWebVersion();
    console.log(`[LOGIN] Versi Web WhatsApp: ${version.join('.')} (${versionSource})`);

    const pairingNumber = normalizePhoneNumber(process.env.PAIRING_NUMBER);
    const usePairingCode = Boolean(pairingNumber) && !state.creds.registered;

    if (process.env.PAIRING_NUMBER && !pairingNumber) {
        console.warn('[LOGIN] PAIRING_NUMBER tidak valid. Gunakan format 62xxxxxxxxxx tanpa spasi/tanda +.');
    }

    if (state.creds.registered) {
        console.log(`[LOGIN] Sesi tersimpan ditemukan (${SESSION_DIR}). Mencoba masuk otomatis...`);
    } else if (usePairingCode) {
        console.log(`[LOGIN] Mode pairing code aktif untuk nomor ${maskPhone(pairingNumber)}.`);
    } else {
        console.log('[LOGIN] Mode QR aktif. Scan QR yang muncul di terminal/log PM2.');
    }

    const client = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: !usePairingCode,
        auth: state,
        keepAliveIntervalMs: Number(process.env.WA_KEEPALIVE_MS || 30000),
        syncFullHistory: false,
        generateHighQualityLinkPreview: true,
        getMessage: async (key) => {
            if (store) {
                const msg = await store.loadMessage(key.remoteJid, key.id)
                return msg?.message || undefined
            }
            return { conversation: 'hello' }
        }
    });

    // Semua pengiriman lewat satu guard. Saat SAFE_MODE, media diblokir total
    // agar satu upload yang macet tidak membekukan writer Baileys.
    const originalSendMessage = client.sendMessage.bind(client);
    client.sendMessage = async (jid, content, options) => {
        guardOutgoingMessage(jid, content);
        const timeoutMs = Number(process.env.WA_SEND_TIMEOUT_MS || 180000);
        const sendPromise = originalSendMessage(jid, content, options);
        return withTimeout(sendPromise, timeoutMs, `[GUARD] sendMessage timeout ke ${jid} setelah ${timeoutMs} ms`);
    };
    
    store.bind(client.ev);

    client.ev.on('creds.update', saveCreds);

    client.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !usePairingCode) {
            console.log('[LOGIN] QR baru tersedia. Scan lewat WhatsApp > Perangkat Tertaut.');
        }

        if (connection === 'connecting') {
            console.log('[LOGIN] Menghubungkan ke WhatsApp...');
        } else if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errorMessage = lastDisconnect?.error?.message || 'tanpa keterangan';
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            if (process.env.DEBUG_MESSAGES === 'true') {
                console.log('[DEBUG] lastDisconnect:', require('util').inspect(lastDisconnect, { depth: 5, breakLength: 120 }));
            }

            console.log(`Koneksi terputus (status ${statusCode ?? '-'}): ${errorMessage}`);
            console.log('Reconnecting:', shouldReconnect);
            // Alert owner (best-effort; bisa saja gagal karena socket sudah tutup).
            const reasonText = shouldReconnect
                ? `Koneksi WhatsApp terputus (status ${statusCode ?? '-'}).\nDetail: ${errorMessage}`
                : `Sesi WhatsApp ditolak/logout (status ${statusCode ?? '-'}).\nPerlu login ulang (scan QR / pairing).`;
            sendOwnerAlert(client, reasonText, { key: 'disconnect', cooldownMs: 10 * 60 * 1000 }).catch(() => {});
            if (shouldReconnect) {
                if (isShuttingDown) return;
                isShuttingDown = true;
                console.log('Menutup browser dan mematikan proses agar direstart bersih oleh PM2...');
                closeAllBrowsers()
                    .catch(() => {})
                    .finally(() => process.exit(1));
            } else {
                console.log('[LOGIN] Sesi ditolak WhatsApp (logged out / nomor diblokir).');
                console.log('[LOGIN] Hapus sesi lama dengan "npm run reset-session", lalu restart bot.');
            }
        } else if (connection === 'open') {
            console.log('Bot WhatsApp sudah siap dan terhubung!');
            if (process.env.ACADEMIC_PAUSE_ANNOUNCEMENT === 'true') {
                sendAcademicPauseAnnouncement(client).catch(() => {});
            }
            if (!isBotStarted) {
                isBotStarted = true;
                verifyTargetGroup(client);
                setupCronJobs(client);
            }
            if (restartAlertPending) {
                restartAlertPending = false;
                sendOwnerAlert(
                    client,
                    'Bot baru saja menyala setelah berhenti tidak normal (kemungkinan koneksi WhatsApp putus, crash, atau proses mati). Kalau ini terjadi berulang, cek log PM2.',
                    { key: 'disconnect', cooldownMs: 10 * 60 * 1000 }
                ).catch(() => {});
            }
        }
    });

    if (usePairingCode) {
        requestPairingLogin(client, pairingNumber);
    }

    client.ev.on('messages.upsert', async (m) => {
        for (const msg of m.messages || []) {
            if (!msg) continue;

            const messageContent = unwrapIncomingMessageContent(msg.message);
            const isInteractiveResponse = isInteractiveIncomingMessage(msg.message);

            if (process.env.DEBUG_MESSAGES === 'true') {
                const preview = messageContent.conversation
                    || messageContent.extendedTextMessage?.text
                    || messageContent.imageMessage?.caption
                    || messageContent.videoMessage?.caption
                    || '';
                console.log(`[MSG] jid=${msg.key.remoteJid} fromMe=${msg.key.fromMe} type=${m.type} body=${String(preview).slice(0, 80)}`);
            }

            // Abaikan pesan history, tetapi tetap tangani tap list/tombol yang
            // pada beberapa versi WhatsApp datang sebagai event "append".
            if (m.type !== 'notify' && !(m.type === 'append' && isInteractiveResponse)) continue;

            if (!msg.message) continue;
            if (msg.key.fromMe) continue; // Ignore bot's own messages

            // Cek pesan agar tidak memproses pesan basi (di atas 2 menit)
            const now = Math.floor(Date.now() / 1000);
            if (now - msg.messageTimestamp > 120) continue;

            // Handle message
            try {
                await handleMessage(client, msg, () => scheduleTodayClasses(client));
            } catch (err) {
                console.error("Error processing message:", err);
            }
        }
    });

    return client;
}

function scheduleTodayClasses(client) {
    scheduledJobs.forEach(job => job.stop());
    scheduledJobs = [];

    if (!ACADEMIC_FEATURES_ENABLED) {
        console.log('[KULIAH] Alarm jadwal dan absensi dijeda sementara.');
        return;
    }

    const namaHari = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'];
    let todayStr = new Date().toLocaleString("en-US", {timeZone: "Asia/Jakarta"});
    let todayName = namaHari[new Date(todayStr).getDay()];

    let data = loadData();
    if (data.daftar_jadwal && data.daftar_jadwal[todayName]) {
        let jadwalHariIni = data.daftar_jadwal[todayName];
        console.log(`[JADWAL] Menyiapkan ${jadwalHariIni.length} jadwal pengecekan intensif untuk hari ${todayName}.`);

        jadwalHariIni.forEach(jadwal => {
            let jamParts = jadwal.jam.split(':');
            if (jamParts.length >= 2) {
                let hour = parseInt(jamParts[0]);
                let minute = parseInt(jamParts[1]);

                let durationMs = 100 * 60 * 1000; // Default 100 menit jika tidak ada jam_selesai
                if (jadwal.jam_selesai) {
                    let endParts = jadwal.jam_selesai.split(':');
                    if (endParts.length >= 2) {
                        let endHour = parseInt(endParts[0]);
                        let endMinute = parseInt(endParts[1]);
                        let startTotalMins = hour * 60 + minute;
                        let endTotalMins = endHour * 60 + endMinute;
                        
                        if (endTotalMins > startTotalMins) {
                            durationMs = (endTotalMins - startTotalMins) * 60 * 1000;
                        }
                    }
                }

                let job = cron.schedule(`${minute} ${hour} * * *`, () => {
                    if (!SCRAPER_ENABLED) {
                        console.log(`[SCRAPER] Alarm ${jadwal.matkul} dilewati karena SCRAPER_ENABLED=false.`);
                        return;
                    }
                    let durationMins = Math.round(durationMs / 60000);
                    console.log(`[ALARM] Waktu kuliah ${jadwal.matkul} tiba. Memulai pengecekan absen intensif (${durationMins} menit).`);
                    intensiveCheckPortal(client, jadwal.matkul, durationMs)
                        .catch(err => console.error('[INTENSIF] Pengecekan gagal:', err.message));
                }, {
                    scheduled: true,
                    timezone: "Asia/Jakarta"
                });
                scheduledJobs.push(job);

                if (!ATTENDANCE_ONLY) {
                    let siagaTotalMins = hour * 60 + minute - 30;
                    if (siagaTotalMins < 0) siagaTotalMins += 24 * 60;
                    let siagaHour = Math.floor(siagaTotalMins / 60) % 24;
                    let siagaMinute = siagaTotalMins % 60;

                    let siagaJob = cron.schedule(`${siagaMinute} ${siagaHour} * * *`, () => {
                        let greeting = "Pagi";
                        if (hour >= 11 && hour < 15) greeting = "Siang";
                        else if (hour >= 15 && hour < 18) greeting = "Sore";
                        else if (hour >= 18) greeting = "Malam";

                        let msg = `🚨 *SIAGA 1: KELAS SEGERA DIMULAI!* 🚨\n\nSelamat ${greeting} rek! ☕\n30 menit lagi kelas *${jadwal.matkul}* (Jam ${jadwal.jam}) akan segera dimulai.\n\nJangan lupa cuci muka, prepare *device*, dan pantau grup buat absen ya! 🏃‍♂️💨`;
                        sendPremiumAnnouncement(client, process.env.TARGET_GROUP_ID, msg);
                    }, {
                        scheduled: true,
                        timezone: "Asia/Jakarta"
                    });
                    scheduledJobs.push(siagaJob);
                }
                console.log(`[JADWAL] -> ${jadwal.matkul} dijadwalkan pada ${jadwal.jam}.`);
            }
        });
    } else {
        console.log(`[JADWAL] Tidak ada kelas pada hari ${todayName}.`);
    }
}

function setupCronJobs(client) {
    if (SAFE_MODE && !ATTENDANCE_ONLY) {
        console.warn('[SAFE_MODE] Cron otomatis dimatikan karena SAFE_MODE=true dan ATTENDANCE_ONLY=false. Set SAFE_MODE=false untuk mengaktifkan briefing/reminder/SIAGA/portal acak.');
        return;
    }

    if (ATTENDANCE_ONLY) {
        console.log('[ATTENDANCE] Mode absensi saja aktif: cek absensi otomatis + notif, tanpa briefing/reminder/SIAGA.');
        if (!SCRAPER_ENABLED) {
            console.warn('[ATTENDANCE] ATTENDANCE_ONLY=true tapi SCRAPER_ENABLED=false. Set SCRAPER_ENABLED=true agar pengecekan absensi berjalan.');
        }
    }

    if (!ACADEMIC_FEATURES_ENABLED) {
        console.log('[KULIAH] Fitur kuliah dan seluruh automasi akademik dijeda sementara; game/fitur umum tetap aktif.');
        const data = loadData();
        if (data.minggu_ke !== 1) {
            data.minggu_ke = 1;
            saveData(data);
            console.log('[KULIAH] Semester 4 sedang libur; minggu disetel ke 1 dan tidak akan bertambah otomatis.');
        }
    }

    scheduleTodayClasses(client);

    if (!ATTENDANCE_ONLY && ACADEMIC_FEATURES_ENABLED) {
        console.log('[CRON] Briefing pagi 06:00, reminder tugas 07:00, SIAGA, ganti minggu Senin 00:00, dan cek portal acak aktif.');
    }

    if (ACADEMIC_FEATURES_ENABLED && SCRAPER_ENABLED) cron.schedule('1 0 * * *', async () => {
        if (!SCRAPER_ENABLED) {
            console.log('[SCRAPER] Sinkronisasi tengah malam dilewati karena SCRAPER_ENABLED=false.');
            return;
        }
        console.log('[SISTEM] Memulai rutinitas tengah malam: Sinkronisasi ETHOL...');
        try {
            await syncJadwalTugas();
            console.log('[SISTEM] Sinkronisasi selesai. Membaca jadwal baru untuk hari ini...');
            scheduleTodayClasses(client);
        } catch (err) {
            console.error('Gagal menjalankan syncJadwalTugas cron:', err);
        } finally {
            await flushOwnerAlerts(client);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Jakarta"
    });

    // Backup harian database absensi (jalan di semua mode, termasuk ATTENDANCE_ONLY).
    cron.schedule(process.env.BACKUP_CRON || '30 23 * * *', () => {
        const result = backupDatabase();
        if (result.ok) {
            console.log(`[BACKUP] absensi_data.json tersimpan (${Math.round(result.size / 1024)} KB, sisa ${result.kept} backup).`);
        } else {
            console.error(`[BACKUP] Gagal backup: ${result.reason}`);
            queueOwnerAlert(`Backup database absensi gagal.\nDetail: ${result.reason}`, { key: 'backup' });
            flushOwnerAlerts(client).catch(() => {});
        }
    }, {
        scheduled: true,
        timezone: "Asia/Jakarta"
    });

    if (ATTENDANCE_ONLY) {
        return;
    }

    if (ACADEMIC_FEATURES_ENABLED) cron.schedule('0 6 * * *', async () => {
        try {
            let data = loadData();
            const namaHari = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'];
            let todayStr = new Date().toLocaleString("en-US", {timeZone: "Asia/Jakarta"});
            let todayName = namaHari[new Date(todayStr).getDay()];

            let jadwalHariIni = (data.daftar_jadwal && data.daftar_jadwal[todayName]) ? data.daftar_jadwal[todayName] : [];
            let tugasList = data.daftar_tugas || [];
            
            let msg = `🌅 *DAILY MORNING BRIEFING* 🌅\n\nSelamat pagi semuanya! Berikut adalah ringkasan hari ini (*${todayName.toUpperCase()}*):\n\n`;
            
            if (jadwalHariIni.length > 0) {
                msg += `📚 *JADWAL KULIAH HARI INI:*\n`;
                jadwalHariIni.forEach((j, i) => {
                    let jamStr = j.jam_selesai ? `${j.jam} - ${j.jam_selesai}` : j.jam;
                    let ruangStr = (j.ruangan && j.ruangan !== 'undefined') ? j.ruangan : 'Online/Belum ditentukan';
                    msg += `${i + 1}. *${j.matkul}*\n   ⏰ ${jamStr}\n   📍 ${ruangStr}\n`;
                });
                msg += `\n`;
            } else {
                msg += `🎉 *Tidak ada jadwal kuliah hari ini!* Waktunya healing atau ngerjain tugas.\n\n`;
            }

            let tugasBelum = tugasList.filter(t => t.status && typeof t.status === 'string' && t.status.toLowerCase().includes('belum'));
            if (tugasBelum.length > 0) {
                msg += `⚠️ *TUGAS BELUM DIKERJAKAN (${tugasBelum.length}):*\n`;
                tugasBelum.forEach((t, i) => {
                    msg += `${i + 1}. *${t.matkul}* - ${t.judul}\n   ⏳ Deadline: ${t.deadline}\n`;
                });
            } else {
                msg += `✅ *Tidak ada tugas yang belum dikerjakan!* Aman terkendali.\n`;
            }

            msg += `\nSemangat menjalani hari ini! 🔥`;
            sendPremiumAnnouncement(client, process.env.TARGET_GROUP_ID, msg);
        } catch (err) {
            console.error('Gagal mengirim Daily Morning Briefing:', err);
        }
    }, {
        scheduled: true,
        timezone: "Asia/Jakarta"
    });

    if (ACADEMIC_FEATURES_ENABLED && SCRAPER_ENABLED) {
        // Tunda sinkronisasi awal agar Chromium tidak berebut CPU saat WhatsApp baru connect.
        academicTimers.push(setTimeout(() => {
            syncJadwalTugas()
                .then(() => scheduleTodayClasses(client))
                .catch(console.error)
                .finally(() => flushOwnerAlerts(client).catch(() => {}));
        }, ETHOL_SYNC_START_DELAY_MS));
    } else {
        console.log('[SCRAPER] Sinkronisasi ETHOL dan pengecekan portal dinonaktifkan sementara.');
    }

    function scheduleRandomCheck() {
        if (!ACADEMIC_FEATURES_ENABLED || !SCRAPER_ENABLED) return;

        const now = new Date();
        const currentHour = now.getHours();

        if (currentHour >= 5 && currentHour <= 21) {
            console.log('Menjalankan pengecekan portal kampus secara acak...');
            checkPortal(client).catch(err => console.error('[PORTAL] Pengecekan acak gagal:', err.message));
        } else {
            console.log(`[${now.toLocaleTimeString('id-ID')}] Di luar jam kerja (05:00 - 21:00). Pengecekan ditunda.`);
        }

        const minMs = 15 * 60 * 1000;
        const maxMs = 30 * 60 * 1000;
        const randomDelay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;

        const nextRun = new Date(now.getTime() + randomDelay);
        console.log(`[Jadwal] Pengecekan berikutnya pada: ${nextRun.toLocaleTimeString('id-ID')} (Jeda: ${Math.round(randomDelay/60000)} menit)`);

        academicTimers.push(setTimeout(scheduleRandomCheck, randomDelay));
    }

    if (ACADEMIC_FEATURES_ENABLED && SCRAPER_ENABLED) {
        // Jangan langsung membuka Chromium setelah connect; beri koneksi WhatsApp waktu stabil.
        academicTimers.push(setTimeout(() => {
            console.log('[PORTAL] Memulai pengecekan portal pertama setelah bot stabil...');
            scheduleRandomCheck();
        }, PORTAL_START_DELAY_MS));
    }

    if (ACADEMIC_FEATURES_ENABLED) cron.schedule('0 0 * * 1', () => {
        // Backup dulu sebelum kemungkinan reset semester menghapus rekap absen.
        const backup = backupDatabase();
        if (backup.ok) {
            console.log(`[BACKUP] Backup sebelum ganti minggu tersimpan (${Math.round(backup.size / 1024)} KB).`);
        } else {
            console.error(`[BACKUP] Backup sebelum ganti minggu gagal: ${backup.reason}`);
        }

        let data = loadData();
        let pesan = "";

        if (data.minggu_ke < 16) {
            data.minggu_ke += 1;
            pesan = `*Pemberitahuan Sistem*\n\nMinggu perkuliahan telah otomatis berganti ke *Minggu ke-${data.minggu_ke}*. Semangat belajar!`;
            console.log(`[Otomatis] Minggu berganti menjadi minggu ke-${data.minggu_ke}`);
        } else {
            data.minggu_ke = 1;
            data.semester = (data.semester || 1) + 1;
            data.jadwal = {}; 
            pesan = `*Pemberitahuan Sistem*\n\nSelamat datang di *Semester ${data.semester}*! Minggu perkuliahan telah direset kembali ke Minggu 1.`;
            console.log(`[Otomatis] Semester ${data.semester} baru dimulai! Reset ke minggu 1.`);
        }

        saveData(data);

        sendPremiumAnnouncement(client, process.env.TARGET_GROUP_ID, pesan);
    }, {
        scheduled: true,
        timezone: "Asia/Jakarta"
    });

    // Reminder kas otomatis. Default: Minggu 19:00 dan Senin 06:00 WIB.
    // Bisa beberapa jadwal sekaligus, pisahkan pakai koma di KAS_REMINDER_CRON.
    if (String(process.env.KAS_REMINDER_ENABLED || 'true') !== 'false') {
        const kasConfigured = !!(loadData().kas_url || process.env.KAS_SPREADSHEET_URL);
        if (!kasConfigured) {
            console.log('[KAS] Reminder kas dilewati: KAS_SPREADSHEET_URL / kas_url belum diatur.');
        } else {
            const kasCrons = String(process.env.KAS_REMINDER_CRON || '0 19 * * 0,0 6 * * 1')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);

            const runKasReminder = async () => {
                try {
                    const result = await checkKasAndSend(client, process.env.TARGET_GROUP_ID, false);
                    if (result) console.log(`[KAS] ${result}`);
                } catch (err) {
                    console.error('[KAS] Reminder kas gagal:', err?.message || err);
                    queueOwnerAlert(`Reminder kas gagal dikirim.\nDetail: ${String(err?.message || err).slice(0, 300)}`, { key: 'kas' });
                    flushOwnerAlerts(client).catch(() => {});
                }
            };

            for (const expr of kasCrons) {
                try {
                    cron.schedule(expr, runKasReminder, { scheduled: true, timezone: 'Asia/Jakarta' });
                    console.log(`[CRON] Reminder kas aktif (${expr}).`);
                } catch (err) {
                    console.error(`[KAS] Jadwal kas tidak valid (${expr}):`, err?.message || err);
                }
            }
        }
    }

    // Health check ringan: RAM kritis / database rusak -> alert owner.
    cron.schedule('*/30 * * * *', () => {
        try {
            const minFree = Number(process.env.ALERT_MIN_FREE_MEMORY_MB || 120);
            const freeMb = os.freemem() / 1024 / 1024;
            if (minFree > 0 && freeMb < minFree) {
                sendOwnerAlert(client, `RAM menipis: sisa ${freeMb.toFixed(0)} MB (ambang ${minFree} MB).`, {
                    key: 'ram',
                    cooldownMs: 60 * 60 * 1000,
                }).catch(() => {});
            }
        } catch (err) {
            // abaikan
        }

        try {
            const { DB_PATH } = require('./src/backup');
            if (fs.existsSync(DB_PATH) && !isValidDbFile(DB_PATH)) {
                sendOwnerAlert(client, 'File absensi_data.json terdeteksi rusak / tidak bisa dibaca. Segera cek backup terakhir.', {
                    key: 'db',
                    cooldownMs: 6 * 60 * 60 * 1000,
                }).catch(() => {});
            }
        } catch (err) {
            // abaikan
        }

        flushOwnerAlerts(client).catch(() => {});
    }, {
        scheduled: true,
        timezone: "Asia/Jakarta"
    });

    const fakeVerif = {
        key: { id: '12345678901234567890123456789012', fromMe: false, participant: '0@s.whatsapp.net', remoteJid: process.env.TARGET_GROUP_ID },
        message: { conversation: "SMARTBOT by RzkyAds" }
    };

    async function sendHidetagWithRetry(pesanTeks, logContext, maxRetries = 3) {
        const targetGroupId = String(process.env.TARGET_GROUP_ID || '').trim();
        if (!targetGroupId) {
            console.error(`[${logContext}] TARGET_GROUP_ID kosong; hidetag dibatalkan.`);
            return false;
        }
        if (isBlockedGroup(targetGroupId)) {
            console.error(`[${logContext}] Grup ${targetGroupId} ada di daftar blokir; hidetag dibatalkan.`);
            return false;
        }

        for (let i = 0; i < maxRetries; i++) {
            try {
                let metadata = await client.groupMetadata(targetGroupId);
                let participants = capMentions(metadata.participants.map(p => p.id));
                await client.sendMessage(targetGroupId, { text: pesanTeks, mentions: participants }, { quoted: fakeVerif });
                console.log(`[${logContext}] Berhasil mengirim hidetag.`);
                return true;
            } catch (err) {
                console.error(`[${logContext}] Gagal get chat (Percobaan ${i+1}/${maxRetries}):`, err?.message || err);
                if (isFatalSendError(err)) {
                    console.error(`[${logContext}] Writer/koneksi bermasalah; retry dihentikan.`);
                    return false;
                }
                if (i === maxRetries - 1) {
                    console.log(`[${logContext}] Mengirim tanpa hidetag sebagai fallback...`);
                    await client.sendMessage(targetGroupId, { text: pesanTeks }, { quoted: fakeVerif }).catch(e => console.error(`[${logContext}] Fallback gagal:`, e?.message || e));
                    return false;
                }
                await new Promise(resolve => setTimeout(resolve, 15000)); // Tunggu 15 detik
            }
        }
        return false;
    }

    if (ACADEMIC_FEATURES_ENABLED) cron.schedule('0 7 * * *', async () => {
        let data = loadData();
        let tugas = data.daftar_tugas || [];
        if (tugas.length === 0) return;

        let pesanReminder = "";
        let count = 0;
        
        let now = new Date(new Date().toLocaleString("en-US", {timeZone: "Asia/Jakarta"}));
        let hrIniStr = now.getFullYear() + "-" + String(now.getMonth()+1).padStart(2, '0') + "-" + String(now.getDate()).padStart(2, '0');
        
        let besok = new Date(now);
        besok.setDate(besok.getDate() + 1);
        let besokTgl = besok.getFullYear() + "-" + String(besok.getMonth()+1).padStart(2, '0') + "-" + String(besok.getDate()).padStart(2, '0');

        tugas.forEach(t => {
            let deadlineDateOnly = t.deadline ? t.deadline.substring(0, 10) : "";
            if (deadlineDateOnly === besokTgl || deadlineDateOnly === hrIniStr) {
                let sisa = deadlineDateOnly === hrIniStr ? "*(HARI INI! 😱)*" : "*(H-1 BESOK ⚠️)*";
                pesanReminder += `- *${t.matkul}*: ${t.judul || t.deskripsi} ${sisa}\n`;
                count++;
            }
        });

        if (count > 0) {
            let pesanAkhir = `🚨 *REMINDER TUGAS KELAS* 🚨\n\nPerhatian semuanya, ada ${count} tugas yang mendesak untuk segera diselesaikan:\n\n${pesanReminder}\nMohon segera dikerjakan ya! Ketik *.tugas* untuk melihat seluruh daftar tugas.`;
            await sendHidetagWithRetry(`🔊 *PENGUMUMAN*\n\n${pesanAkhir}`, "Pengingat Tugas");
        }
    }, {
        scheduled: true,
        timezone: "Asia/Jakarta"
    });

    // Reminder subuh + kas kelas dihapus agar tidak mengirim hidetag dini hari.
    // Ini mengurangi risiko ban dan beban pengiriman otomatis.

    async function updateAutoBio() {
        try {
            let nowStr = new Date().toLocaleTimeString("id-ID", {timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit"});
            let bio = `🟢 Aktif | Mengawal Absensi Mahasiswa | Update: ${nowStr} WIB`;
            // Fitur ini dinonaktifkan sementara karena WhatsApp Business sering mendiskonek bot 
            // setiap kali profil diubah terlalu cepat.
            // await client.updateProfileStatus(bio);
            // console.log(`[Auto-Bio] Berhasil memperbarui Bio WhatsApp: ${bio}`);
        } catch(e) {
            console.error("Gagal update Bio:", e);
        }
    }

    // Panggil sekali saat pertama kali bot siap
    // updateAutoBio();

    // Jadwalkan setiap 10 menit agar update terlihat
    // cron.schedule('*/10 * * * *', updateAutoBio, {
    //     scheduled: true,
    //     timezone: "Asia/Jakarta"
    // });
}

startBot().catch((err) => {
    console.error('[STARTUP] Gagal memulai bot:', err);
    process.exit(1);
});
