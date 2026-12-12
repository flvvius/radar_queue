# Demo footage credits

Short clips used by the "Clip demo" buttons in the camera counters (/ops and /staff).
They are real crowd footage from Wikimedia Commons, trimmed and re-encoded
(H.264, no audio, ≤ 14 s). They play only on the device, through the same local
detector as the live camera. The app labels them as demo footage, not a real venue queue.

| File | Source | Author | Licence | Changes |
|---|---|---|---|---|
| `fixed-queue.mp4` | [Queue devant le métro Auteuil (June 1919)](https://commons.wikimedia.org/wiki/File:Queue_devant_le_m%C3%A9tro_Auteuil_-_AI94461.webm) | Lucien Le Saint, held by Musée Albert-Kahn / Département des Hauts-de-Seine | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Continuous 6.40–14.40 s excerpt (8.0 s, 200 frames at 25 fps), H.264, audio removed; minor archival film-registration jitter corrected against three fixed background landmarks (`630×504` crop resized to `640×512`; each landmark stays within ±1 px per axis across all 200 frames). No cuts, zoom or artificial movement. |
| `campclar-queue.mp4` | [Voters queue in Campclar, Tarragona](https://commons.wikimedia.org/wiki/File:Voters_queue_in_Campclar,_Tarragona.webm) | Lluis tgn | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) | First 12 s, 854×480, audio removed. This adapted clip is shared under CC BY-SA 4.0. |
| `nawaka-food-line.mp4` | [NaWaKa 2018 – food distribution center waiting line](https://commons.wikimedia.org/wiki/File:NaWaKa_2018_-_food_distubution_center_waiting_line.webm) | Wvdp | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | 4–18 s, 960×540, audio removed. |
| `portsmouth-queue.mp4` | [Thousands Of Romanians Queue Around The Block To Vote Presidential Election In Portsmouth](https://commons.wikimedia.org/wiki/File:Thousands_Of_Romanians_Queue_Around_The_Block_To_Vote_Presidential_Election_In_Portsmouth.webm) | Yanu ari (YouTube), via Wikimedia Commons | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | 8–22 s, 960×540, audio removed. |

## Stationary-camera fixed zone (`fixed-queue.mp4`, 2026-12-13)

Fixed queue polygon (normalized coordinates, bottom-center foot point):
`(0.18, 0.76) → (0.55, 0.76) → (0.55, 0.92) → (0.18, 0.92)` — covers the visible left approach to the Métro queue while excluding passersby crossing the lower foreground (`y ≈ 0.96–1.00`), the bystander by the far-left railing (`x < 0.18`), and the denser group to the right (`x > 0.55`).

Manual reference counts sampled at exact timestamps are **approximate due to occlusion** (people overlapping in the back row and passing foreground walkers briefly hiding part of the approach); no detector accuracy claims are made:

| Timestamp | Approx. visible in fixed zone | Outside fixed zone (excluded) | Observation |
|---|---|---|---|
| `0.5 s` | `≈7–8` | `≈12+` (far-left railing & right crowd) | Queue approach standing inside zone; foreground clear. |
| `2.5 s` | `≈8` | `≈12+` | One person steps into the left edge of the zone; outside crowd stays excluded. |
| `4.5 s` | `≈6–7` | 2 foreground walkers + right crowd | Foreground walker crosses below `y = 0.92` (feet outside polygon), briefly occluding center. |
| `5.5 s` | `≈6` | 2 foreground walkers + right crowd | Both foreground walkers have feet below `y = 0.92` (excluded), briefly occluding right edge of zone. |
| `7.5 s` | `≈7–8` | `≈12+` | Foreground clears again; back-row overlap remains. |

## Detector trial (2026-12-12)

EfficientDet-Lite0 (bundled `efficientdet_lite0.tflite`), full frame, frames every 0.5 s,
rolling median of 5 like the app. Manual count is a rough count of people visible in sampled frames.

| Clip | Manual count | Detected @0.5 | Detected @0.35 (new default) | Detected @0.3 |
|---|---|---|---|---|
| campclar-queue | ≈20 | 2–4 | 5–8 | 7–10 |
| nawaka-food-line | 15–25 | 0–2 | 4–8 | 6–11 |
| portsmouth-queue | 40+ | 1–2 | 3–7 | 5–10 |

The model sees a 320×320 input, so it misses small, distant and overlapping people.
It suits short queues near the camera. Dense crowds need calibration (reading shows as "Slab")
or a manual count.
