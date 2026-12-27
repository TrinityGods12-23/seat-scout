# Seat Scout

Watches full ASU classes and sends a browser notification when a seat opens. Free, with no account.

- **Site:** plain HTML, CSS and JavaScript in `public/`. No build step.
- **Watcher:** one Cloudflare Worker with one Durable Object (`src/watcher.ts`). It wakes every 15 seconds while anyone is watching a class, and sleeps otherwise.
- **Alerts:** standard Web Push (`src/push.ts`). The signing key is created on first run, so there are no secrets to set up.
- **Email (optional):** hidden until two secrets exist on the Worker: `BREVO_API_KEY` and `MAIL_FROM`, a sender address
  verified with Brevo (`src/mail.ts`). An address gets alerts only after its owner confirms it, and every email has an unsubscribe link.
- **Numbers:** `/stats` shows visitors, students, classes watched, openings and alerts. Only totals are stored.

## Address

https://myseatscout.pages.dev is a Cloudflare Pages project whose only file, `pages/_worker.js`, passes every request
to the `seat-scout` Worker through a service binding named `SITE`. It needs no redeploy when the site changes.
The Worker's own address, https://seat-scout.seatscout.workers.dev, keeps working. Browsers treat the two as
separate sites, so a watch list made on one doesn't show on the other.

## Run it

```
npm install
npm run dev         # http://localhost:8787
npm test            # quick checks
npm run test:e2e    # full class -> open seat -> decrypted alert, against stand-ins (about 40 s)
npm run deploy      # needs a free Cloudflare account
```

## Limits

Sized for Cloudflare's free plan. Up to 60 different classes are checked every 30 seconds. Beyond that the
wait grows evenly: 120 classes take a minute and 900 take seven and a half. No more are accepted, because the
page promises checks at most eight minutes apart. Any number of students can watch the same class.
A burst of alerts goes out at about 13 every 15 seconds.

Emails stop at 290 a day, because Brevo's free plan allows 300. Past that, browser notifications still go out.

Seat counts come from the endpoint behind ASU's public class search page. It is undocumented, so ASU can
change or block it. If that happens the site says ASU is down and sends no false alerts.

Do not delete the Durable Object or rename its class: it holds the signing key, and without it every
existing subscription stops working.
