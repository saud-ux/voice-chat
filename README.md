# DISAUD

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

- Mic is sent as full-band 48 kHz Opus at 128 kbps for everyone (Chrome's default is 32), with in-band FEC and no DTX.
- Screen-share audio is stereo, up to 256 kbps.
- By default the voice goes out exactly as the mic hears it: no noise removal, no echo removal, no volume levelling.
- "فلتر الصوت" in settings turns cleanup on: AI noise removal on computers (RNNoise via `@sapphi-red/web-noise-suppressor`, MIT)
  with an 80 Hz low-cut, served from `/vendor/` (measured: fan noise −51 dB, keyboard clicks −15 dB), the browser's own on phones,
  plus echo cancellation for people on speakers.
- Playback runs at 48 kHz through a limiter so boosted voices don't clip.
- Each person's voice comes on a connection of its own (cameras and screens share one), so someone joining or
  leaving never renegotiates, and never cuts, the voices already playing.

## Chat, status, screen share

- Chat: replies (quote the original), emoji reactions, delete your own messages, typing indicator,
  and pictures (shrunk to WebP ≤1600px in the browser, max 1.5 MB, kept in the Durable Object with the
  last 60 messages of each room; paste, drag-drop or the picture button).
- Status next to your name ("🎮 ألعب فالورانت"), shown in the room list and on call tiles;
  people online without a room are listed too.
- Voice messages: tap the mic next to the message box, tap send when done (up to 2 minutes).
  Recorded as AAC/MP4 where the browser can (plays everywhere), otherwise Opus; stored like pictures,
  served with byte ranges (iPhone needs them). In a call it records the same cleaned-up mic.
- Edit your own messages (the pencil, or ↑ in an empty box); edited ones say "(معدّلة)", and replies
  quoting them update too.
- Cameras: shown on the person's tile (720p, sent in three sizes; viewers get the half-size one,
  so a room full of cameras stays light). Your own preview is mirrored.
- Screen share is always 1080p at 60 fps (up to 6 Mbps).
  Sent as simulcast (full/half/quarter size); the SFU gives each viewer the best size their connection takes.

## Private messages and mentions

- Private messages between two people (the chips above the chat switch between the room chat and
  each conversation). They reach people who are away too: the unread count waits for them, and
  they get a notification (at most one a minute per sender). Last 100 messages per pair are kept.
- Files in private messages: the clip button (or paste / drag-drop) sends any file up to 2 GB; pictures still go as
  pictures. Files go to the R2 bucket `majlis-files` (binding `FILES`) in 20 MB pieces, three at a time, straight from
  the Worker (a Worker request can't pass 100 MB on the free plan), with a progress bar and a cancel button. They always
  download under the name they were sent with (never open inside the site), in byte ranges so a broken download can
  resume. The bucket deletes them after 7 days by itself (a lifecycle rule, which also clears unfinished uploads after a
  day), so its free 10 GB doesn't fill up; the chat then shows the file as deleted. Without the bucket, files up to 10 MB
  are kept in the Durable Object instead. Room chats stay pictures-only.
- `@name` in a room chat: suggestions while typing; the person gets a pop-up with "روح للغرفة"
  if they're online somewhere else, or a notification if they're away.

## Accounts and personality cards

The site is closed: only people Saud made an account for get in. Anyone without a link sees a locked page,
and the voice server proxy refuses them too.

- The owner's own link is printed at the end of every `npm run deploy` (👑 رابطك أنت). It is made once and kept in
  `owner-link.txt` (not in git); the worker only gets its hash. Opening it makes the owner's account; from then on
  the crown button next to the site name opens **بطاقات الشلة**. Deploying from another folder makes a new owner
  link that opens the same account. (The old `…/#admin=<ADMIN_KEY>` still works if that secret is set.)
- There he adds each friend and fills their card: name, title (اللقب), their role in the group, their famous line,
  games, any stats he likes (0–100), a sticker emoji and a color, plus a **profile picture** and a **banner**
  (pick a picture, drag and zoom to fit; stored like chat pictures). The preview shows the card as they will see it.
- Each account has a private link `https://<site>/دخول/<token>` (`/in/<token>` works too): copy it or send it on WhatsApp.
  The device remembers it, so they open the plain site after that. "رابط جديد" makes a new link: the old one stops
  working and devices that came in with it are sent out.
- **رابط الشلة** (group link, in the card list): one link for everyone, `https://<site>/شلة/<code>` (`/all/<code>` works too).
  Whoever opens it sees the friends' names and pictures, taps their own name, says "إيه، دخلني" and is in with their own
  account (the device keeps it, like a private link). Saud's account is never on it. "رابط جديد" replaces it (the old one stops
  working) and "وقّف" turns it off; people already in stay in. Anyone holding the group link can go in as any friend, so share it
  only in the group.
- The first time a friend opens their link they see their card (the surprise), then go in. Saud's list shows who has.
- Names and cards change only from Saud's editor; everyone can still set their own status.
- When adding someone, Saud can pick from people who used the site before accounts existed, so their private
  messages stay with them.
- Profile pictures show everywhere a person's round avatar is; tapping a person shows their card above the usual
  controls.

## Owner powers

The owner's account (see above; on other devices, use the owner's own link from the card editor) gets a crown and, from anyone's
card (tap their tile or their name in the room list):

- mute their mic for everyone (stays until you give it back, even if they reload),
- kick them out of a room (they can't come back to it for 2 minutes),
- move them to another room (even a locked one), from the card or by dragging (below),
- delete anyone's room message, and lock/unlock any room (only the people inside then can stay or come back).

## Moving people by dragging

Anyone can drag a person (their name in the room list or the people list, or their call tile) onto a room to move
them there. Everyone except the owner can only move people who are already in a call, can't move the owner, and can't
move anyone into a locked room or one they were just kicked out of. The owner can move anyone online, anywhere.

## Temporary rooms

"غرفة جديدة" makes a room anyone can see and join. Whoever made it can lock it. It deletes itself
(with its chat and pictures) a minute after it empties (`TEMP_ROOM_GRACE_MS` to change). At most 6 at a time.

## Watch YouTube together

"يوتيوب" in the call bar: paste a link and it plays for everyone in the room at the same moment.
Anyone can pause, skip ±10 s, drag the timeline or stop it; people who come in later join at the same spot.
Adding a link while one plays puts it in a queue (up to 25): the next one starts when a video ends,
anyone can skip, remove one or play one now, and a video that can't be embedded is skipped.
Titles come from YouTube's oEmbed (`YT_TITLES=off` turns that off).
Each person has their own video volume, and deafening yourself mutes the video too. Videos whose owners
block embedding can't play (shown as a message).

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
npx wrangler secret put ADMIN_KEY            # the owner's link: /#admin=<key>
npx wrangler deploy
```

For local development put the same values in `.dev.vars` and run `npm run dev`.

## Tests

The tests make their accounts through `ADMIN_KEY` (`test/accounts.cjs`).
`test/e2e.cjs` drives two (then three) browsers through joining, hearing each other, chat,
mute, per-person volume, push-to-talk, screen share, room switching and the phone layout.

```bash
npm run dev &
node test/e2e.cjs http://127.0.0.1:8787 --fake-sfu   # local, with an in-browser stand-in for the SFU
node test/e2e.cjs https://<your-worker>.workers.dev  # against the real deployment
node test/features.e2e.cjs http://127.0.0.1:8787 --fake-sfu  # owner powers, private messages, mentions,
                                                            # temporary rooms, YouTube together
node test/media.e2e.cjs http://127.0.0.1:8787 --fake-sfu     # voice messages, editing, YouTube queue, cameras
node test/accounts.e2e.cjs http://127.0.0.1:8787              # locked site, card editor, private links
node test/group.e2e.cjs http://127.0.0.1:8787                 # the group link
LANG=C.UTF-8 node test/files.e2e.cjs http://127.0.0.1:8787  # files in private messages
node test/rejoin-audio.e2e.cjs http://127.0.0.1:8787 --fake-sfu  # no cut while people come and go; drag to move
node test/push.test.mjs                              # notification encryption vs. the RFC 8291 example
```

For the local tests, `.dev.vars` needs `VAPID_PRIVATE_JWK='…'`, `PUSH_ALLOW_HTTP=1`,
`ADMIN_KEY='local-test-admin-key'`, `TEMP_ROOM_GRACE_MS=3000` and `YT_TITLES=off`.
