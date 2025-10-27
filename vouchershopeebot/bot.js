// bot.js
// Telegram bot untuk: login QR (Shopee), cek akun, klaim voucher, dan "Cari Voucher" (get_voucher_detail).
// REQUIRE: .env with TELEGRAM_TOKEN and recommended Shopee header values (see below).

require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const querystring = require("querystring");

// ---------------- CONFIG (isi di .env) ----------------
// Create a .env file with at least:
// TELEGRAM_TOKEN=your_telegram_token
// (Optional but recommended for reliable calls)
// SHOPEE_COOKIE=csrftoken=...; SPC_EC=...; SPC_ST=...; ...
// X_CSRFTOKEN=2UlezbS4vPRd...    (value same as csrftoken in cookie)
// USER_AGENT=Mozilla/5.0 (Windows NT 10.0; Win64; x64) ...
// REFERER=https://shopee.co.id/voucher/details?...
// ORIGIN=https://shopee.co.id
// X_API_SOURCE=pc
// X_SHOPEE_LANGUAGE=id
// X_SZ_SDK_VERSION=1.12.23
// X_SAP_RI=...   (optional; from browser if present)
// X_SAP_SEC=...  (optional; from browser if present)
//
// Note: If you prefer, you can paste cookie string to bot chat and it will save for the session.
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
if (!TELEGRAM_TOKEN) {
  console.error("ERROR: TELEGRAM_TOKEN not set in .env");
  process.exit(1);
}

const DEFAULT_SHOPEE_HEADERS = {
  // put defaults; end-user should set accurate values in .env if available
  "User-Agent": process.env.USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  Accept: "application/json",
  "Content-Type": "application/json",
  Referer: process.env.REFERER || "https://shopee.co.id/",
  Origin: process.env.ORIGIN || "https://shopee.co.id",
  "X-Api-Source": process.env.X_API_SOURCE || "pc",
  "X-Shopee-Language": process.env.X_SHOPEE_LANGUAGE || "id",
  "X-Sz-Sdk-Version": process.env.X_SZ_SDK_VERSION || "1.12.23",
  "X-Requested-With": "XMLHttpRequest",
};

// -----------------------------------------------------

const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });

// Per-chat session state
const userSessions = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ===================== UI Menus ===================== */
function mainMenu() {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "🔑 Login Shopee (QR)", callback_data: "scan_qr" }],
        [{ text: "🍪 Cek Akun & Cookie", callback_data: "cek_akun" }],
        [{ text: "🎁 Klaim Voucher", callback_data: "klaim_menu" }],
        [{ text: "🔎 Cari Voucher (detail)", callback_data: "cari_voucher" }],
        [{ text: "🔁 Ganti Akun / Hapus Cookie", callback_data: "ganti_akun" }],
        [{ text: "❌ Batal / Reset", callback_data: "cancel_session" }],
      ],
    },
  };
}

async function sendMainMenu(chatId) {
  await bot.sendMessage(chatId, "📋 Pilih menu:", mainMenu());
}

/* =================== QR Login (existing flow) =================== */
async function pollQrStatus(session, chatId) {
  try {
    while (true) {
      if (!session.lastQrCodeId) break;
      if (session.duration >= 60) {
        await bot.sendMessage(chatId, "⚠️ QR Code kadaluarsa (60s).");
        userSessions.delete(chatId);
        break;
      }

      let statusResp;
      try {
        statusResp = await axios.get(
          `https://shopee.co.id/api/v2/authentication/qrcode_status?qrcode_id=${querystring.escape(
            session.lastQrCodeId
          )}`,
          { headers: DEFAULT_SHOPEE_HEADERS, timeout: 5000 }
        );
      } catch (err) {
        session.duration++;
        await sleep(1000);
        continue;
      }

      const statusData = statusResp.data?.data;
      const status = statusData?.status;
      if (status && status !== session.lastStatus) {
        session.lastStatus = status;
        await bot.sendMessage(chatId, `📱 Status QR: ${status}`);

        if (status === "EXPIRED") {
          userSessions.delete(chatId);
          break;
        }

        if (status === "CONFIRMED") {
          // perform qrcode_login to get cookies
          const qrcodeToken = statusData.qrcode_token;
          const postData = {
            qrcode_token: qrcodeToken,
            device_sz_fingerprint: "OazXiPqlUgm158nr1h09yA==",
            client_identifier: { security_device_fingerprint: "OazXiPqlUgm158nr1h09yA==" },
          };

          let spcCookie = "";
          try {
            const loginResp = await axios.post("https://shopee.co.id/api/v2/authentication/qrcode_login", postData, {
              headers: DEFAULT_SHOPEE_HEADERS,
              timeout: 8000,
            });
            const setCookie = loginResp.headers?.["set-cookie"];
            if (Array.isArray(setCookie)) spcCookie = setCookie.map((c) => c.split(";")[0]).join("; ");
            else if (typeof setCookie === "string") spcCookie = setCookie.split(";")[0];
          } catch (err) {
            console.error("qrcode_login error:", err?.response?.data || err.message);
            await bot.sendMessage(chatId, "❌ Gagal login setelah QR terkonfirmasi.");
            userSessions.delete(chatId);
            break;
          }

          session.spcCookie = spcCookie;
          session.qrcodeToken = qrcodeToken;
          userSessions.set(chatId, session);
          await bot.sendMessage(chatId, "✅ Login berhasil. Cookie tersimpan untuk sesi ini.");
          await sendMainMenu(chatId);
          break;
        }
      }

      session.duration++;
      await sleep(1000);
    }
  } catch (err) {
    console.error("pollQrStatus unexpected:", err);
    userSessions.delete(chatId);
  }
}

/* =================== Account Check =================== */
async function checkAccountAndShow(chatId) {
  const session = userSessions.get(chatId);
  if (!session?.spcCookie) {
    await bot.sendMessage(chatId, "⚠️ Belum login. Silakan login Shopee (QR) terlebih dahulu.");
    return;
  }

  try {
    const res = await axios.get("https://shopee.co.id/api/v4/account/basic/get_account_info", {
      headers: { ...DEFAULT_SHOPEE_HEADERS, Cookie: session.spcCookie },
      timeout: 8000,
    });

    const data = res.data?.data || {};
    const username = data.username || data.display_name || "Tidak ditemukan";
    let phone = "Tidak tersedia";
    if (data?.phone) phone = data.phone;
    else if (data?.phone_number) phone = data.phone_number;
    else if (data?.mobile) phone = data.mobile;
    else if (data?.profile?.phone) phone = data.profile.phone;

    const txt = `👤 *Info Akun Shopee*\n\n• *Nama:* ${username}\n• *Telepon:* ${phone}\n\n🍪 *Cookie (sesi)*:\n<code>${session.spcCookie}</code>`;
    await bot.sendMessage(chatId, txt, {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [{ text: "🎁 Klaim Voucher", callback_data: "klaim_menu" }],
          [{ text: "🔎 Cari Voucher (detail)", callback_data: "cari_voucher" }],
          [{ text: "🔁 Ganti Akun", callback_data: "ganti_akun" }],
          [{ text: "❌ Hapus Cookie", callback_data: "cancel_session" }],
        ],
      },
    });
  } catch (err) {
    console.error("checkAccount error:", err?.response?.data || err.message);
    const status = err?.response?.status;
    if (status === 401 || status === 403) {
      await bot.sendMessage(chatId, "❌ Cookie tidak valid/sudah kadaluarsa. Silakan login ulang (QR).");
      userSessions.delete(chatId);
    } else {
      await bot.sendMessage(chatId, "⚠️ Gagal ambil info akun. Coba lagi nanti.");
    }
  }
}

/* =================== Voucher Claim (existing) =================== */
async function doRedeemWithCookie(chatId, promotionId, signature) {
  const session = userSessions.get(chatId);
  if (!session?.spcCookie) {
    return bot.sendMessage(chatId, "⚠️ Tidak ada cookie session. Silakan login dulu via QR.");
  }

  try {
    await bot.sendMessage(chatId, `⏳ Mengklaim voucher...\n🆔 ${promotionId}\n🔏 ${signature}`);

    const bodyObj = {
      voucher_promotionid: promotionId,
      signature: signature,
      security_device_fingerprint: "",
      signature_source: "0",
    };

    // Use mall.shopee.co.id as in many examples
    const resp = await axios.post("https://mall.shopee.co.id/api/v2/voucher_wallet/save_voucher", bodyObj, {
      headers: {
        ...DEFAULT_SHOPEE_HEADERS,
        Cookie: session.spcCookie,
        "User-Agent": process.env.USER_AGENT || DEFAULT_SHOPEE_HEADERS["User-Agent"],
        Origin: process.env.ORIGIN || DEFAULT_SHOPEE_HEADERS.Origin,
        Referer: process.env.REFERER || DEFAULT_SHOPEE_HEADERS.Referer,
        "X-Api-Source": process.env.X_API_SOURCE || DEFAULT_SHOPEE_HEADERS["X-Api-Source"],
        "X-Shopee-Client-Timezone": "Asia/Jakarta",
        "X-Csrftoken": process.env.X_CSRFTOKEN || extractCsrfFromCookie(session.spcCookie) || "",
      },
      timeout: 9000,
    });

    const d = resp.data;
    if (d && (d.error === 0 || d.error_code === 0)) {
      return bot.sendMessage(chatId, `✅ *Berhasil klaim voucher!* PromotionID: ${promotionId}`, {
        parse_mode: "Markdown",
      });
    }

    const errMsg = d?.error_msg || d?.message || JSON.stringify(d);
    if (/10002|expired|not available|already|claimed|habis/i.test(errMsg)) {
      return bot.sendMessage(chatId, `⚠️ Klaim gagal — kemungkinan voucher habis/sudah diklaim.\nDetail: ${errMsg}`);
    }

    return bot.sendMessage(chatId, `❌ Klaim gagal: ${errMsg}`);
  } catch (err) {
    console.error("doRedeem error:", err?.response?.data || err.message);
    const status = err?.response?.status;
    if (status === 401 || status === 403) {
      userSessions.delete(chatId);
      return bot.sendMessage(chatId, "❌ Cookie invalid saat klaim. Silakan login ulang (QR).");
    } else {
      const snippet = (err?.response?.data && JSON.stringify(err.response.data).slice(0, 300)) || err.message;
      return bot.sendMessage(chatId, `❌ Terjadi kesalahan saat klaim. Debug: ${snippet}`);
    }
  }
}

/* =================== New: Get Voucher Detail (search/cari_voucher) =================== */
/**
 * call get_voucher_detail endpoint (POST)
 * Required body per browser capture typically:
 * { promotionid: <id>, signature: <sig> }
 *
 * Use header set from .env if present, else fallback to DEFAULT_SHOPEE_HEADERS.
 */
async function getVoucherDetailWithHeaders(promotionId, signature, cookieFromSession = "") {
  const url = "https://shopee.co.id/api/v2/voucher_wallet/get_voucher_detail";
  const body = { promotionid: promotionId, signature };

  // build headers merging environment values
  const headers = {
    ...DEFAULT_SHOPEE_HEADERS,
    Cookie: process.env.SHOPEE_COOKIE || cookieFromSession || "",
    "X-Csrftoken": process.env.X_CSRFTOKEN || extractCsrfFromCookie(process.env.SHOPEE_COOKIE || cookieFromSession) || "",
    "x-sz-sdk-version": process.env.X_SZ_SDK_VERSION || DEFAULT_SHOPEE_HEADERS["X-Sz-Sdk-Version"],
    "x-sap-ri": process.env.X_SAP_RI || "",
    "x-sap-sec": process.env.X_SAP_SEC || "",
    "Accept": "application/json",
  };

  try {
    const resp = await axios.post(url, body, { headers, timeout: 9000 });
    return { ok: true, data: resp.data };
  } catch (err) {
    return { ok: false, error: err?.response?.data || err.message };
  }
}

/* format response to friendly text */
function formatVoucherDetail(data) {
  try {
    // data.data or data (depending on response)
    const payload = data?.data || data;
    // attempt to find voucher detail
    // Common fields: promotionid, signature, reward_name, min_spend, start_time, end_time, discount_info
    const info = payload?.voucher || payload?.data || payload;
    const promotionId =
      info?.promotionid || info?.promotion_id || info?.promotionId || (payload?.promotionid || payload?.promotion_id);
    const signature = info?.signature || payload?.signature;
    const name = info?.reward_name || info?.title || info?.voucher_name || info?.name || "-";
    const minSpend = info?.min_spend || info?.min_value || 0;
    const startTs = info?.start_time || info?.start;
    const endTs = info?.end_time || info?.end;
    const discount = info?.discount_text || info?.discount || info?.reward_description || "-";

    const start = startTs ? new Date(startTs * 1000).toLocaleString() : "-";
    const end = endTs ? new Date(endTs * 1000).toLocaleString() : "-";

    const txt = [
      "🎉 *Voucher Detail Ditemukan* 🎉",
      `🔖 *Nama:* ${escapeMarkdown(name)}`,
      `🆔 *Promotion ID:* ${promotionId || "-"}`,
      `🔏 *Signature:* ${signature || "-"}`,
      `💸 *Reward / Diskon:* ${escapeMarkdown(discount)}`,
      `🧾 *Min Spend:* Rp${(minSpend || 0).toLocaleString()}`,
      `⏰ *Start:* ${start}`,
      `⏳ *End:* ${end}`,
      `🌐 *URL:* https://shopee.co.id/voucher/details?promotionId=${promotionId || ""}&signature=${signature || ""}`,
    ].join("\n");

    return txt;
  } catch (err) {
    return "⚠️ Gagal format voucher detail.";
  }
}

/* =================== Helpers =================== */
function extractCsrfFromCookie(cookieStr) {
  if (!cookieStr) return "";
  const m = cookieStr.match(/csrftoken=([^; ]+)/);
  if (m) return m[1];
  return "";
}

function escapeMarkdown(text = "") {
  // basic MarkdownV2 escaping for telegram (we use Markdown in a few messages)
  return String(text).replace(/([_*[\]()~`>#+\-=|{}.!])/g, "\\$1");
}

/* =================== Callback (buttons) =================== */
bot.on("callback_query", async (cb) => {
  const chatId = cb.message.chat.id;
  const action = cb.data;
  let session = userSessions.get(chatId) || {};

  try {
    if (action === "scan_qr") {
      if (session?.spcCookie) {
        await bot.answerCallbackQuery(cb.id, { text: "Sesi sudah aktif. Jika ingin ganti akun gunakan Ganti Akun." });
        return sendMainMenu(chatId);
      }

      let qrResp;
      try {
        qrResp = await axios.get("https://shopee.co.id/api/v2/authentication/gen_qrcode", {
          headers: DEFAULT_SHOPEE_HEADERS,
          timeout: 7000,
        });
      } catch (err) {
        console.error("gen_qrcode error:", err?.response?.data || err.message);
        await bot.answerCallbackQuery(cb.id);
        return bot.sendMessage(chatId, "❌ Gagal membuat QR Code. Coba lagi nanti.");
      }

      const qrData = qrResp.data?.data;
      if (!qrData) {
        await bot.answerCallbackQuery(cb.id);
        return bot.sendMessage(chatId, "❌ Gagal mendapatkan data QR.");
      }

      session = { lastQrCodeId: qrData.qrcode_id, duration: 0, lastStatus: "" };
      userSessions.set(chatId, session);

      await bot.sendPhoto(chatId, Buffer.from(qrData.qrcode_base64, "base64"), {
        caption: "📷 Scan QR ini di aplikasi Shopee (kadaluarsa 60 detik).",
      });
      pollQrStatus(session, chatId);
      await bot.answerCallbackQuery(cb.id);
      return;
    }

    if (action === "cek_akun") {
      await bot.answerCallbackQuery(cb.id);
      return checkAccountAndShow(chatId);
    }

    if (action === "klaim_menu") {
      await bot.answerCallbackQuery(cb.id);
      return bot.sendMessage(chatId, "Pilih metode klaim voucher:", {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🧩 Input Singkat (promotionID|signature)", callback_data: "klaim_singkat" }],
            [{ text: "📋 Paste Format Shopee (teks lengkap)", callback_data: "klaim_format" }],
          ],
        },
      });
    }

    if (action === "klaim_singkat") {
      session.awaitingVoucherType = "short";
      userSessions.set(chatId, session);
      await bot.answerCallbackQuery(cb.id);
      return bot.sendMessage(
        chatId,
        "Kirim pesan dengan format:\n`promotionID|signature`\nContoh:\n`1270747407597568|4c6b749f17dd...`",
        { parse_mode: "Markdown" }
      );
    }

    if (action === "klaim_format") {
      session.awaitingVoucherType = "long";
      userSessions.set(chatId, session);
      await bot.answerCallbackQuery(cb.id);
      return bot.sendMessage(chatId, "Paste teks voucher lengkap dari Shopee (bot akan ekstrak Promotion ID & Signature).");
    }

    if (action === "cari_voucher") {
      // Start search flow: ask user to input promotionId|signature or let use session cookie
      session.awaitingVoucherType = "search_short";
      userSessions.set(chatId, session);
      await bot.answerCallbackQuery(cb.id);
      return bot.sendMessage(
        chatId,
        "Masukkan Promotion ID dan Signature untuk dicari (format: `promotionID|signature`).\nContoh:\n`1273703452131328|4b0ff082106469500cf2b9b8e77bc87e`",
        { parse_mode: "Markdown" }
      );
    }

    if (action === "ganti_akun") {
      userSessions.delete(chatId);
      await bot.answerCallbackQuery(cb.id, { text: "Sesi direset. Silakan login ulang." });
      return bot.sendMessage(chatId, "🔁 Sesi dihapus. Silakan login ulang (QR).", mainMenu());
    }

    if (action === "cancel_session") {
      userSessions.delete(chatId);
      await bot.answerCallbackQuery(cb.id, { text: "Session dibatalkan." });
      return bot.sendMessage(chatId, "❌ Session dihapus.", mainMenu());
    }

    await bot.answerCallbackQuery(cb.id);
  } catch (err) {
    console.error("callback_query handler error:", err);
    await bot.answerCallbackQuery(cb.id, { text: "⚠️ Terjadi kesalahan internal." });
  }
});

/* =================== Message handler =================== */
bot.on("message", async (msg) => {
  if (!msg.text) return;
  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const session = userSessions.get(chatId) || {};

  // /start show menu
  if (text === "/start") return sendMainMenu(chatId);

  // If bot waiting for voucher short input (claim)
  if (session.awaitingVoucherType === "short") {
    if (!text.includes("|")) {
      return bot.sendMessage(chatId, "⚠️ Format salah. Gunakan: promotionID|signature");
    }
    const [promotionId, signature] = text.split("|").map((s) => s.trim());
    session.awaitingVoucherType = null;
    userSessions.set(chatId, session);
    return doRedeemWithCookie(chatId, promotionId, signature);
  }

  // If waiting for voucher long pasted format (claim)
  if (session.awaitingVoucherType === "long") {
    session.awaitingVoucherType = null;
    userSessions.set(chatId, session);
    const parsed = parsePromotionAndSignatureFromText(text);
    if (!parsed) return bot.sendMessage(chatId, "❌ Gagal ekstrak Promotion ID/Signature dari teks.");
    return doRedeemWithCookie(chatId, parsed.promotionId, parsed.signature);
  }

  // If waiting for search input (get_voucher_detail)
  if (session.awaitingVoucherType === "search_short") {
    if (!text.includes("|")) {
      return bot.sendMessage(chatId, "⚠️ Format salah. Gunakan: promotionID|signature");
    }
    const [promotionId, signature] = text.split("|").map((s) => s.trim());
    session.awaitingVoucherType = null;
    userSessions.set(chatId, session);

    // try with session cookie first, else fall back to .env cookie
    const cookieToUse = session.spcCookie || process.env.SHOPEE_COOKIE || "";

    await bot.sendMessage(chatId, "🔎 Mengambil detail voucher...");

    const v = await getVoucherDetailWithHeaders(promotionId, signature, cookieToUse);
    if (!v.ok) {
      return bot.sendMessage(chatId, `❌ Gagal ambil detail voucher: ${JSON.stringify(v.error).slice(0,300)}`);
    }

    // format and send
    const txt = formatVoucherDetail(v.data);
    return bot.sendMessage(chatId, txt, { parse_mode: "Markdown" });
  }

  // If user pastes cookie manually (legacy) — detect and save for session
  if (text.includes("SPC_EC") || text.includes("csrftoken=")) {
    const s = session || {};
    s.spcCookie = text;
    userSessions.set(chatId, s);
    return bot.sendMessage(chatId, "✅ Cookie disimpan untuk sesi ini. Sekarang kamu bisa cek akun / cari voucher.");
  }

  // fallback: show menu
  return sendMainMenu(chatId);
});

/* =================== Parsing helper for pasted long format =================== */
function parsePromotionAndSignatureFromText(text) {
  // look for promotionId and signature patterns
  const promoMatch = text.match(/promotionId\s*=?\s*[:=]?\s*([0-9]{6,20})/i) || text.match(/Promotion\s*ID\s*[:\-]?\s*([0-9]{6,20})/i) || text.match(/promotionid\s*[:=]?\s*([0-9]{6,20})/i);
  const sigMatch =
    text.match(/signature\s*[:=]?\s*([A-Fa-f0-9]{8,256})/i) ||
    text.match(/Signature\s*[:\-]?\s*([A-Fa-f0-9]{8,256})/i);
  if (promoMatch && sigMatch) return { promotionId: promoMatch[1], signature: sigMatch[1] };
  return null;
}

/* =================== Graceful shutdown =================== */
process.on("SIGINT", () => {
  console.log("Shutting down...");
  bot.stopPolling();
  process.exit(0);
});
