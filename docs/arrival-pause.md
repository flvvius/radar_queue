# Arrival pause at the redemption point (#21)

A fan who reaches the right counter can opt in on the pass ("Oprește timpul când ajung la casă").
While a server-confirmed arrival lasts, the remaining time stands still. Code:
`src/engine/arrival-pause.ts` (rules), `server/store.ts` `reportArrival`, `POST /api/vouchers/arrival`,
`src/features/attendee/ArrivalPauseControl.tsx`, offline fallback in `src/features/staff/StaffPad.tsx`.
Test: `tests/arrival-pause.test.ts`.

## Sensor choice: GPS only

| Option | Status | Evidence |
|---|---|---|
| GPS (Geolocation API, `watchPosition`, high accuracy) | **Used** | Works in Chrome Android and Safari iOS over HTTPS after a permission prompt. Outdoors, phones usually report 5–20 m. |
| Bluetooth beacons via Web Bluetooth | **Not used** | Advertisement scanning (`requestLEScan`) needs `chrome://flags` on Android/Mac and is absent elsewhere ([implementation status](https://github.com/WebBluetoothCG/web-bluetooth/blob/main/implementation-status.md)). Safari has no Web Bluetooth. No beacons are installed at Nibiru. |
| Bluetooth in `android-messenger` | Not used | It uses classic RFCOMM to bonded phones, without scan or location permission, and does not host the fan app. |

**Viable alternative if GPS proves unreliable on site:** staff confirm arrival by scanning the QR when
the fan joins the queue (an "arrived" scan that does not redeem), or a printed QR at each counter that
the fan scans. Both would reuse the same `arrivalPause` intervals on the pass.

## Rules (all judged on the server)

- Geofence: distance from the venue footprint (`site-geo.generated.ts`, short side as radius).
  Enter ≤ 15 m, stay ≤ 35 m (hysteresis), accuracy ≤ 25 m or the fix is ignored.
- Arrival needs two accurate inside fixes ≥ 20 s apart, so walking past a booth does not pause.
- Each confirmed fix covers 45 s. No fresh fix (signal loss, permission revoked, app in background)
  ends the pause by itself; an outside fix ends it at once. Total pause per pass ≤ 15 min.
- Expired or redeemed passes are never extended. The travel deadline (#20) stays the base.
- Coordinates are judged and dropped. The pass stores only pause intervals; nothing goes to the group.
- `expiresAtSec` on the server includes the pause, so expiry, capacity release and online redeem
  agree. The signed QR keeps the issued expiry; an offline staff pad accepts it past that only when its
  last server snapshot shows the pause. Flash (Red Bull) passes are not covered yet.

## Neighbouring counters

Centre-to-centre distances between redemption points (site model): `bar-nord`–`motans-bar` 58 m,
`sunset-bar`–`water-center` 78 m, `food-court`–`wc-promenada` 78 m. With a 15 m entry radius from each
footprint, entry zones do not overlap. GPS error near the Arena or under tents can exceed 25 m; such
fixes are ignored and the normal countdown continues (no false pause).

## Field test protocol (to record on real phones)

Phone: Android + Chrome (and an iPhone if available), location on, the HTTPS demo URL.

1. Claim a voucher, open the pass, tap the button. Record the permission prompt text.
2. **Arrival:** stand at the counter 30 s. Expect "Ești la casă: timpul stă pe loc".
3. **Standing in line:** wait 2 min a few metres away. The countdown should not move.
4. **Passing by:** walk past a different bar without stopping. No pause.
5. **Leaving:** walk 50 m away. The countdown runs again within ~10 s.
6. **Signal loss:** switch location off. The countdown resumes within ~45 s.
7. **Denied permission:** block location. The pass shows the normal deadline.

Record per step: device, browser, reported accuracy (m), result.

| Date | Device / browser | Step | Accuracy | Result |
|---|---|---|---|---|
| | | | | |
