import { EmailMessage } from "cloudflare:email";
import type { Env } from "./types";

// Emails each Contact Us message to the site's inbox through Cloudflare's own email sending
// (free, no outside email account). This is separate from src/email.ts (Brevo/Resend), which
// only sends password reset and confirm-your-email emails.
//
// Setup (Cloudflare dashboard, once):
//   1. crownedarena.com > Email > Email Routing: turn it on, then under Destination addresses add
//      CONTACT_EMAIL_TO and click the confirm link Cloudflare emails to it.
//   2. Compute > Email Service > Email Sending > Onboard Domain > crownedarena.com > Done.
// The CONTACT_MAIL binding in wrangler.toml may only send to CONTACT_EMAIL_TO; change both together.
// Until this is set up, sending fails quietly (logged) and messages are still saved on the site.

/** Where every Contact Us message is emailed. Must match destination_address in wrangler.toml. */
export const CONTACT_EMAIL_TO = "crownedarena@gmail.com";
/** The sender. Must be an address on a domain set up for Cloudflare email sending. */
export const CONTACT_EMAIL_FROM = "noreply@crownedarena.com";
const FROM_NAME = "Crowned Arena";
const SAFE_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
/** A header value, encoded if it isn't plain ASCII (RFC 2047). Newlines are never let through. */
const headerText = (s: string) => {
  const clean = s.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${b64(clean)}?=`;
};
/** "Name <email>" with the name quoted/encoded safely. */
const mailbox = (email: string, name?: string) => {
  if (!name) return `<${email}>`;
  const n = name.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(n) ? `"${n.replace(/["\\]/g, "")}" <${email}>` : `${headerText(n)} <${email}>`;
};

export function buildContactEmail(opts: {
  subject: string;
  text: string;
  replyTo: { email: string; name?: string };
  to?: string;
  from?: string;
}) {
  const to = opts.to ?? CONTACT_EMAIL_TO;
  const from = opts.from ?? CONTACT_EMAIL_FROM;
  const domain = from.split("@")[1] || "localhost";
  const body = b64(opts.text.replace(/\r?\n/g, "\r\n")).replace(/.{76}/g, "$&\r\n");
  return [
    `From: ${mailbox(from, FROM_NAME)}`,
    `To: <${to}>`,
    // Only a plain address goes in Reply-To (no <, >, quotes or commas that could add other addresses).
    ...(SAFE_ADDRESS.test(opts.replyTo.email) ? [`Reply-To: ${mailbox(opts.replyTo.email, opts.replyTo.name)}`] : []),
    `Subject: ${headerText(opts.subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
    "",
  ].join("\r\n");
}

/** Send one Contact Us email. Returns true if Cloudflare accepted it. Never throws. */
export async function sendContactEmail(env: Env, subject: string, text: string, replyTo: { email: string; name?: string }) {
  if (!env.CONTACT_MAIL) return false;
  try {
    const raw = buildContactEmail({ subject, text, replyTo });
    await env.CONTACT_MAIL.send(new EmailMessage(CONTACT_EMAIL_FROM, CONTACT_EMAIL_TO, raw));
    return true;
  } catch (err) {
    console.error("contact email failed (is Email Routing / Email Sending set up for crownedarena.com?)", err);
    return false;
  }
}
