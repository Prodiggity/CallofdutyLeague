import type { Env } from "./types";

// Sending email (verification and password reset links). Works with either of two email services,
// picked by which secret is set in Cloudflare (Workers & Pages > cod-amateur-league > Settings >
// Variables and Secrets):
//   RESEND_API_KEY  - resend.com (needs your own domain verified there)
//   BREVO_API_KEY   - brevo.com (can send from a single verified address, no domain needed)
// plus EMAIL_FROM, the sender, e.g. "CoD Amateur League <noreply@yourdomain.com>".
// With neither key set, the site still works: nothing is emailed, email verification isn't
// required, and admins can make password reset links by hand on the Admin page.

export function emailEnabled(env: Env) {
  return !!((env.RESEND_API_KEY || env.BREVO_API_KEY || env.EMAIL_DEV_LOG === "1") && env.EMAIL_FROM);
}

function parseFrom(from: string) {
  const m = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, "") || "CoD Amateur League", email: m[2] } : { name: "CoD Amateur League", email: from.trim() };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** A plain email with one button. Returns true if the email service accepted it. */
export async function sendEmail(env: Env, to: string, subject: string, lines: string[], button?: { text: string; url: string }) {
  if (!emailEnabled(env)) return false;
  const text = [...lines, ...(button ? ["", `${button.text}: ${button.url}`] : []), "", "CoD Amateur League"].join("\n");
  const html =
    `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#111">` +
    lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("") +
    (button
      ? `<p><a href="${escapeHtml(button.url)}" style="display:inline-block;background:#f5b301;color:#111;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">${escapeHtml(button.text)}</a></p>` +
        `<p style="color:#666;font-size:13px">Or copy this link: ${escapeHtml(button.url)}</p>`
      : "") +
    `<p style="color:#666;font-size:13px">CoD Amateur League</p></div>`;
  // Local testing only (.dev.vars): print the email instead of sending it.
  if (env.EMAIL_DEV_LOG === "1" && !env.RESEND_API_KEY && !env.BREVO_API_KEY) {
    console.log(`[email] to=${to} subject=${subject}\n${text}`);
    return true;
  }
  try {
    let res: Response;
    if (env.RESEND_API_KEY) {
      res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text, html }),
      });
    } else {
      res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": env.BREVO_API_KEY!, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ sender: parseFrom(env.EMAIL_FROM!), to: [{ email: to }], subject, textContent: text, htmlContent: html }),
      });
    }
    if (!res.ok) console.error("email failed", res.status, (await res.text()).slice(0, 300));
    return res.ok;
  } catch (err) {
    console.error("email failed", err);
    return false;
  }
}
