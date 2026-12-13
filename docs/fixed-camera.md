# Fixed cameras

Run one reader per camera on a trusted machine at the venue. FFmpeg reads the local RTSP feed. An isolated headless Chromium process runs the same detector worker as Ops. The reader sends only counts, timestamps, quality and routing IDs to Radar. It does not record video. Protect the reader account because local process listings can include the FFmpeg input URL.

## Set up the reader

Use the project checkout with its development dependencies, Node 22.13+ and FFmpeg on PATH (or set `FFMPEG_PATH`). Install Playwright Core on the reader separately from the app. For example, in PowerShell from the repository root, use a private tools directory.

```powershell
$tools = Join-Path $HOME 'radar-camera-tools'
npm install --prefix $tools playwright-core@1.61.1
$env:NODE_PATH = Join-Path $tools 'node_modules'
node "$tools/node_modules/playwright-core/cli.js" install chromium
node --import tsx scripts/fixed-camera.ts --check portsmouth-queue
```

Alternatively set `CHROME_PATH` to an installed Chromium executable. The check compares five frames from a bundled clip locally. It cannot publish. Other clip IDs include `campclar-queue` and `nawaka-food-line`.

## Map the camera

Match the physical view and polygon to one existing cone. Bar polygons should cover the queue only. For a bar, open **Cameră** in Ops, select the bar and use **Clip de test** with a consented local sample from that camera. Edit the zone around people's feet. Try **Mulțime densă** for small distant people. Download the zone and checks. Only the zone, venue and scan mode are reused. You can also create this JSON locally with normalized coordinates from the top left.

```json
{
  "venueId": "bar-nord",
  "dense": false,
  "zone": [{"x":0.2,"y":0.3},{"x":0.8,"y":0.3},{"x":0.8,"y":0.95},{"x":0.2,"y":0.95}]
}
```

| Camera ID | Venue ID | Effect |
|---|---|---|
| cam-bar-nord | bar-nord | Map and wait |
| cam-sunset-bar | sunset-bar | Map and wait |
| cam-beer-garden | beer-garden | Map and wait |
| cam-motans-bar | motans-bar | Map and wait |
| cam-food-court | food-court | Map |
| cam-arena-exit | nibiru-arena | Map |
| cam-center-stage | center-stage | Map |

## Start and validate

Keep the server crowd grid enabled (default). Supply `CAMERA_RTSP` through the reader's private environment. Use a live stream with a synchronized reader clock. Run locally first.

```powershell
node --import tsx scripts/fixed-camera.ts camera-bar-nord.json cam-bar-nord
```

Enter a manual count at the prompt while the camera is running. Repeat at least ten seconds apart across light and heavy traffic. Check an empty scene with zero. Compare the same zone on a physical phone using **Calibrează**, then download the checks. Record the device, lighting and any occlusions separately. A weak reading calls for a manual headcount. Dense mode requires more CPU and still misses heavily obscured people.

To authorize automatic publication, set `RADAR_ORIGIN` to the HTTPS app origin and `CAMERA_CODE` to a venue-specific staff code provisioned in `RADAR_STAFF_CODES`. Demo sessions cannot post fixed counts. Keep credentials outside the checkout.

```powershell
node --import tsx scripts/fixed-camera.ts camera-bar-nord.json cam-bar-nord --publish
```

Calibrate again after starting. The five-sample median is eligible every five seconds after a nonempty comparison with aggregate absolute error at most 25%. A false detection in a confirmed empty zone blocks the reader until restart. Type `stop` to inhibit publication for an obstruction or use Ctrl+C to exit. Restart and recalibrate after feed loss or a change of position. Failed deliveries are dropped.

On the twin, **CAM** shows a measured count and **SIM** a simulated one. Open the density card to check timestamps. After two minutes without fresh data the cone returns to simulation. Within a cone the map estimates uniform density from the measured count and mapped area. Phone pings and site totals remain simulated.
