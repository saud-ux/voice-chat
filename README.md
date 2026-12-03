# مجلس سعود

موقع مكالمات صوتية للشلة: ثلاث غرف ثابتة، دردشة كتابية، مشاركة شاشة، و"اضغط وتكلم".

Voice chat site for a group of friends. Runs entirely on Cloudflare's free tier:

- **Cloudflare Workers** serves the page and proxies the voice server API (`src/worker.js`).
  The files in `public/` are bundled into the worker by `scripts/build-static.mjs`, which wrangler runs on every deploy/dev.
- **Durable Object** `Majlis` keeps who is online, who is in which room, and each room's chat (`src/majlis.js`).
- **Cloudflare Realtime SFU** carries voice and screen share (1,000 GB/month free).
- **Cloudflare TURN** (optional) helps people on strict networks connect.

## Live

https://majlis-saud.hollowzulfi.workers.dev

## Audio quality

- Mic is sent as full-band 48 kHz Opus at up to 128 kbps (Chrome's default is 32), with in-band FEC and no DTX.
  Settings offer قصوى 128k / عالية 64k / موفّرة 32k.
- Screen-share audio is stereo, up to 256 kbps.
- Optional AI noise removal (RNNoise via `@sapphi-red/web-noise-suppressor`, MIT) with an 80 Hz low-cut,
  served from `/vendor/`. Measured: fan noise −51 dB, keyboard clicks −15 dB.
- "Headset" mode turns off echo cancellation for a fuller voice.
- Playback runs at 48 kHz through a limiter so boosted voices don't clip.

## Chat, status, screen share

- Chat: replies (quote the original), emoji reactions, delete your own messages, typing indicator,
  and pictures (shrunk to WebP ≤1600px in the browser, max 1.5 MB, kept in the Durable Object with the
  last 60 messages of each room; paste, drag-drop or the picture button).
- Status next to your name ("🎮 ألعب فالورانت"), shown in the room list and on call tiles;
  people online without a room are listed too.
- Screen share presets: سلسة 1080p60 (6 Mbps), نص واضح up to 1440p30, موفّرة 720p30.
  Sent as simulcast (full/half/quarter size); the SFU gives each viewer the best size their connection takes.

## Installable app and notifications

- `manifest.webmanifest` + `sw.js` make the site installable (Android/desktop install button, iPhone "Add to Home Screen").
- "X joined room" notifications use Web Push, implemented with WebCrypto only (`src/push.js`, RFC 8291 + VAPID).
  Only people who are not already in a room get them, at most once per person per 10 minutes.
  On iPhone they work only from the installed app (iOS 16.4+).
- Needs the secret `VAPID_PRIVATE_JWK` (an ECDSA P-256 private key as JWK JSON). Don't change it once people
  have subscribed, or their subscriptions stop working until they open the site again.

## Rooms

Edit `ROOMS` in `src/majlis.js` to rename or add rooms.

## Setup

```bash
npm install
npx wrangler secret put SFU_APP_ID
npx wrangler secret put SFU_APP_SECRET
npx wrangler secret put TURN_KEY_ID          # optional
npx wrangler secret put TURN_KEY_API_TOKEN   # optional
npx wrangler secret put VAPID_PRIVATE_JWK    # for notifications
npx wrangler deploy
```

For local development put the same values in `.dev.vars` and run `npm run dev`.

## Tests

`test/e2e.cjs` drives two (then three) browsers through joining, hearing each other, chat,
mute, per-person volume, push-to-talk, screen share, room switching and the phone layout.

```bash
npm run dev &
node test/e2e.cjs http://127.0.0.1:8787 --fake-sfu   # local, with an in-browser stand-in for the SFU
node test/e2e.cjs https://<your-worker>.workers.dev  # against the real deployment
node test/push.test.mjs                              # notification encryption vs. the RFC 8291 example
```

For the local notification test, `.dev.vars` needs `VAPID_PRIVATE_JWK='…'` and `PUSH_ALLOW_HTTP=1`.
