# Seat Scout

Watches full ASU classes and sends a browser notification when a seat opens. Free, with no account.

- **Site:** plain HTML, CSS and JavaScript in `public/`. No build step.
- **Watcher:** one Cloudflare Worker with one Durable Object (`src/watcher.ts`). It wakes every 15 seconds while anyone is watching a class, and sleeps otherwise.
- **Alerts:** standard Web Push (`src/push.ts`). The signing key is created on first run, so there are no secrets to set up.
- **Numbers:** `/stats` shows visitors, students, classes watched, openings and alerts. Only totals are stored.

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
wait grows evenly: 120 classes take a minute, 600 take five. Any number of students can watch the same class.
A burst of alerts goes out at about 13 every 15 seconds.

Seat counts come from the endpoint behind ASU's public class search page. It is undocumented, so ASU can
change or block it. If that happens the site says ASU is down and sends no false alerts.

Do not delete the Durable Object or rename its class: it holds the signing key, and without it every
existing subscription stops working.
