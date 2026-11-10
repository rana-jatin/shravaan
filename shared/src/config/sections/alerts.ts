/**
 * Telling somebody else: emergency contacts, and the mail transport every
 * alert and family notice goes out on.
 *
 * One part of `Config`. See ../env.ts for how the sections are put
 * together, and in what order: the order is the order a bad environment's
 * errors are reported in.
 */

import { opt, num } from "../read.ts";

export function alertsSection() {
  return {
    /** raise_alarm. Inert unless contacts AND a relay are configured. */
    emergency: {
      /**
       * Emergency contacts, alerted when the user asks for help.
       *
       * `Name=email` pairs, comma-separated; the name is optional and is derived
       * from the address when absent. THE NAME IS SPOKEN — "I'm telling Harsh and
       * Aman" — because naming a person the user knows is the reassurance that
       * actually helps, where "I have called for help" is vague and frightening.
       *
       * ⚠ Unset means the alarm path is INERT: neither the local matcher nor the
       * `raise_alarm` tool is wired up. That is deliberate — a companion that
       * recognises "help" and has nowhere to send it would say help is coming
       * when nothing is. The server warns loudly at boot, because this is the one
       * capability whose absence should be noisy.
       */
      contacts: process.env["EMERGENCY_CONTACTS"]?.trim() || null,
      /** How long a repeated cry for help folds into the alert already sent. */
      cooldownMs: num("EMERGENCY_COOLDOWN_MS", 120_000),
    },

    /** How an alert actually leaves the process. One seam, two transports. */
    mail: {
      /**
       * How the alert leaves the building: `smtp`, or one of the HTTP APIs.
       *
       * WEB API IS PREFERRED FOR THIS PATH, and not as a matter of taste. SMTP is
       * a dozen round trips (EHLO, STARTTLS, EHLO, AUTH, MAIL, RCPT per contact,
       * DATA, body, terminator) where the API is one — on a bad mobile link that
       * is seconds against tens of seconds. And 465/587 are blocked outbound on
       * many campus and hostel networks, while 443 is not blocked anywhere the
       * device could reach Sarvam from in the first place.
       *
       * SMTP is NOT deprecated: it is the only way to point at a relay inside
       * India, which the residency thread in docs/05 Q14 cares about, and the
       * only one that works with no third party at all.
       */
      transport: opt("MAIL_TRANSPORT", "smtp") as "smtp" | "sendgrid" | "resend" | "brevo",
      /**
       * For any transport other than `smtp`.
       *
       * `SENDGRID_API_KEY` is accepted as an alias because that is the name in
       * SendGrid's own quickstart, and it is what anyone following their docs
       * will already have exported.
       */
      apiKey:
        process.env["MAIL_API_KEY"]?.trim() || process.env["SENDGRID_API_KEY"]?.trim() || null,
      /**
       * Sender address for the HTTP transports, `a@b.c` or `Name <a@b.c>`.
       * Falls back to SMTP_FROM so switching transports needs one variable.
       *
       * ⚠ It must be an address you have VERIFIED with the provider. All three
       * refuse to send from a domain you have not proved you control, and the
       * rejection reads like an auth error.
       */
      from:
        process.env["MAIL_FROM"]?.trim() ||
        process.env["SMTP_FROM"]?.trim() ||
        process.env["SMTP_USER"]?.trim() ||
        null,

      /** The SMTP transport, used when `transport` is "smtp". */
      smtp: {
        /**
         * SMTP, for the alert. No API key and no vendor: any relay works, so a
         * deployment can point at one inside India and keep the hop domestic.
         *
         * `SMTP_SECURITY` is `tls` (implicit, port 465), `starttls` (587) or `none`
         * (a relay on localhost). Gmail wants an APP PASSWORD, not the account
         * password — an ordinary password fails with a 535 that says nothing useful.
         */
        host: process.env["SMTP_HOST"]?.trim() || null,
        port: num("SMTP_PORT", 465),
        security: opt("SMTP_SECURITY", "tls") as "tls" | "starttls" | "none",
        user: process.env["SMTP_USER"]?.trim() || null,
        pass: process.env["SMTP_PASS"] || null,
        /** Envelope sender. Defaults to SMTP_USER, which is what most relays require. */
        from: process.env["SMTP_FROM"]?.trim() || process.env["SMTP_USER"]?.trim() || null,
      },
    },
  };
}
