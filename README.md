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

## Rooms

Edit `ROOMS` in `src/majlis.js` to rename or add rooms.

## Setup

```bash
npm install
npx wrangler secret put SFU_APP_ID
npx wrangler secret put SFU_APP_SECRET
npx wrangler secret put TURN_KEY_ID          # optional
npx wrangler secret put TURN_KEY_API_TOKEN   # optional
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
```
