import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

dns.setDefaultResultOrder('ipv4first');
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  BOT_CONFIG,
  buildSystemPrompt,
  buildVipPartnerRule,
  detectVipPartnerIdentity,
  enforceConciseReply,
  findContactRule,
  formatWhatsAppJid,
} from './persona.mjs';

const PORT = Number(process.env.PORT || 3000);
const AUTH_DIR = path.resolve('./auth_info_baileys');
const PUBLIC_URL_FILE = path.join(AUTH_DIR, '.public_url');
const logger = pino({ level: 'warn' });

const rawApiKey = (process.env.GEMINI_API_KEY || '').trim();
if (!rawApiKey) {
  console.error('خطأ: متغير GEMINI_API_KEY غير موجود في البيئة (Environment Variables).');
  process.exit(1);
}

let detectedPublicUrl = '';
try {
  if (fs.existsSync(PUBLIC_URL_FILE)) {
    detectedPublicUrl = fs.readFileSync(PUBLIC_URL_FILE, 'utf8').trim();
  }
} catch {}

function getExternalUrl() {
  return (
    process.env.PUBLIC_URL ||
    process.env.SNAPDEPLOY_URL ||
    process.env.APP_URL ||
    detectedPublicUrl ||
    ''
  )
    .trim()
    .replace(/\/$/, '');
}

function saveDetectedPublicUrl(req) {
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (
    !rawHost ||
    rawHost.startsWith('localhost') ||
    rawHost.startsWith('127.0.0.1') ||
    rawHost.startsWith('0.0.0.0')
  ) {
    return;
  }
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() || 'https';
  const url = `${proto}://${rawHost}`.replace(/\/$/, '');
  if (url !== detectedPublicUrl) {
    detectedPublicUrl = url;
    try {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
      fs.writeFileSync(PUBLIC_URL_FILE, url, 'utf8');
    } catch {}
  }
}

function clearAuthDirKeepingMeta() {
  if (!fs.existsSync(AUTH_DIR)) return;
  for (const entry of fs.readdirSync(AUTH_DIR)) {
    if (entry === '.public_url') continue;
    try {
      fs.rmSync(path.join(AUTH_DIR, entry), { recursive: true, force: true });
    } catch {}
  }
}

// استعادة جلسة واتساب تلقائياً عند التشغيل لو متغير WHATSAPP_SESSION_B64 موجود (لا يحتاج QR بعد الريستارت)
function restoreSessionFromEnv() {
  const b64 = (process.env.WHATSAPP_SESSION_B64 || '').trim();
  if (!b64) return;
  const credsPath = path.join(AUTH_DIR, 'creds.json');
  if (fs.existsSync(credsPath)) return;
  try {
    const decoded = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    for (const [name, contentB64] of Object.entries(decoded)) {
      const safeName = path.basename(name);
      if (safeName.startsWith('.')) continue;
      const target = path.resolve(AUTH_DIR, safeName);
      if (!target.startsWith(AUTH_DIR + path.sep)) continue;
      fs.writeFileSync(target, Buffer.from(String(contentB64), 'base64'));
    }
    console.log('تمت استعادة جلسة واتساب تلقائياً من WHATSAPP_SESSION_B64.');
  } catch (err) {
    console.error('تعذر استعادة جلسة واتساب من المتغير:', err?.message || err);
  }
}

function exportSessionToBase64() {
  if (!fs.existsSync(AUTH_DIR)) return '';
  const files = fs.readdirSync(AUTH_DIR);
  const bundle = {};
  for (const file of files) {
    if (file.startsWith('.')) continue;
    const full = path.join(AUTH_DIR, file);
    if (fs.statSync(full).isFile()) {
      bundle[file] = fs.readFileSync(full).toString('base64');
    }
  }
  return Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64');
}

function normalizePairingDigits(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.startsWith('01') && digits.length === 11) {
    return `2${digits}`;
  }
  return digits;
}

function verifyAdminPin(pinInput) {
  const expected = (process.env.ADMIN_PIN || '').trim();
  if (!expected || !pinInput) return false;
  const a = Buffer.from(String(pinInput).trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

restoreSessionFromEnv();

// تنظيف أي جلسة غير مسجلة فعلياً عند بدء التشغيل (حتى لو وُجدت بيانات me مؤقتة من محاولة ربط لم تكتمل)
try {
  const startupCredsPath = path.join(AUTH_DIR, 'creds.json');
  if (fs.existsSync(startupCredsPath)) {
    const parsedCreds = JSON.parse(fs.readFileSync(startupCredsPath, 'utf8'));
    if (!parsedCreds || parsedCreds.registered !== true) {
      console.log('تم اكتشاف جلسة غير مكتملة الربط، جاري تنظيفها لإظهار QR Code جديد...');
      clearAuthDirKeepingMeta();
    }
  }
} catch {
  clearAuthDirKeepingMeta();
}

// منع توقف السيرفر بسبب أي خطأ شبكة عابر أثناء النوم
process.on('uncaughtException', (err) => {
  console.error('تم احتواء خطأ غير متوقع لاستمرار التشغيل:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('تم احتواء رفض غير معالج لاستمرار التشغيل:', reason?.message || reason);
});

// دعم المفاتيح الجديدة (AQ.Ab...) والمفاتيح التقليدية (AIza...) عبر SDK الرسمي
const ai = new GoogleGenAI({ apiKey: rawApiKey });

let botActive = true;
let isSocketOpen = false;
let latestQrDataUrl = '';
let latestPairingCode = '';
let lastPairingError = '';
let connectionStatus = 'جاري تجهيز QR Code للربط بواتساب...';
let lastKeepAliveAt = null;
let lastKeepAliveMs = 0;
let lastWsActivityAt = Date.now();
let keepAliveTimer = null;
let watchdogTimer = null;
let reconnectTimer = null;
let activeSock = null;
let socketReadyForPairing = false;
let isRestartingAfterPair = false;
let isReconnecting = false;
let startInProgress = false;
let geminiStatus = `جاهز (${rawApiKey.startsWith('AQ.') ? 'مفتاح AQ حديث' : 'مفتاح قياسي'})`;

function isActuallyConnected() {
  return Boolean(
    isSocketOpen &&
      activeSock?.user &&
      activeSock?.authState?.creds?.registered === true,
  );
}

// ذاكرة خفيفة (آخر 6 رسائل لكل شات) وحفظ هوية آلاء في حالة التعرف التلقائي عليها
const chatMemory = new Map();
const humanOverrideUntil = new Map();
const discoveredVipSenders = new Set();
// حفظ معرفات رسائل النبضة وردود البوت لمنع أي تكرار لا نهائي
const sentPulseIds = new Set();
const sentBotMsgIds = new Set();

function trackSentBotMsg(id) {
  if (!id) return;
  sentBotMsgIds.add(id);
  if (sentBotMsgIds.size > 200) {
    const first = sentBotMsgIds.values().next().value;
    sentBotMsgIds.delete(first);
  }
}

function scheduleReconnect(delayMs = 2500) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void startWhatsApp();
  }, delayMs);
}

function pushHistory(jid, role, text) {
  const list = chatMemory.get(jid) || [];
  list.push({ role, text: String(text || '').slice(0, 260) });
  if (list.length > 6) list.shift();
  chatMemory.set(jid, list);
}

async function generateSmartReply({
  jid,
  senderCandidates,
  senderName,
  text,
  mediaPart,
  isGroup,
}) {
  let contactRule = findContactRule(...(senderCandidates || [jid]));
  if (contactRule && contactRule.autoReplyEnabled === false) {
    return null;
  }

  const history = chatMemory.get(jid) || [];
  const senderKey = String((senderCandidates && senderCandidates[0]) || jid)
    .split(':')[0]
    .split('@')[0];

  if (
    contactRule?.relationship !== 'vip_partner' &&
    (discoveredVipSenders.has(senderKey) ||
      detectVipPartnerIdentity(text, senderName, isGroup ? [] : history))
  ) {
    discoveredVipSenders.add(senderKey);
    contactRule = buildVipPartnerRule(senderName);
  }

  const systemInstruction = buildSystemPrompt(senderName, contactRule, {
    isGroup,
    platform: 'واتساب',
  });
  const historyBlock = history
    .map((h) => `${h.role === 'user' ? senderName : BOT_CONFIG.botName}: ${h.text}`)
    .join('\n');

  const parts = [];
  if (historyBlock) {
    parts.push({ text: `سياق الشات:\n${historyBlock}\n\nالرسالة الجديدة:` });
  }
  if (mediaPart) parts.push(mediaPart);
  if (text) {
    parts.push({ text });
  } else if (mediaPart?.inlineData?.mimeType?.startsWith('audio/')) {
    parts.push({ text: 'اسمع الفويس نوت ده ورد باختصار طبيعي.' });
  } else if (mediaPart?.inlineData?.mimeType?.startsWith('image/')) {
    parts.push({ text: 'شوف الصورة دي وعلق عليها باختصار طبيعي.' });
  }

  // ترتيب النماذج للسرعة القصوى مع انتقال فوري للبديل إذا تعثر أي نموذج
  const isTextOnly = !mediaPart;
  const candidateModels =
    BOT_CONFIG.ultraFastMode && isTextOnly
      ? [
          {
            model: 'gemini-3.1-flash-lite',
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            timeoutMs: 9000,
          },
          {
            model: 'gemini-4-hydrogen',
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            timeoutMs: 10000,
          },
          {
            model: 'gemini-3.1-flash-lite',
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            timeoutMs: 12000,
          },
        ]
      : [
          {
            model: 'gemini-3.1-flash-lite',
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            timeoutMs: 12000,
          },
          {
            model: 'gemini-4-hydrogen',
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            timeoutMs: 12000,
          },
        ];

  let lastError = null;
  for (const candidate of candidateModels) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), candidate.timeoutMs);
    try {
      const config = {
        systemInstruction,
        abortSignal: controller.signal,
      };
      if (candidate.thinkingConfig) {
        config.thinkingConfig = candidate.thinkingConfig;
      }
      const response = await ai.models.generateContent({
        model: candidate.model,
        contents: { parts },
        config,
      });
      const reply =
        enforceConciseReply((response.text || '').trim()) ||
        (response.text || '').trim();
      if (reply) {
        geminiStatus = `متصل (${candidate.model})`;
        return reply;
      }
    } catch (err) {
      lastError = err;
      const msg = err?.message || String(err);
      console.error(`محاولة ${candidate.model} فشلت، التبديل للبديل:`, msg);
    } finally {
      clearTimeout(timer);
    }
  }

  geminiStatus = `خطأ في الاتصال: ${lastError?.message || 'غير معروف'}`;
  throw lastError;
}

// إرسال نبضة واتساب حقيقية (مع حذف تلقائي للنقطة بعد 4 ثواني لتبقى المحادثة نظيفة)
async function sendWhatsAppPulse(sock) {
  if (!sock || !sock.user) return false;

  await sock.sendPresenceUpdate('available');
  lastWsActivityAt = Date.now();

  let targetJid = null;
  if (
    BOT_CONFIG.keepAliveTargetType === 'custom' &&
    BOT_CONFIG.keepAliveCustomNumber
  ) {
    targetJid = formatWhatsAppJid(BOT_CONFIG.keepAliveCustomNumber);
  } else if (sock.user?.id) {
    const bareNumber = sock.user.id.split(':')[0].split('@')[0];
    targetJid = `${bareNumber}@s.whatsapp.net`;
  }

  if (targetJid) {
    try {
      const sent = await sock.sendMessage(targetJid, {
        text: BOT_CONFIG.keepAliveMessage || '.',
      });
      if (sent?.key?.id) {
        sentPulseIds.add(sent.key.id);
        trackSentBotMsg(sent.key.id);
        if (sentPulseIds.size > 100) {
          const first = sentPulseIds.values().next().value;
          sentPulseIds.delete(first);
        }
        if (BOT_CONFIG.autoDeletePulse) {
          setTimeout(() => {
            void sock.sendMessage(targetJid, { delete: sent.key }).catch(() => {});
          }, 4000);
        }
      }
    } catch (pulseMsgErr) {
      console.warn('تعذر إرسال رسالة النبضة النصية لكن الاتصال مستمر:', pulseMsgErr?.message || pulseMsgErr);
    }
  }

  lastKeepAliveMs = Date.now();
  lastKeepAliveAt = new Date().toISOString();
  lastWsActivityAt = Date.now();
  console.log('تم تنشيط اتصال واتساب بنجاح:', lastKeepAliveAt);
  return true;
}

// مراقب الانقطاع الصامت (Zombie Socket Watchdog) كل 3 دقائق لإعادة الربط فوراً لو تجمد الاتصال
function startWatchdogLoop(sock) {
  if (watchdogTimer) clearInterval(watchdogTimer);

  watchdogTimer = setInterval(async () => {
    if (activeSock !== sock || isReconnecting || startInProgress) return;
    try {
      const wsReady = sock.ws?.readyState;
      if (wsReady !== undefined && wsReady !== 1) {
        throw new Error(`WebSocket state is ${wsReady}`);
      }
      await Promise.race([
        sock.sendPresenceUpdate('available'),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Watchdog presence timeout')), 10000),
        ),
      ]);
      lastWsActivityAt = Date.now();
    } catch (err) {
      console.warn('تم رصد تجمد في اتصال واتساب، جاري إعادة الربط التلقائي:', err?.message || err);
      isReconnecting = true;
      try {
        sock.end(new Error('Watchdog reconnect'));
      } catch {}
      setTimeout(() => {
        isReconnecting = false;
        scheduleReconnect(500);
      }, 2500);
    }
  }, 3 * 60 * 1000);
}

// نظام منع نوم الاستضافة والواتساب كل X دقائق
function startKeepAliveLoop(sock) {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  if (!BOT_CONFIG.keepAliveEnabled) return;

  const intervalMs = Math.max(5, BOT_CONFIG.keepAliveIntervalMin) * 60 * 1000;

  // إرسال أول نبضة بعد 10 ثواني من الربط للتأكد فوراً من وصولها للرقم المحدد
  setTimeout(() => {
    if (activeSock === sock && sock.user) {
      void sendWhatsAppPulse(sock).catch(() => {});
    }
  }, 10000);

  keepAliveTimer = setInterval(async () => {
    try {
      await sendWhatsAppPulse(sock);

      const externalUrl = getExternalUrl();
      if (externalUrl) {
        await fetch(`${externalUrl}/pulse`, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
            Accept: 'application/json',
          },
        }).catch(() => {});
      }
    } catch (err) {
      console.error('تعذر إرسال نبضة منع النوم:', err?.message || err);
    }
  }, intervalMs);
}

// مؤقت مستقل للـ HTTP Ping كل 5 دقائق
setInterval(async () => {
  const externalUrl = getExternalUrl();
  if (!externalUrl) return;
  await fetch(`${externalUrl}/pulse`, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      Accept: 'application/json',
    },
  }).catch(() => {});
}, 5 * 60 * 1000);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function waitForPairingSocket(timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (isActuallyConnected() || activeSock?.authState?.creds?.registered === true) {
      return false;
    }
    if (activeSock && socketReadyForPairing) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return Boolean(
    activeSock &&
      socketReadyForPairing &&
      activeSock.authState?.creds?.registered !== true,
  );
}

async function resetPairingSessionAndRestart() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  isReconnecting = true;
  isSocketOpen = false;
  socketReadyForPairing = false;
  isRestartingAfterPair = false;
  latestQrDataUrl = '';
  latestPairingCode = '';
  lastPairingError = '';
  connectionStatus = 'جاري تصفير الجلسة وتجهيز QR Code جديد...';
  try {
    activeSock?.ev?.removeAllListeners();
    activeSock?.end(new Error('Manual pairing reset'));
  } catch {}
  activeSock = null;
  clearAuthDirKeepingMeta();
  await new Promise((r) => setTimeout(r, 700));
  isReconnecting = false;
  await startWhatsApp();
}

async function requestCodeWithRetry(rawPhone) {
  const digits = normalizePairingDigits(rawPhone || BOT_CONFIG.whatsappNumber);
  if (digits.length < 10 || digits.length > 15) {
    throw new Error('أدخل رقم موبايل صحيح مثل 01032973995.');
  }
  if (isActuallyConnected() || activeSock?.authState?.creds?.registered === true) {
    throw new Error('البوت مرتبط بالفعل.');
  }

  let ready = await waitForPairingSocket(9500);
  if (!ready || !activeSock) {
    await resetPairingSessionAndRestart();
    ready = await waitForPairingSocket(9500);
  }
  if (!activeSock) {
    throw new Error('اتصال واتساب لم يجهز بعد، انتظر 5 ثوانٍ وجرب تصفير الربط.');
  }

  try {
    const rawCode = await activeSock.requestPairingCode(digits);
    if (!rawCode) throw new Error('واتساب لم يرجع كود ربط');
    const formatted = rawCode.match(/.{1,4}/g)?.join('-') || rawCode;
    latestPairingCode = formatted;
    lastPairingError = '';
    return formatted;
  } catch (firstErr) {
    console.warn('فشلت المحاولة الأولى لطلب الكود، جاري تصفير الجلسة والمحاولة مجدداً:', firstErr?.message || firstErr);
    await resetPairingSessionAndRestart();
    const readyAfterReset = await waitForPairingSocket(9500);
    if (!readyAfterReset || !activeSock) {
      lastPairingError = firstErr?.message || 'تعذر تجهيز اتصال واتساب بعد التصفير.';
      throw new Error(lastPairingError);
    }
    try {
      const retryCode = await activeSock.requestPairingCode(digits);
      if (!retryCode) throw new Error('واتساب لم يرجع كود ربط');
      const formatted = retryCode.match(/.{1,4}/g)?.join('-') || retryCode;
      latestPairingCode = formatted;
      lastPairingError = '';
      return formatted;
    } catch (secondErr) {
      lastPairingError = secondErr?.message || 'فشل توليد الكود من خوادم واتساب.';
      throw new Error(lastPairingError);
    }
  }
}

const server = http.createServer(async (req, res) => {
  saveDetectedPublicUrl(req);

  if (req.method === 'POST' && req.url === '/pair-code') {
    try {
      const body = await readJsonBody(req);
      const code = await requestCodeWithRetry(body.phone || BOT_CONFIG.whatsappNumber);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code }));
    } catch (err) {
      const msg = err?.message || 'تعذر توليد كود الربط.';
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/reset-pairing') {
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      await resetPairingSessionAndRestart();
      let code = '';
      if (body.mode === 'code' && (body.phone || BOT_CONFIG.whatsappNumber)) {
        code = await requestCodeWithRetry(body.phone || BOT_CONFIG.whatsappNumber).catch(() => '');
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code, mode: body.mode || 'qr' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'تعذر تصفير الجلسة.' }));
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/session-backup') {
    try {
      const body = await readJsonBody(req);
      if (!verifyAdminPin(body.pin)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'رمز ADMIN_PIN غير مضبوط أو غير صحيح.' }));
        return;
      }
      const sessionB64 = exportSessionToBase64();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ sessionB64 }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'تعذر تصدير الجلسة.' }));
    }
    return;
  }

  if (req.url === '/qr-status') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({
        connected: isActuallyConnected(),
        registered: activeSock?.authState?.creds?.registered === true,
        status: connectionStatus,
        qrDataUrl: latestQrDataUrl,
        pairingCode: latestPairingCode,
        error: lastPairingError,
      }),
    );
    return;
  }

  if (req.url === '/pulse') {
    let pulseTriggered = false;
    try {
      if (
        isActuallyConnected() &&
        Date.now() - lastKeepAliveMs > 4 * 60 * 1000
      ) {
        pulseTriggered = await sendWhatsAppPulse(activeSock);
      } else if (isActuallyConnected()) {
        await activeSock.sendPresenceUpdate('available').catch(() => {});
        lastWsActivityAt = Date.now();
      }
    } catch {}

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        connected: isActuallyConnected(),
        status: connectionStatus,
        pulseTriggered,
        lastKeepAliveAt,
        idleSeconds: Math.round((Date.now() - lastWsActivityAt) / 1000),
      }),
    );
    return;
  }

  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        connected: isActuallyConnected(),
        botActive,
        status: connectionStatus,
        geminiStatus,
        keepAliveEnabled: BOT_CONFIG.keepAliveEnabled,
        keepAliveIntervalMin: BOT_CONFIG.keepAliveIntervalMin,
        keepAliveTarget: BOT_CONFIG.keepAliveCustomNumber || BOT_CONFIG.whatsappNumber,
        lastKeepAliveAt,
        idleSeconds: Math.round((Date.now() - lastWsActivityAt) / 1000),
      }),
    );
    return;
  }

  if (req.url?.startsWith('/qr.png')) {
    if (!latestQrDataUrl) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('QR not ready');
      return;
    }
    const base64Png = latestQrDataUrl.split(',')[1] || '';
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'no-store',
    });
    res.end(Buffer.from(base64Png, 'base64'));
    return;
  }

  if (req.url?.startsWith('/qr')) {
    const extUrl = getExternalUrl();
    const isConnectedQr = isActuallyConnected();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${BOT_CONFIG.botName} — ربط QR Code</title>
</head>
<body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;max-width:410px;width:100%;text-align:center;">
    <h1 style="margin:0 0 6px;font-size:20px;">ربط واتساب عبر QR Code — ${BOT_CONFIG.botName}</h1>
    <p id="statusLine" style="margin:0 0 14px;color:#475569;font-size:13px;">${connectionStatus}</p>
    <div id="qrBox">
    ${isConnectedQr
      ? `<div style="padding:14px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;color:#065f46;font-size:14px;font-weight:700;">واتساب متصل ويعمل الآن على ${BOT_CONFIG.whatsappNumber}</div>`
      : latestQrDataUrl
        ? `<img src="${latestQrDataUrl}" alt="WhatsApp QR" style="width:260px;height:260px;border:1px solid #cbd5e1;border-radius:12px;display:block;margin:0 auto 12px;" />
           <p style="margin:0 0 12px;font-size:12px;color:#475569;">افتح واتساب ← الأجهزة المرتبطة ← ربط جهاز وامسح الرمز.</p>`
        : `<p style="padding:18px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;font-size:13px;color:#475569;">جاري تجهيز صورة QR، ستظهر تلقائياً خلال ثوانٍ...</p>`}
    </div>
    <div style="margin-top:14px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
      <button onclick="resetForNewQr()" style="padding:8px 14px;background:#e2e8f0;color:#0f172a;border:none;border-radius:8px;cursor:pointer;font-size:12px;">تحديث / QR جديد</button>
      <a href="/" style="display:inline-block;padding:8px 14px;background:#047857;color:#fff;text-decoration:none;border-radius:8px;font-size:12px;">الصفحة الرئيسية</a>
    </div>
    ${extUrl ? `<p style="margin:12px 0 0;font-size:11px;color:#64748b;direction:ltr;">${extUrl}/qr</p>` : ''}
  </div>
  <script>
    async function resetForNewQr() {
      const box = document.getElementById('qrBox');
      if (box) box.innerHTML = '<p style="padding:18px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;font-size:13px;color:#475569;">جاري تصفير الجلسة وتوليد QR جديد...</p>';
      await fetch('/reset-pairing', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ mode: 'qr' }) });
    }
    setInterval(async () => {
      try {
        const r = await fetch('/qr-status', { cache: 'no-store' });
        const d = await r.json();
        const st = document.getElementById('statusLine');
        if (st && d.status) st.textContent = d.status;
        const box = document.getElementById('qrBox');
        if (!box) return;
        if (d.connected) {
          box.innerHTML = '<div style="padding:14px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;color:#065f46;font-size:14px;font-weight:700;">واتساب متصل ويعمل الآن على ${BOT_CONFIG.whatsappNumber}</div>';
        } else if (d.qrDataUrl) {
          box.innerHTML = '<img src="' + d.qrDataUrl + '" alt="WhatsApp QR" style="width:260px;height:260px;border:1px solid #cbd5e1;border-radius:12px;display:block;margin:0 auto 12px;" /><p style="margin:0 0 12px;font-size:12px;color:#475569;">افتح واتساب ← الأجهزة المرتبطة ← ربط جهاز وامسح الرمز.</p>';
        }
      } catch {}
    }, 2500);
  </script>
</body>
</html>`);
    return;
  }

  const isConnected = isActuallyConnected();
  const hasAdminPin = Boolean((process.env.ADMIN_PIN || '').trim());
  const extUrl = getExternalUrl();
  const pulseEndpoint = extUrl ? `${extUrl}/pulse` : '';
  const qrPageUrl = extUrl ? `${extUrl}/qr` : '/qr';
  const pulseTarget =
    BOT_CONFIG.keepAliveTargetType === 'custom' && BOT_CONFIG.keepAliveCustomNumber
      ? BOT_CONFIG.keepAliveCustomNumber
      : BOT_CONFIG.whatsappNumber;

  const googleAppsScriptSnippet = `var BOT_PULSE_URL = '${pulseEndpoint || 'https://YOUR-BOT-URL/pulse'}';

function pingBot() {
  for (var attempt = 0; attempt < 2; attempt++) {
    try {
      var res = UrlFetchApp.fetch(BOT_PULSE_URL, { method: 'get', muteHttpExceptions: true });
      Logger.log('Pulse status: ' + res.getResponseCode());
      if (res.getResponseCode() < 500) break;
    } catch (e) {
      Logger.log('Pulse retry: ' + e);
    }
    Utilities.sleep(2000);
  }
}

function setupAutoPing() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'pingBot') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('pingBot').timeBased().everyMinutes(5).create();
  pingBot();
}`;

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const qrHtml = `<div style="margin-top:14px;padding:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;text-align:center;">
    <div style="font-weight:700;font-size:14px;margin-bottom:8px;">الربط المباشر بـ QR Code (الوضع الافتراضي)</div>
    <div id="liveQrContainer">
    ${latestQrDataUrl
      ? `<img src="${latestQrDataUrl}" alt="WhatsApp QR" style="width:230px;height:230px;border:1px solid #cbd5e1;border-radius:10px;display:block;margin:0 auto 10px;" />`
      : `<p style="margin:0 0 10px;font-size:12px;color:#475569;padding:16px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;">جاري تجهيز صورة QR Code تلقائياً، ستظهر خلال ثوانٍ...</p>`}
    </div>
    <p style="margin:8px 0 10px;font-size:12px;color:#475569;">افتح واتساب ← الأجهزة المرتبطة ← ربط جهاز وامسح الرمز.</p>
    <div style="display:flex;gap:6px;align-items:center;">
      <input id="qrUrlInput" readonly value="${qrPageUrl}" style="flex:1;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;font-family:monospace;font-size:11px;direction:ltr;background:#fff;" />
      <button onclick="copyById('qrUrlInput', this)" style="padding:6px 10px;background:#0f172a;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:11px;">نسخ رابط QR</button>
    </div>
    <div style="margin-top:10px;">
      <button onclick="resetPairing('qr')" style="padding:7px 14px;background:#e2e8f0;color:#0f172a;border:none;border-radius:8px;cursor:pointer;font-size:12px;">تصفير الجلسة وإظهار QR جديد</button>
    </div>
  </div>`;

  const errorBanner = lastPairingError
    ? `<div style="margin-top:10px;padding:8px 10px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;color:#b91c1c;font-size:12px;">${lastPairingError}</div>`
    : '';

  const pairingSection = isConnected
    ? `<div style="margin:14px 0;padding:12px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;color:#065f46;font-size:13px;">
         <div style="font-weight:700;">واتساب متصل ويعمل بنجاح على ${BOT_CONFIG.whatsappNumber}</div>
         <div style="font-size:12px;margin-top:4px;">نبضة منع النوم: يرسل "${BOT_CONFIG.keepAliveMessage || '.'}" إلى ${pulseTarget} كل ${BOT_CONFIG.keepAliveIntervalMin} دقائق.</div>
         ${lastKeepAliveAt ? `<div style="font-size:11px;margin-top:4px;color:#047857;">آخر نبضة: ${lastKeepAliveAt}</div>` : ''}
         <div style="margin-top:10px;">
           <button onclick="resetPairing('qr')" style="padding:6px 12px;background:#ffffff;color:#065f46;border:1px solid #6ee7b7;border-radius:8px;cursor:pointer;font-size:12px;">فصل الجلسة وإظهار QR جديد</button>
         </div>
       </div>`
    : `${qrHtml}<div style="margin-top:14px;padding:14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;text-align:right;">
        <div style="font-weight:700;font-size:13px;margin-bottom:6px;">أو الربط برقم الموبايل (8 أرقام عند الطلب فقط)</div>
        <p style="font-size:11px;color:#475569;margin:0 0 10px;">اضغط الزر فقط إذا كنت تريد الربط بكود 8 أرقام بدلاً من مسح QR Code.</p>
        <div style="display:flex;gap:8px;">
          <input id="phoneInput" type="text" placeholder="01032973995" value="${BOT_CONFIG.whatsappNumber}" style="flex:1;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-family:monospace;direction:ltr;" />
          <button onclick="requestCode()" style="padding:8px 14px;background:#047857;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:12px;">طلب كود 8 أرقام</button>
        </div>
        <div id="codeBox" style="margin-top:10px;font-family:monospace;font-size:20px;font-weight:700;letter-spacing:2px;color:#0f172a;text-align:center;">${latestPairingCode}</div>
        ${errorBanner}
        <div style="margin-top:8px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
          <button onclick="copyCode(this)" style="padding:6px 12px;background:#0f172a;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:12px;">نسخ الكود</button>
        </div>
      </div>`;

  const googleScriptSection = `<div style="margin-top:16px;padding:14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;text-align:right;">
       <div style="font-size:13px;font-weight:700;color:#0f172a;margin-bottom:4px;">سكربت Google Apps Script لمنع النوم 24 ساعة (بدون بطاقة دفع)</div>
       <p style="font-size:11px;color:#475569;margin:0 0 8px;">افتح script.google.com بحساب جوجل، الصق هذا الكود ثم اضغط Run على دالة setupAutoPing مرة واحدة فقط:</p>
       <textarea id="gasBox" readonly rows="5" dir="ltr" style="width:100%;box-sizing:border-box;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-family:monospace;font-size:11px;background:#fff;color:#0f172a;">${googleAppsScriptSnippet}</textarea>
       <div style="margin-top:8px;display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;">
         <button onclick="copyById('gasBox', this)" style="padding:6px 12px;background:#047857;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:12px;">نسخ سكربت جوجل</button>
         ${pulseEndpoint ? `<span style="font-family:monospace;font-size:10px;color:#64748b;direction:ltr;">${pulseEndpoint}</span>` : ''}
       </div>
     </div>`;

  const backupSection = isConnected
    ? hasAdminPin
      ? `<div style="margin-top:16px;padding-top:14px;border-top:1px solid #e2e8f0;text-align:right;">
          <div style="font-size:12px;font-weight:600;margin-bottom:6px;">نسخ الجلسة لعدم فقدان الربط بعد أي ريستارت (WHATSAPP_SESSION_B64)</div>
          <div style="display:flex;gap:8px;">
            <input id="pinInput" type="password" placeholder="أدخل ADMIN_PIN" style="flex:1;padding:6px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:12px;" />
            <button onclick="exportSession()" style="padding:6px 12px;background:#0f172a;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:12px;">نسخ الجلسة</button>
          </div>
          <textarea id="sessionOut" readonly rows="2" style="display:none;width:100%;margin-top:8px;font-family:monospace;font-size:11px;padding:6px;border:1px solid #cbd5e1;border-radius:6px;"></textarea>
        </div>`
      : `<div style="margin-top:14px;padding-top:12px;border-top:1px solid #e2e8f0;text-align:right;font-size:11px;color:#64748b;">لحماية ونسخ الجلسة في WHATSAPP_SESSION_B64 بعد أي ريستارت، أضف متغير ADMIN_PIN في إعدادات الاستضافة.</div>`
    : '';

  res.end(`<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${BOT_CONFIG.botName} — واتساب</title></head>
<body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:18px;">
  <div style="background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px;max-width:480px;width:100%;text-align:center;">
    <h1 style="margin:0 0 8px;font-size:22px;">${BOT_CONFIG.botName} — ربط واتساب</h1>
    <p id="connStatusText" style="margin:0 0 6px;color:#475569;font-size:14px;">واتساب: ${connectionStatus}</p>
    <p style="margin:0 0 8px;color:#047857;font-size:13px;">الذكاء الاصطناعي: ${geminiStatus}</p>
    ${pairingSection}
    ${googleScriptSection}
    ${backupSection}
  </div>
  <script>
    const wasConnectedOnLoad = ${isConnected ? 'true' : 'false'};
    async function requestCode() {
      const box = document.getElementById('codeBox');
      const input = document.getElementById('phoneInput');
      if (!box || !input) return;
      box.style.fontSize = '14px';
      box.textContent = 'جاري توليد كود الـ 8 أرقام...';
      const r = await fetch('/pair-code', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ phone: input.value }) });
      const d = await r.json();
      box.style.fontSize = d.code ? '20px' : '13px';
      box.textContent = d.code || d.error || 'خطأ';
    }
    async function resetPairing(mode) {
      const qrBox = document.getElementById('liveQrContainer');
      if (qrBox) {
        qrBox.innerHTML = '<p style="margin:0 0 10px;font-size:12px;color:#475569;padding:16px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;">جاري تصفير الجلسة وتجهيز QR Code جديد...</p>';
      }
      const input = document.getElementById('phoneInput');
      await fetch('/reset-pairing', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ mode: mode || 'qr', phone: input ? input.value : '' }) });
      if (wasConnectedOnLoad) location.reload();
    }
    function copyById(id, btn) {
      const el = document.getElementById(id);
      if (!el) return;
      el.select();
      navigator.clipboard?.writeText(el.value);
      if (btn) { const old = btn.textContent; btn.textContent = 'تم النسخ'; setTimeout(() => btn.textContent = old, 1500); }
    }
    function copyCode(btn) {
      const box = document.getElementById('codeBox');
      if (!box) return;
      const txt = box.textContent.trim();
      if (!txt || txt.includes('جاري')) return;
      navigator.clipboard?.writeText(txt);
      if (btn) { const old = btn.textContent; btn.textContent = 'تم النسخ'; setTimeout(() => btn.textContent = old, 1500); }
    }
    async function exportSession() {
      const pin = document.getElementById('pinInput').value;
      const out = document.getElementById('sessionOut');
      const r = await fetch('/session-backup', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ pin }) });
      const d = await r.json();
      out.style.display = 'block';
      out.value = d.sessionB64 || d.error || 'خطأ';
    }
    if (!wasConnectedOnLoad) {
      setInterval(async () => {
        try {
          const r = await fetch('/qr-status', { cache: 'no-store' });
          const d = await r.json();
          const st = document.getElementById('connStatusText');
          if (st && d.status) st.textContent = 'واتساب: ' + d.status;
          if (d.connected) {
            location.reload();
            return;
          }
          const qrBox = document.getElementById('liveQrContainer');
          if (qrBox && d.qrDataUrl) {
            qrBox.innerHTML = '<img src="' + d.qrDataUrl + '" alt="WhatsApp QR" style="width:230px;height:230px;border:1px solid #cbd5e1;border-radius:10px;display:block;margin:0 auto 10px;" />';
          }
        } catch {}
      }, 2500);
    }
  </script>
</body>
</html>`);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`خادم ${BOT_CONFIG.botName} شغال على بورت ${PORT}`);
});

async function startWhatsApp() {
  if (startInProgress) return;
  startInProgress = true;
  isSocketOpen = false;
  socketReadyForPairing = false;

  try {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (activeSock) {
      try {
        activeSock.ev?.removeAllListeners();
        activeSock.end(new Error('Replaced by fresh socket'));
      } catch {}
      activeSock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest?.version;
    } catch (verErr) {
      console.warn('تعذر جلب أحدث إصدار Baileys، سيتم استخدام الإصدار المدمج:', verErr?.message || verErr);
    }

    const socketConfig = {
      logger,
      auth: state,
      printQRInTerminal: false,
      browser: Browsers.macOS('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 20000,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 20000,
    };
    if (version) {
      socketConfig.version = version;
    }

    const sock = makeWASocket(socketConfig);
    activeSock = sock;
    sock.ev.on('creds.update', saveCreds);

    // لو PAIRING_PHONE مضبوط في البيئة ولم يتم التسجيل بعد، ننتظر جاهزية السوكيت ثم نطلب كود الربط
    const autoPairPhone = normalizePairingDigits(process.env.PAIRING_PHONE);
    if (!state.creds.registered && autoPairPhone.length >= 10) {
      void (async () => {
        try {
          const ready = await waitForPairingSocket(9500);
          if (ready && activeSock === sock && !sock.authState.creds.registered) {
            const code = await sock.requestPairingCode(autoPairPhone);
            latestPairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
            lastPairingError = '';
            console.log('كود الربط عبر رقم الموبايل (8 أرقام):', latestPairingCode);
          }
        } catch (err) {
          lastPairingError = err?.message || 'فشل توليد كود الربط التلقائي';
          console.error('فشل توليد كود الربط التلقائي:', lastPairingError);
        }
      })();
    }

    sock.ev.on('connection.update', async (update) => {
      if (activeSock !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      lastWsActivityAt = Date.now();

      if (connection === 'connecting' || qr) {
        socketReadyForPairing = true;
      }

      if (qr) {
        isSocketOpen = false;
        connectionStatus = 'في انتظار مسح QR Code من تطبيق واتساب';
        latestQrDataUrl = await QRCode.toDataURL(qr);
      }

      if (connection === 'open') {
        if (sock.authState?.creds?.registered === false) {
          isSocketOpen = false;
          connectionStatus = 'الجلسة لم تكتمل بعد — في انتظار الربط...';
          return;
        }
        isSocketOpen = true;
        socketReadyForPairing = false;
        isRestartingAfterPair = false;
        latestQrDataUrl = '';
        latestPairingCode = '';
        lastPairingError = '';
        connectionStatus = 'متصل بواتساب ويعمل الآن';
        console.log('تم ربط واتساب بنجاح!');
        startKeepAliveLoop(sock);
        startWatchdogLoop(sock);
      }

      if (connection === 'close') {
        isSocketOpen = false;
        socketReadyForPairing = false;
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
        if (watchdogTimer) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
        if (isReconnecting) return;

        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.restartRequired || code === 515) {
          isRestartingAfterPair = true;
          connectionStatus = 'جاري إكمال الربط وإعادة الاتصال السريع...';
          scheduleReconnect(800);
          return;
        }

        if (code === DisconnectReason.connectionReplaced || code === 440) {
          connectionStatus = 'تم استبدال الاتصال، جاري إعادة المزامنة بأمان...';
          scheduleReconnect(7000);
          return;
        }

        if (code === DisconnectReason.loggedOut || code === 401) {
          isRestartingAfterPair = false;
          clearAuthDirKeepingMeta();
          connectionStatus = 'انتهت الجلسة السابقة. جاري تجهيز QR Code جديد...';
          scheduleReconnect(1500);
          return;
        }

        connectionStatus = 'انقطع الاتصال، جاري إعادة المحاولة...';
        scheduleReconnect(2500);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (activeSock !== sock) return;
      lastWsActivityAt = Date.now();
      if (type !== 'notify') return;

      const ownNumber = String(sock.user?.id || '').split(':')[0].split('@')[0];
      const ownLid = String(sock.user?.lid || '').split(':')[0].split('@')[0];

      for (const msg of messages) {
        if (!msg.message) continue;
        if (msg.key?.id && (sentPulseIds.has(msg.key.id) || sentBotMsgIds.has(msg.key.id))) {
          continue;
        }

        const jid = msg.key.remoteJid || '';
        if (!jid || jid === 'status@broadcast') continue;

        const isGroup = jid.endsWith('@g.us');
        const msgTimeSec = Number(msg.messageTimestamp || 0);
        if (msgTimeSec && Date.now() / 1000 - msgTimeSec > 120) continue;

        const rawTextBody =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          msg.message.videoMessage?.caption ||
          msg.message.documentMessage?.caption ||
          '';

        const contextInfo =
          msg.message.extendedTextMessage?.contextInfo ||
          msg.message.imageMessage?.contextInfo ||
          msg.message.audioMessage?.contextInfo ||
          msg.message.videoMessage?.contextInfo ||
          msg.message.documentMessage?.contextInfo ||
          msg.message.stickerMessage?.contextInfo ||
          null;

        const pulseText = (BOT_CONFIG.keepAliveMessage || '.').trim();
        const bareJid = jid.split(':')[0].split('@')[0];
        const isSelfChat = Boolean(!isGroup && ownNumber && bareJid === ownNumber);

        if (msg.key.fromMe) {
          const cmd = rawTextBody.trim();
          if (cmd === '!ايقاف') {
            botActive = false;
            const sent = await sock.sendMessage(jid, { text: 'تم إيقاف الرد التلقائي مؤقتاً.' });
            trackSentBotMsg(sent?.key?.id);
            continue;
          } else if (cmd === '!تشغيل') {
            botActive = true;
            const sent = await sock.sendMessage(jid, { text: `تم تشغيل ${BOT_CONFIG.botName} من جديد.` });
            trackSentBotMsg(sent?.key?.id);
            continue;
          } else if (cmd === '!حالة') {
            const uptimeMin = Math.floor(process.uptime() / 60);
            const sent = await sock.sendMessage(jid, {
              text: `حالة ${BOT_CONFIG.botName}: ${botActive ? 'شغال' : 'متوقف'} | ${geminiStatus} | مدة التشغيل: ${uptimeMin} دقيقة | آخر نبضة: ${lastKeepAliveAt || 'الآن'}`,
            });
            trackSentBotMsg(sent?.key?.id);
            continue;
          } else if (!isSelfChat) {
            if (!isGroup && cmd !== pulseText) {
              humanOverrideUntil.set(jid, Date.now() + 15 * 60 * 1000);
            }
            continue;
          }
          // في محادثة النفس (لما تكلم نفسك)، تجاهل النقطة وكمل الرد التلقائي على أي رسالة تانية
          if (cmd === pulseText) continue;
        }

        // في المجموعات (@g.us): نظام Meta AI — الرد فقط عند عمل منشن أو ريبلاي على رسالة البوت
        if (isGroup && BOT_CONFIG.groupMentionOnly) {
          const mentionedJids = Array.isArray(contextInfo?.mentionedJid)
            ? contextInfo.mentionedJid
            : [];
          const isJidMentioned = mentionedJids.some((m) => {
            const bare = String(m || '').split(':')[0].split('@')[0];
            return Boolean(bare && ((ownNumber && bare === ownNumber) || (ownLid && bare === ownLid)));
          });
          const lowerText = rawTextBody.toLowerCase();
          const botMentionAlias = `@${BOT_CONFIG.botName}`.toLowerCase();
          const isNameMentioned =
            lowerText.includes(botMentionAlias) ||
            lowerText.includes('@مساعد') ||
            lowerText.includes('@mosaed') ||
            (ownNumber && lowerText.includes(`@${ownNumber}`));

          const quotedParticipantBare = String(contextInfo?.participant || '')
            .split(':')[0]
            .split('@')[0];
          const isReplyToBot = Boolean(
            (quotedParticipantBare &&
              ((ownNumber && quotedParticipantBare === ownNumber) ||
                (ownLid && quotedParticipantBare === ownLid))) ||
              (contextInfo?.stanzaId && sentBotMsgIds.has(contextInfo.stanzaId)),
          );

          if (!isJidMentioned && !isNameMentioned && !isReplyToBot) {
            continue;
          }
        }

        // تجاهل رسالة النبضة (.) لو وصلت من الرقم المحدد أو أي طرف لتجنب رد الذكاء الاصطناعي عليها
        if (!msg.message.audioMessage && !msg.message.imageMessage && rawTextBody.trim() === pulseText) {
          continue;
        }

        if (!botActive) continue;
        const pausedUntil = humanOverrideUntil.get(jid) || 0;
        if (!isSelfChat && !isGroup && Date.now() < pausedUntil) continue;

        let mediaPart = null;
        try {
          if (msg.message.audioMessage) {
            const buffer = await downloadMediaMessage(msg, 'buffer', {});
            mediaPart = {
              inlineData: {
                mimeType: msg.message.audioMessage.mimetype || 'audio/ogg',
                data: buffer.toString('base64'),
              },
            };
          } else if (msg.message.imageMessage) {
            const buffer = await downloadMediaMessage(msg, 'buffer', {});
            mediaPart = {
              inlineData: {
                mimeType: msg.message.imageMessage.mimetype || 'image/jpeg',
                data: buffer.toString('base64'),
              },
            };
          }
        } catch (mediaErr) {
          console.error('فشل تحميل الميديا:', mediaErr);
        }

        let cleanTextBody = rawTextBody;
        if (isGroup && cleanTextBody) {
          if (ownNumber) {
            cleanTextBody = cleanTextBody.replace(new RegExp(`@${ownNumber}\\b`, 'g'), '');
          }
          if (ownLid) {
            cleanTextBody = cleanTextBody.replace(new RegExp(`@${ownLid}\\b`, 'g'), '');
          }
          cleanTextBody = cleanTextBody.trim();
        }

        if (!cleanTextBody && !mediaPart) continue;

        const senderCandidates = [
          msg.key.participantAlt,
          msg.key.participant,
          msg.key.senderPn,
          msg.key.remoteJidAlt,
          jid,
        ].filter(Boolean);
        const matchedRule = findContactRule(...senderCandidates);
        const senderName = isSelfChat
          ? BOT_CONFIG.ownerName
          : matchedRule?.name || msg.pushName || bareJid;
        void sock.sendPresenceUpdate('composing', jid).catch(() => {});

        try {
          const reply = await generateSmartReply({
            jid,
            senderCandidates,
            senderName,
            text: cleanTextBody,
            mediaPart,
            isGroup,
          });
          if (reply) {
            pushHistory(jid, 'user', `${senderName}: ${cleanTextBody || (mediaPart ? '[رسالة صوتية/صورة]' : '')}`);
            pushHistory(jid, 'assistant', reply);
            const sent = await sock.sendMessage(jid, { text: reply }, { quoted: msg });
            trackSentBotMsg(sent?.key?.id);
          }
        } catch (err) {
          console.error('خطأ في الرد:', err);
        } finally {
          void sock.sendPresenceUpdate('paused', jid).catch(() => {});
        }
      }
    });
  } finally {
    startInProgress = false;
  }
}

startWhatsApp().catch((err) => {
  console.error('خطأ أثناء تشغيل واتساب:', err);
});
