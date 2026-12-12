# Queue Radar: every idea so far

HACKSTAGE 2026 · Challenge 04 (Live & Festivals) · Team: Flavius, Rareș, Filip

This file collects every idea we kept from the planning, research and build threads, plus the ideas we dropped and why. Each idea says what it is, why it matters to the jury, and whether it is in the code yet.

**Status key**

| Tag | Meaning |
|---|---|
| ✅ In the MVP | There is working code for it in this repo |
| 🟡 Partly built | Some code exists, but not the full idea |
| 🎤 Pitch only | We talk about it in the pitch or Q&A, but don't build it |
| ❌ Dropped | We decided against it (reason given) |

**About numbers.** Every money or wait figure below comes from our simulator or from public reports. It is *modelled*, not measured at a real festival. Say "modelled" or "estimated" when you quote one.

---

## 1. The core idea

**Queue Radar predicts bar queues at Nibiru and Beach, Please! about 15 minutes ahead and moves fans to quieter bars with capped vouchers that a sponsor pays for.**

- No new hardware. No app to install: fans scan a QR code and the web app opens.
- The bar still gets full price. The sponsor pays the discount plus a small fee, and only for vouchers that are actually used.
- It also runs inside the official festival app, the same way `nibiru.net/harta` already does.

**Why it can win**

| Fact | Source |
|---|---|
| Beach, Please! 2026: 600,000+ entries, 155,000 on the peak day, €11M+ spent cashless | Banko.ro, Jul 2026 |
| Nibiru season 1: 53 days, 2M+ visitors, 40+ permanent venues | Nine O'Clock, Sep 2026; nibiru.net |
| 9 minutes is the most people will wait. 36% walk away from long lines, 36% buy less food and drink | Barclaycard festival study |
| 84% of festival-goers say queues are the worst part of paying | Tappit Festivals Report |
| Getting back 3–5% of lost sales on €11M = €330K–€550K a year (modelled) | Our estimate |
| The organisers run the hackathon to hire, and Nibiru is hiring tech leadership for AI | hackstage.ai/rules, nibiru.net/cariere |

---

## 2. The main loop (the must-have)

This loop is the whole product. It had to work on real phones by Saturday 18:00 before anything else counted.

```
Cashless POS sales + QR check-ins + stage times
  → wait estimate per bar
  → 15-minute forecast ("Bar Nord will hit 34 min at 23:05")
  → AI plan: split 220 vouchers across 3 quiet bars, with caps
  → Ops taps "Approve"
  → fans' phones get the voucher (a juror's own phone, live)
  → the bar scans it, even with no signal
  → that sale counts as a new data point, so the map cools
```

**Status:** ✅ In the MVP. It ran end to end in Safari: surge → AI proposes 220 vouchers (138 / 53 / 29) → Approve → 40 claims, 20 redeemed.

---

## 3. Ideas for fans (the phone app, `/`)

### 3.1 Zero-install web app opened from a QR code ✅
A fan scans a poster or the QR on the big screen and the live map opens in about a second. No login, no app store.
**Why:** Only about 10K people installed the festival apps, against 100K+ fans a day. Every install step loses people, and a juror would never wait for one. The fan page is about 120 KB gzipped (target was under 150 KB).

### 3.2 Live map with colour and shape badges ✅
Each venue shows its wait: `● 0–5 min`, `▲ 6–14 min`, `◆ 15+ min`, `✕ Paused`. Shapes as well as colours, so colour-blind fans can read it too.
**Why:** Red vs green alone fails for colour-blind users. We checked this.

### 3.3 Show the wait as it *will be*, not as it is ✅
The number shown is the current wait plus a bit for how fast it is growing (`W + δ·dW/dt`).
**Why:** If we only show the current wait, everyone walks to the same "quiet" bar and it's jammed by the time they arrive. Showing the trend damps that.

### 3.4 Shortest-waits list ✅
A list sorted fastest first, with filters (bars, food, water, toilets) and an "avoid for the next 15 minutes" warning.

### 3.5 Paper-ticket voucher ✅
A voucher that looks like a perforated paper ticket: QR code, a short backup code, a live 15-minute countdown, single use.

### 3.6 "≈" in front of estimated numbers ✅
Modelled numbers get a small "≈" (e.g. "≈ 4 min"). Ops panels get one quiet "estimated" note each.
**Why:** Jurors who can't tell real from simulated numbers will distrust all of them. This stays honest without shouting "fake".

### 3.7 Works with no signal ✅
The app caches the map and the last waits, and says how old they are ("data from 14 s ago").
- **Claiming a voucher needs a connection**, because the caps are counted in one place. With no signal the button says "Connect to claim".
- **Using a voucher at the bar works offline** (see 5.1).

### 3.8 Offline forecast from the stage schedule 🟡
If 4G is down for a few minutes, the phone runs a small forecast from the cached stage times and walking distances. It shows an amber badge: "No signal · estimate from the stage schedule".
**Why:** Without it, an offline phone shows a stale green badge at the exact moment a headliner ends.

### 3.9 Free-water rule in a heatwave ✅
Above 30°C with bars jammed, the free water point jumps to the top of every fan's screen and Ops gets an alert.
**Why:** Safety. It shows the engine isn't only about selling beer. A sponsor such as Lidl could fund it as CSR.

### 3.10 One-tap mood chips ("Zone Friction Pulse") ✅
Four quick buttons on a venue: `Line stuck`, `No ice / stock`, `Too hot / water`, `POS down`. Ops sees counts per zone only, never per person.
**Why:** This replaces the dropped "sentiment on messages" idea (see section 9). It gives a real mood signal with zero personal data, and the AI ops brief can use it ("18 'too hot' reports at Bar Nord in 5 min").

### 3.11 BT Pay top-up nudge ✅
A small strip under the voucher: "Low balance on your wristband? Top up with BT Pay before you reach the bar."
**Why:** It saves a second queue (top-up) and gives a bank sponsor a natural spot.

---

## 4. Ideas for groups (16+ only)

### 4.1 Squads, located by zone, not GPS ✅
A group of up to 8 friends, joined by scanning a friend's QR. No accounts. Each friend shows as "Ana · Sunset Bar · 12 min ago". Everything is deleted at 06:00, or at once with "Leave and delete".
- **Location = the zone of their last scan**, never a live GPS dot.
- **Updates come from things fans already do:** claiming or using a voucher, a cashless payment (inside the festival app), or scanning a zone poster.
- **Old data fades:** full colour under 15 min, faded up to 1 h, grey up to 3 h, hidden after that. A "Ask her to check in" button nudges a friend.
- **Posters are signed** so they can't be faked, with rate limits and a "you couldn't have walked that fast" check.
- **Offline scans wait in a queue on the phone** and send when the signal is back.

**Why:** Tomorrowland, Coachella and Woov dropped live GPS friend maps: GPS drifts ~10 m in crowds, networks jam, batteries die, and there are safety risks for teens. Manual check-ins die without a reward (NHS venue check-ins fell ~95% once optional), so ours come free with actions fans already take.

### 4.2 16+ gate ✅
Squads are only for 16+. In the web app it's a one-tap "I'm 16+". Inside the festival app we'd use the age the app already knows.
**Why:** Beach, Please! lets in 14-year-olds, but Romania's GDPR consent age is 16 (Law 190/2018). Under-16s still get the map and vouchers, just no friend layer.

### 4.3 Squad Rally voucher ✅
One tap: "Let's meet here." The system picks the quietest bar near the group and reserves one voucher per member at that bar, **all or nothing**. If the bar doesn't have room for everyone, it tries the next one.
**Why:** Nobody leaves 4 friends to save 5 RON alone. This moves whole groups, keeps the caps, and turns "where do we meet?" into extra sales. It's also our answer to "friend finders are a cliché": we frame groups as revenue, not social.
Idea not yet built: a group bonus (e.g. −15% → −20% once 3+ friends redeem).

---

## 5. Ideas for bar staff (`/staff`)

### 5.1 Scan vouchers in airplane mode ✅
Each voucher QR holds a small signed token (81 bytes, Ed25519). The staff page checks the signature with a cached public key in under 2 ms, with no internet. It also checks the bar, the expiry, and a local list of already-used vouchers ("ALREADY USED"). It syncs when back online.
**Why:** Bars losing signal is a real complaint from Filip's review corpus. This gives tech jurors real crypto instead of hand-waving.

### 5.2 Better backup code ✅
`NIB-7K4M` (letters and digits, about 1 million combinations) instead of `NIB-4821` (10,000), with 3 tries per minute.
**Why:** With 220 live vouchers, a random 4-digit guess works about 2.2% of the time. The new code drops that to about 0.02%.

### 5.3 "On the way" counter ✅
Above the scanner: "Coming to you: 18 people · 11 in under 3 min · get ice and cups ready."
**Why:** Staff can prepare before the wave hits.

### 5.4 Pause button ✅
`Pause / No ice / POS down` in one tap. The bar leaves the plan at once, its remaining vouchers move to the next open bar, and Ops is told.

### 5.5 Green / Yellow / Red tap ✅
Staff tap how busy the line looks. On day one, before any POS data, this calibrates the estimates.

---

## 6. Ideas for the organiser (`/ops`, the big screen)

### 6.1 Command center on the projector ✅
Live map, stage times, a "Trigger 23:00 surge" button, and key numbers: worst wait, sales at risk (€/h), sales recovered (€/h), fans moved. A QR in the corner so jurors join on their own phones.

### 6.2 Forecast chart ✅
Two lines: no action (34 min) vs with vouchers (11 min).

### 6.3 AI plan + one-tap Approve ✅
The AI proposes the split (e.g. 140 Sunset Bar / 50 Beer Garden / 30 The Motans Karaoke Bar), the discount and the budget. Ops approves it. Nothing goes to fans without that tap.

### 6.4 3D crowd view ✅
A 3D model of the Nibiru site with glowing pillars per venue (height = wait) and 1,800 moving particles. Red streams pour from the Arena into Bar Nord at 23:00; after Approve, green streams peel off toward the quiet bars. If a bar pauses, the particles visibly turn away. Squad Rallies show as arcs.
- `L` switches night / daylight (for bright projectors).
- `Shift+G` or low frame rate switches to a 2D map automatically.
- `1` / `2` / `3` are camera presets.

**In progress:** it is being rebuilt from the real site (OpenStreetMap, terrain, the official Nibiru map).

### 6.5 What-if sliders ✅
Drag "Set runs late: +0 / +15 / +30 min", "Temperature: 26°C / 35°C", "Sunset Bar POS at 20%", or compare policies: **no action vs map only vs capped vouchers**. The simulator reruns live.
**Why:** It proves the maths runs live and isn't a recording. The policy compare shows the key point: "map only" just moves the jam to Sunset Bar (3 → 23 min); capped vouchers keep every bar under 9 min.

### 6.6 Sponsor ROI tab + one-page PDF report ✅
Spend, vouchers claimed vs used, cost per fan moved, extra sales, and an AI-written summary. One click prints a one-page report for the sponsor.

### 6.7 Several sponsors, each in its own area ✅
Instead of one sponsor everywhere: Ursus on beer bars, Red Bull late at night, KFC / Taco Bell on food, Lidl on free water, BT Pay on top-ups. Shown as a live auction with pacing.

### 6.8 Promenade mode (the 53-day story) ✅
One toggle switches from "Festival surge" to "Nibiru weekday evening". Same engine, but it fills quiet venues (The Motans Karaoke Bar, Beer Garden, Food Court) instead of breaking jams.
**Why:** Beach, Please! is 5 days. Nibiru is 53. This turns a festival gadget into a season-long business, which scores on Impact (30%).

### 6.9 AI Ops Copilot with voice ✅
Ask in Romanian or English, by text or push-to-talk. It runs 6 real tools (live waits, faults, what-if, rebalance plan, sponsor report, fan copy) and answers with cards. Numbers always come from the tools, not from the AI, so it can't make them up. It only drafts; it never spends money on its own.
- If the AI is slow (over 1.75 s), times out or has no key, a built-in parser runs the same tools and answers anyway.
- This is our "real LLM" for the hackathon's AI rule (Art. 5.2). The fan, staff and voucher paths make no AI calls.

### 6.10 Hidden demo controls (`Shift+D`) ✅
Calm, surge, approve 220, simulate claims, heatwave, broken POS, squad rally, offline. So the demo never depends on luck.

---

## 7. Ideas for the festival app (`/bridge`)

### 7.1 Same web code inside the official app ✅
`nibiru.net/harta` already runs inside the festival app's React Native WebView and talks to it with `window.ReactNativeWebView.postMessage` (events like `ready`, `selection`, `route-request`, `pin-filter`). We use the exact same pattern, plus a few of our own events (`qr:voucher-claimed`, `qr:wallet-open`, `qr:notify-request`, `qr:checkin`).
Inside the app, the host lends us what a web page can't have: native push, the wallet (the voucher sits next to the cashless balance), the account and the user's age.
**Why:** Applicability is 15% of the score, and two jurors are the engineers who built that app. We plug into their work instead of replacing it.

### 7.2 Bridge inspector page ✅
Left: a fake phone with the festival app's tabs, running our real fan app inside. Right: a live log of every message both ways, plus buttons like "Select The Motans Karaoke Bar", "Send native push", and "Switch age 16+ / under 16" (the Squad tab locks and unlocks live). Labelled as simulated. It also shows the ~35-line wrapper code they'd need.

---

## 8. The AI and maths under the hood (for tech jurors)

| Idea | What it does in plain words | Status |
|---|---|---|
| **Wait estimate from POS sales** | Guesses each line's length from how fast the till takes payments. No cameras. | ✅ |
| **"Broken bar" detector** | If sales drop to zero, is the bar empty or broken? Compares sales with people arriving (check-ins, stage exits) and real wait samples. High arrivals + no sales = broken. Flags it in 30–50 s, stops sending people there, warns Ops, and shows fans "POS slow · avoid" instead of a fake "1 min". (Model: 2-mode IMM-EKF.) | ✅ |
| **Real wait samples ("FLIK")** | Time from a fan scanning a bar's poster to using a voucher there, minus the walk = a true wait sample. Same idea as Disney's FLIK cards. Fixes the blind spot when a bar is at full speed and sales can't tell 15 min from 35 min. | ✅ |
| **Stage-exit forecast** | Models the crowd leaving a stage and spreading to bars by walking time. | ✅ |
| **Fair split with caps** | Spreads fans across 2+ bars. Hard caps; no bar gets over 70% of the moved fans; no target bar goes past 9 min (offers close at 9.5). Stays within the sponsor budget. Solves in under 0.15 ms. | ✅ |
| **Smart discount steps** | Starts at −10%. Goes to −15% only if fans aren't claiming fast enough; steps back if they claim too fast. Cuts sponsor cost per fan by an estimated 12–18%. | ✅ |
| **2,000-person crowd simulator** | Simulates fans walking, slowing in crowds, moving in groups and walking away from long lines (36% walk away at 9 min, per Barclaycard). Runs the three policies side by side in ~30 ms for the what-if panel. | ✅ |
| **Expired vouchers give back their slot** | A voucher unused after 15 min frees its place in the bar's cap, so caps track real people heading there. | ✅ |

---

## 9. Ideas we dropped, and why

Keep these handy for Q&A. Knowing *why* we cut something scores better than having it.

| Idea | Why we dropped it |
|---|---|
| **Bluetooth / P2P mesh messaging between fans** | iPhone browsers have no Web Bluetooth, and no web page can broadcast over Bluetooth, so it would need a native app. Mesh apps fail in dense crowds (Bridgefy 2.4/5, FireChat failed at EDC). A mentor called it "overused slop that doesn't work", and most of the room is pitching it. We say this out loud on stage. |
| **Sentiment analysis on private messages** | Scoring private chats of fans as young as 14 is a GDPR trap. Replaced by the one-tap mood chips (3.10). |
| **Live GPS friend finder** | GPS drift, dead networks, battery, teen safety. Big festivals dropped it. Replaced by zone squads (4.1). |
| **Web push for vouchers** | On iPhone it only works after "Add to Home Screen". Vouchers arrive over the live connection to the open page instead. |
| **Native mobile app** | Install step kills the 10-second juror demo and the "no download" pitch. |
| **Convex / Supabase** | We went with one Node server + SQLite. Same code runs on the cloud and on a laptop with no accounts, smaller fan bundle, no free-tier limits. |
| **The "9.5×" ROI claim** | It divided an hourly figure (€3,140/h) by a one-off spend (€330). Replaced with **6.0× direct return** (€12 average order ÷ €2 sponsor cost per used voucher), 5.1× after counting only extra sales. |

---

## 10. Money model (modelled)

All from `src/engine/economics.ts`. Assumes a €12 average order, −15% capped at €1.50, €0.50 media fee.

| Metric | Value |
|---|---|
| Sponsor cost per used voucher | €2.00 (€1.50 discount + €0.50 fee) |
| Max spend for a 1-hour, 220-voucher campaign | €330 discount / €440 all-in |
| Direct return | 6.0× |
| Return on extra sales only | 5.1× |
| Beach, Please! (5 days) | ~33K used vouchers, ~€337K extra sales |
| Nibiru season (53 days) | ~100K used vouchers, ~€845K extra sales |

**Who earns what:** the bar keeps full price and gets extra customers. The sponsor pays only for used vouchers. Nibiru / EPS earns the €0.50 fee per voucher and sells sponsors measurable results instead of banners.

---

## 11. Demo and pitch ideas

### 11.1 45-second table demo (for the roaming evaluators, 350 → 11 teams) 🎤
1. **0–10 s:** The evaluator scans the QR. The map opens on their phone.
2. **10–20 s:** Fire the 23:00 surge. Drag the policy slider: "map only" jams Sunset Bar; capped vouchers keep everything under 9 min.
3. **20–32 s:** Tap "Approve 220". The voucher lands on the evaluator's own phone.
4. **32–45 s:** A teammate holds a phone in **visible airplane mode** on `/staff`, scans it: green "VALID". Say why we cut Bluetooth. Tap "simulate claims" and watch Bar Nord cool.

### 11.2 4-minute stage pitch 🎤
Scale + live QR → 3D surge and what-if → approve, phones buzz, Squad Rally, airplane-mode scan, pause button reroutes → Promenade mode + sponsor PDF → heatwave water rule → bridge inspector → season-long money close.

### 11.3 Use the real venues 🎤
Bar Nord, Sunset Bar, Nibiru Beer Garden, **The Motans Karaoke Bar** (a juror, The Motans, owns it), Food Court, free water points. Real names win the Nibiru people over.

### 11.4 Pitch wording rules 🎤
- Say "the cashless provider's transaction feed", not "Festipay webhook". Festipay is confirmed for 2022, not 2026.
- Never show negative press about Beach, Please!. Frame queues as a growth opportunity.
- Don't quote the festival app's store privacy labels: iOS and Android contradict each other.
- Call friends "last checked-in zone", never "live tracking". Scans are rare, so badges are often 1–3 h old.
- Lead with revenue, offline crypto and anti-herding. Never lead with friends.

### 11.5 Venue failover 🟡
Treat venue Wi-Fi as dead. Demo laptop on a 5G hotspot (two SIMs). If the cloud fails, the same server runs on the laptop behind a tunnel. If everything fails, `/ops` runs on localhost and staff use the backup codes. If 3D stutters, it drops to 2D. Keep a 90-second backup video.
Docker + Fly.io deploy is ✅. The tunnel switch and the automated chaos tests are 🎤 not built yet.

---

## 12. Ideas for later (not built, good for Q&A)

| Idea | Note |
|---|---|
| **NFC tags behind posters** | €0.20 tags with the same signed link, so fans tap instead of scanning. |
| **Group bonus on Squad Rally** | Bigger discount or free water once 3+ friends redeem. |
| **Real cashless feed** | Swap the simulated POS stream for the provider's real one. |
| **Native push via the host app** | Alerts for fans who closed the page; only possible inside the festival app. |
| **Expo test app** | A real React Native wrapper on one phone, to prove the bridge on device. |
| **Load and chaos tests** | 120 phones racing for the last voucher (0 oversold), tampered QR rejected, server killed mid-write. |

---

## 13. Open points to fix before the pitch

| Point | Why it matters |
|---|---|
| **The voucher signing key and poster secret ship in the browser code** (`src/engine/crypto-voucher.ts`). We agreed to move signing to the server. | The repo is public. A tech juror who opens DevTools can forge vouchers, which breaks the "unforgeable" claim. |
| **Walk times, surge strength and wait numbers don't match the pitch yet** (e.g. 10 min walk to Sunset Bar vs ~2 in the pitch). | A fixer is on it in the build thread. Re-check the numbers we say on stage against the screen. |
| **The copilot code and README use Claude Opus 5.5; the planning session picked Haiku 5.5** for speed on venue Wi-Fi. | Opus is slower, so it will hit the 1.75 s fallback more often. Pick one. |
| **UI redesign in progress** (Apple-style rounded, "liquid glass" look). | Screens may look different from the descriptions above once it lands. |

---

*Sources: team plan (`queue-radar-team-plan.md`), the design and build thread, the research report on the festival app and friends location, the grilling session, `GLOSSARY.md`, `README.md`, and the code in this repo. Words used here (Campaign, Cap, Zone, Squad, Claim, Redeem) follow `GLOSSARY.md`.*
