# Mesager Bluetooth (prototype, low priority)

This is a standalone Android app that sends short texts between **two phones that are already paired** over a secure Bluetooth Classic RFCOMM socket. It is the separate experiment described under "Bluetooth offline messaging" in `../IMPLEMENTATION_PLAN.md`. The web app does not depend on it. It carries no claims, signing keys, campaigns or financial events. The UI is in Romanian.

- **Java, framework only.** It has a single activity and no AndroidX, Kotlin or third-party runtime libraries.
- **Permissions.** Only `BLUETOOTH_CONNECT` on Android 12+ and `BLUETOOTH` on Android 11 or older. It requests no `INTERNET`, location or scan permission, and backup is disabled.
- **Identity.** A conversation is tied to the bonded peer's Bluetooth address. A secure socket needs the bonding link key. The listener accepts only the phone selected in the list.

## Protocol

Each frame has a 20-byte big-endian header followed by the body:

| Field | Size | Value |
|---|---|---|
| version | u8 | `1`; any other value closes the link |
| type | u8 | `1` MESSAGE, `2` ACK |
| id | 16 B | random UUID per message |
| length | u16 | MESSAGE 1–1024 bytes of strict UTF-8; ACK 0 |

- **Receiving.** The receiver stores a MESSAGE before it ACKs the ID. A retried ID from the same peer is ACKed again but is not shown twice.
- **Sending.** A sent message stays **În așteptare** (pending, with an attempt count) until its ACK arrives. Then it shows **Livrat ✓** (delivered).
- **Retries.** Pending messages are re-sent right after every connect and every 4 s while connected.
- **Storage.** Messages are saved atomically in app-private storage, so pending state survives an app restart.

## Build

You need the Android SDK (platform `android-34`) and JDK 17+. The Android Studio JBR works. The build config pins AGP 9.5.3 and Gradle 9.6.0, which match the local Gradle cache. No wrapper JAR is committed.

- **Android Studio.** Open `android-messenger/` and run the `app` configuration. Studio writes `local.properties` (gitignored).
- **CLI.** Use the cached Gradle:
  ```
  echo sdk.dir=C:/Users/<you>/AppData/Local/Android/Sdk > local.properties
  %USERPROFILE%\.gradle\wrapper\dists\gradle-9.6.0-bin\<hash>\gradle-9.6.0\bin\gradle.bat --offline assembleDebug testDebugUnitTest
  adb install -r app\build\outputs\apk\debug\app-debug.apk
  ```
  If `--offline` reports a missing `aapt2` artifact, add `-Pandroid.aapt2FromMavenOverride=%LOCALAPPDATA%\Android\Sdk\build-tools\36.0.0\aapt2.exe` or run the build once online.

## Two-phone test

1. Pair phones A and B once in **Settings › Bluetooth**.
2. Install the app on both phones. Turn off Wi-Fi and mobile data on both, and keep Bluetooth on.
3. Open the app on both phones and grant "Nearby devices" (Dispozitive din apropiere). Select the other phone in the list on each.
4. On A, tap **Ascultă** (listen). On B, tap **Conectează** (connect). Both show "Conectat la …".
5. Send a few texts each way. Each one should move from **În așteptare** to **Livrat ✓**.
6. **Interrupt the link.** On B, type a message and immediately turn Bluetooth off, or walk out of range. It stays **În așteptare**. Turn Bluetooth back on. A re-listens automatically. Tap **Conectează** on B. The message is re-sent and becomes **Livrat ✓**, and A shows it exactly once.
7. **Offline queue.** While disconnected, send from either phone. The message stays pending, and the counter above the list shows how many are waiting. It is delivered on the next connect.

**Expected result (plan table):** one delivered message per ID, or an explicit pending state.

## Limitations

- It works with one peer at a time. There is no multi-hop delivery, no iOS and no BLE. The two phones must already be paired, because the app neither scans nor pairs.
- It has no foreground service. The link lives only while the app process does. Android may stop it in the background, and pending messages are then re-sent the next time you connect.
- The connecting side does not reconnect automatically. Only the listening side re-listens after a drop.
- Delivery is at least once with receiver-side dedup. After more than 1000 stored messages, the oldest delivered and received messages are dropped, along with their dedup memory.
- Encryption and authentication come from the Bluetooth bond. A "Just Works" pairing gives no MITM protection. Messages are stored unencrypted in app-private storage.
- Verified so far: aapt2 resource/manifest link and javac against `android-34`, plus a JVM test of the frame codec (`app/src/test`). It has **not** yet been built with Gradle or run on real phones.
