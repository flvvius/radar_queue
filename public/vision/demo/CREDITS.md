# Demo footage credits

Short clips used by the "Clip demo" buttons in the camera counters (/ops and /staff).
They are real crowd footage from Wikimedia Commons, trimmed and re-encoded
(H.264, no audio, ≤ 14 s). They play only on the device, through the same local
detector as the live camera. The app labels them as demo footage, not a real venue queue.

| File | Source | Author | Licence | Changes |
|---|---|---|---|---|
| `campclar-queue.mp4` | [Voters queue in Campclar, Tarragona](https://commons.wikimedia.org/wiki/File:Voters_queue_in_Campclar,_Tarragona.webm) | Lluis tgn | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) | First 12 s, 854×480, audio removed. This adapted clip is shared under CC BY-SA 4.0. |
| `nawaka-food-line.mp4` | [NaWaKa 2018 – food distribution center waiting line](https://commons.wikimedia.org/wiki/File:NaWaKa_2018_-_food_distubution_center_waiting_line.webm) | Wvdp | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | 4–18 s, 960×540, audio removed. |
| `portsmouth-queue.mp4` | [Thousands Of Romanians Queue Around The Block To Vote Presidential Election In Portsmouth](https://commons.wikimedia.org/wiki/File:Thousands_Of_Romanians_Queue_Around_The_Block_To_Vote_Presidential_Election_In_Portsmouth.webm) | Yanu ari (YouTube), via Wikimedia Commons | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | 8–22 s, 960×540, audio removed. |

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
