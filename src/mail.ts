// Optional email alerts, sent through Brevo's API. Off unless both secrets are set.

import type { SendResult } from "./push.ts";

export interface MailEnv {
  /** Secret. Without it, the site doesn't offer email. */
  BREVO_API_KEY?: string;
  /** Secret, because this repository is public: the sender address verified with Brevo. */
  MAIL_FROM?: string;
  /** Set only by the end-to-end test. */
  DEV_MAIL_API?: string;
}

export const mailReady = (env: MailEnv) => Boolean(env.BREVO_API_KEY && env.MAIL_FROM);

export function cleanEmail(v: unknown): string | null {
  const text = typeof v === "string" ? v.trim() : "";
  return text.length <= 254 && /^[^\s@<>"(),:;\\]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(text) ? text.toLowerCase() : null;
}

export async function sendMail(
  env: MailEnv,
  mail: { to: string; subject: string; text: string; stopUrl: string; oneClickStop: string },
): Promise<SendResult | "full"> {
  try {
    const res = await fetch(env.DEV_MAIL_API ?? "https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY!, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        sender: { name: "Seat Scout", email: env.MAIL_FROM },
        to: [{ email: mail.to }],
        subject: mail.subject,
        textContent: `${mail.text}\n\nStop these emails: ${mail.stopUrl}\nSeat Scout is an independent student project and is not affiliated with Arizona State University.`,
        headers: { "List-Unsubscribe": `<${mail.oneClickStop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      await res.body?.cancel();
      return "sent";
    }
    // Brevo's error code only: the full reply can repeat the address.
    const { code } = (await res.json().catch(() => ({}))) as { code?: string };
    console.warn(`email service answered ${res.status} ${code ?? ""}`);
    if (res.status === 402 || code === "not_enough_credits") return "full";
    return res.status === 429 || res.status >= 500 ? "retry" : "rejected";
  } catch {
    return "retry";
  }
}
