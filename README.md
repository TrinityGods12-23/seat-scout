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

`public/google….html.html` proves to Google Search Console who owns the site, so it has to stay. The double ending is on
purpose: Cloudflare redirects `x.html` to `x`, but serves `x.html.html` at `x.html`, the address Google checks.

## Run it

```
npm install
npm run dev         # http://localhost:8787
npm test            # quick checks
npm run test:e2e    # full class -> open seat -> decrypted alert, against stand-ins (about 4 minutes)
npm run deploy      # needs a free Cloudflare account
```

## Limits

Each person can watch 6 classes. Up to 120 different classes are each checked once a
minute. Beyond that the wait grows evenly, and 1,140 classes take nine and a half minutes. No more are accepted, because
the page gives ten minutes as its aim, and then the page says it's full. Any number of students can watch the same class, which is still one check.
An address for browser notifications is saved only after its push service accepts a first notification, and each address
has one list, so a script can't fill the site with made-up browsers. Real addresses, one per list, would still work.
A burst of alerts goes out at about 13 every 15 seconds.

Emails stop at 290 a day, because Brevo's free plan allows 300. Past that, or if Brevo says
its credit is used up, the page says so, people with both kinds of alert get one notification about it, and browser
notifications still go out. Emails that couldn't be sent aren't sent later.

Seat counts come from the endpoint behind ASU's public class search page. It is undocumented, so ASU can
change or block it. If that happens the site says so, keeps the last good counts and sends no false alerts.

## Going easy on ASU

- Browsers never ask ASU. The Watcher asks once per class and shares the answer with everyone watching it.
- Only classes that someone can be alerted about, or is looking at, are checked. The checks are spread over the
  minute, and at most 5 requests run at once, counting searches.
- Search results are reused for a minute and the list of semesters for 6 hours.
- After a 429, or a server error with `Retry-After`, every request stops for at least as long as ASU asked. After a
  401, 403 or redirect it stops for 5 minutes, doubling up to a day. The pause survives restarts, and it ends with a
  single request. There is no way around a pause, on purpose.
- After an outage the wait doubles up to 5 minutes, and one class is tried first.
- Every 10 minutes the logs get one line of totals: classes, requests, reused answers, failures, limits and refusals.

Do not delete the Durable Object or rename its class: it holds the signing key, and without it every
existing subscription stops working.
