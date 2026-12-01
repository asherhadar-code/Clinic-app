// api/wa-test.js — TEMPORARY one-off test. Delete after use.
// Sends the approved template "appointment_reminder" (he) to ONE fixed number only,
// and returns Meta's full response (including any error). Never returns the token.
//
// Run: https://clinic-app-ten-drab.vercel.app/api/wa-test?key=<WHATSAPP_VERIFY_TOKEN>

const TO = "972546623270"; // fixed recipient — not taken from the URL

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (!process.env.WHATSAPP_VERIFY_TOKEN || req.query.key !== process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(403).json({ error: "Forbidden: missing or wrong ?key=" });
  }

  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) {
    return res.status(500).json({ error: "WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID missing in Vercel" });
  }

  const payload = {
    messaging_product: "whatsapp",
    to: TO,
    type: "template",
    template: {
      name: "appointment_reminder",
      language: { code: "he" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "יוסי" },
            { type: "text", text: "שלישי" },
            { type: "text", text: "11:30" },
          ],
        },
        // Test payloads — deliberately NOT "confirm:<id>" / "cancel:<id>",
        // so pressing the buttons will not change anything in the calendar.
        { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: "test_yes" }] },
        { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: "test_no" }] },
      ],
    },
  };

  try {
    const r = await fetch(`https://graph.facebook.com/v27.0/${phoneId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await r.text();
    let meta;
    try { meta = JSON.parse(text); } catch { meta = text; }

    return res.status(200).json({
      sent_to: TO,
      http_status: r.status,
      meta_response: meta,
      request_sent: payload,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
