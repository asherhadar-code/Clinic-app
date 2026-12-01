// api/send-reminders.js
// Daily (cron): sends a WhatsApp template asking to confirm tomorrow's appointment.
// Each message has two quick-reply buttons whose payload carries the appointment id:
//   confirm:<id>  /  cancel:<id>   → handled in api/whatsapp-webhook.js
// After sending, emails a summary to FORWARD_EMAIL_TO.
//
// Triggers:
//   - Vercel Cron (vercel.json) → sends header "Authorization: Bearer <CRON_SECRET>"
//   - Manual test: /api/send-reminders?key=<WHATSAPP_VERIFY_TOKEN>&dry=1   (preview, sends nothing)
//                  /api/send-reminders?key=<WHATSAPP_VERIFY_TOKEN>         (really sends)
//
// Env vars: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_VERIFY_TOKEN, CRON_SECRET,
//           WHATSAPP_TEMPLATE_NAME (default appointment_reminder), WHATSAPP_TEMPLATE_LANG (default he),
//           VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, GMAIL_USER, GMAIL_APP_PASSWORD, FORWARD_EMAIL_TO

import nodemailer from "nodemailer";

const GRAPH = "https://graph.facebook.com/v27.0";
const TZ = "Asia/Jerusalem";

// ---------- helpers ----------

const sbUrl = () => process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
const sbKey = () =>
  process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_KEY || process.env.SUPABASE_KEY;

async function sbGet(path) {
  const res = await fetch(`${sbUrl()}/rest/v1/${path}`, {
    headers: { apikey: sbKey(), Authorization: `Bearer ${sbKey()}` },
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${await res.text()}`);
  return res.json();
}

// YYYY-MM-DD of "tomorrow" in Israel time
function tomorrowInIsrael() {
  const now = new Date();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(now); // YYYY-MM-DD
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function hebrewDayLabel(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  // Template already says "ביום {{2}}", so drop the leading "יום "
  const weekday = new Intl.DateTimeFormat("he-IL", { weekday: "long", timeZone: "UTC" })
    .format(d)
    .replace(/^יום\s+/, "");
  const dm = `${d.getUTCDate()}.${d.getUTCMonth() + 1}`;
  return `${weekday} ${dm}`; // e.g. "שני 23.11" → "ביום שני 23.11"
}

// 050-1234567 / +972 50... → 972501234567
function toE164(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "972" + d.slice(1);
  if (!d.startsWith("972") && d.length === 9) d = "972" + d;
  return d.length >= 11 ? d : null;
}

const escapeHtml = (s) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function sendTemplate({ to, childName, dayLabel, time, aptId }) {
  const body = {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name: process.env.WHATSAPP_TEMPLATE_NAME || "appointment_reminder",
      language: { code: process.env.WHATSAPP_TEMPLATE_LANG || "he" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: childName },
            { type: "text", text: dayLabel },
            { type: "text", text: time },
          ],
        },
        { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: `confirm:${aptId}` }] },
        { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: `cancel:${aptId}` }] },
      ],
    },
  };

  const res = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.messages?.[0]?.id;
}

async function emailSummary(dateStr, rows, dry) {
  if (!process.env.FORWARD_EMAIL_TO || !process.env.GMAIL_USER) return;
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
  });

  const sent = rows.filter((r) => r.status === "sent");
  const failed = rows.filter((r) => r.status !== "sent");
  const label = hebrewDayLabel(dateStr);

  const line = (r) =>
    `${r.time} — ${r.name}${r.status === "sent" ? "" : ` (לא נשלח: ${r.reason})`}`;

  const text =
    `${dry ? "[בדיקה, לא נשלח בפועל] " : ""}בקשות אישור הגעה לטיפולים של ${label}\n\n` +
    `נשלחו (${sent.length}):\n${sent.map(line).join("\n") || "—"}\n\n` +
    (failed.length ? `לא נשלחו (${failed.length}):\n${failed.map(line).join("\n")}\n\n` : "") +
    `אישורים וביטולים יגיעו במיילים נפרדים, והיומן יתעדכן אוטומטית.`;

  await transporter.sendMail({
    from: `"ClinicUp WhatsApp" <${process.env.GMAIL_USER}>`,
    to: process.env.FORWARD_EMAIL_TO,
    subject: `${dry ? "[בדיקה] " : ""}נשלחו בקשות אישור הגעה ל${label} (${sent.length})`,
    text,
    html: `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;white-space:pre-wrap">${escapeHtml(text)}</div>`,
  });
}

// ---------- handler ----------

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const auth = req.headers.authorization || "";
  const isCron = process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`;
  const isManual = process.env.WHATSAPP_VERIFY_TOKEN && req.query.key === process.env.WHATSAPP_VERIFY_TOKEN;
  if (!isCron && !isManual) return res.status(403).json({ error: "Forbidden" });

  const dry = req.query.dry === "1";
  const dateStr = String(req.query.date || tomorrowInIsrael());

  try {
    const [apts, patients] = await Promise.all([
      sbGet(`appointments?date=eq.${dateStr}&select=id,patient_id,patient_name,start_time,status,block_type&order=start_time.asc`),
      sbGet(`patients?select=id,name,first_name,last_name,phone,archived`),
    ]);

    const treatments = (apts || []).filter(
      (a) => (a.block_type || "treatment") === "treatment" && a.status !== "cancelled"
    );

    const rows = [];
    for (const a of treatments) {
      const p =
        patients.find((x) => String(x.id) === String(a.patient_id)) ||
        patients.find((x) => x.name && x.name === a.patient_name);
      const name = a.patient_name || p?.name || [p?.first_name, p?.last_name].filter(Boolean).join(" ") || "—";
      const time = String(a.start_time || "").slice(0, 5);
      const to = toE164(p?.phone);

      if (!to) {
        rows.push({ id: a.id, name, time, status: "skipped", reason: "אין מספר טלפון תקין בכרטיס" });
        continue;
      }
      if (dry) {
        rows.push({ id: a.id, name, time, to, status: "sent", reason: "dry-run" });
        continue;
      }
      try {
        const msgId = await sendTemplate({
          to,
          childName: name,
          dayLabel: hebrewDayLabel(dateStr),
          time,
          aptId: a.id,
        });
        rows.push({ id: a.id, name, time, to, status: "sent", message_id: msgId });
      } catch (e) {
        rows.push({ id: a.id, name, time, to, status: "failed", reason: e.message });
      }
    }

    await emailSummary(dateStr, rows, dry).catch((e) => console.error("Summary email failed:", e.message));

    const summary = {
      date: dateStr,
      dry,
      total: rows.length,
      sent: rows.filter((r) => r.status === "sent").length,
      rows,
    };
    console.log("Reminders:", JSON.stringify({ date: dateStr, dry, sent: summary.sent, total: summary.total }));
    return res.status(200).json(summary);
  } catch (e) {
    console.error("send-reminders error:", e.message);
    return res.status(500).json({ error: e.message });
  }
}
