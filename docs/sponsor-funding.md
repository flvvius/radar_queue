# Who pays for the vouchers

Research and plan, 2026-12-12. It answers two questions: would sponsors pay for queue-relief vouchers, and what does the code need if the payer isn't a beer brand?

## Summary

- **Paying per redemption is an existing market.** Festival POS vendors already sell sponsor-funded discounts, billed on redeemed value. Nobody has independent evidence of willingness to pay for *queue-relief* vouchers specifically.
- **The official beer sponsor is a weak default payer.** In Romania the festival beer is usually exclusive (Untold 2025: Madrí, from Bergenbier). If every bar pours the official beer, moving a fan from bar A to bar B sells no extra beer. The brand only gains on sales rescued from people who would otherwise have walked away. The group test is what measures those rescued sales.
- **More likely payers:**
  1. the organizer or the vendors, when the festival takes a share of vendor sales;
  2. a sponsor from another category (bank, telecom, fintech) buying a branded "X shortened your wait" moment, paid only per scan;
  3. the beer sponsor, as a pilot: a small fixed fee plus per-scan payment, with the group test as the agreed success measure.
- **The code assumes a category sponsor pays.** It has no organizer- or vendor-funded campaigns. Non-category sponsors are excluded from funding vouchers. Alcohol vouchers have no 18+ check. See the plan below.

## Findings

| Finding | Source type | Use in pitch |
|---|---|---|
| Sponsor-funded discounts at the POS exist as a product. The system totals the redeemed discount value to bill the sponsor and reports cost per redemption. atVenu lists its fee as 4% of redeemed value. | Vendor product pages | Safe as "this model exists" |
| atVenu claims sponsor returns of +35%, 80%+ and 200% on different pages, none clearly defined. | Vendor marketing | Avoid |
| Organizers are advised to agree 3–5 measurable goals with sponsors in advance and to count purchases, not impressions. | Practitioner blogs (vendors that sell tracking) | With caveat |
| Redemption counts don't show incrementality. A coupon used by someone who would have bought anyway subsidises demand that already existed. | Consulting and analysis articles | Safe as a reasoning point |
| Festival sponsorship moves recall and attitude, with little evidence of an effect on brand use. | Academic (UK festival-goers), cited via Ticket Fairy | With caveat |
| Romanian festival beer is exclusive. Madrí (Bergenbier) is Untold's official beer, and Bergenbier says it is at 14 festivals. | Press | Safe |
| Non-category sponsors are active at Romanian festivals (Bitget × Untold 2025). | Press | Safe |
| US law treats "pouring rights" bought through sponsorship as a possible violation. Brands buy marketing exclusivity instead. | Law firm article | Background only (US) |
| Romanian advertising law (Law 148/2000) bans alcohol ads aimed at minors. No source found on discounts at events. | Law text | Needs a legal check |

## What the code does today

- **Sponsors are fixed seeds.** `SPONSOR_SEEDS` in `src/engine/nibiru-venues.ts:262` lists Ursus, Red Bull, KFC / Taco Bell, Lidl CSR and BT Pay. Each has a category, bid per scan, discount cap, media fee and budget.
- **Voucher funding is an auction among category sponsors.** In `runSponsorAuction` (`src/engine/economics.ts:142`), a sponsor only bids where its `relevanceByVenue` is positive, and Lidl and BT Pay are skipped outright (`economics.ts:153`). The fallback payer is hardcoded to `'Ursus'` in `economics.ts:150`, `server/store.ts:1333`, `server/store.ts:2133` and `src/engine/copilot-engine.ts:183`.
- **BT Pay, the non-category sponsor, can't fund vouchers.** It only appears as the wallet top-up and as the sponsor of flash-activation perks (`src/engine/flash-activations.ts:33-34`).
- **No organizer- or vendor-funded campaigns.** There is no funder type. Budgets, the ledger and reports are all keyed by `sponsorName` (`server/ledger.ts`, `server/campaign-reports.ts:35`).
- **Reports speak beer-sponsor economics.** `computeWaveEconomics` (`src/engine/economics.ts`) reports return on spend against bar sales. That fits a beer brand, not a bank buying branded moments or an organizer earning a share of sales.
- **Fans see the sponsor name, not a message.** The voucher shows `sponsorName` (`src/features/attendee/VoucherPassTab.tsx:117`, `QueueListTab.tsx:218`, `VenueBottomSheet.tsx:475`). There is no "X shortened your wait" line.
- **No 18+ check on alcohol vouchers.** The only age gate is 16+ for zone sharing (`server/store.ts:2336`). The Ursus seed's "18+" is a note (`nibiru-venues.ts:276`), and an ops alert mentions it in text (`OpsDashboard.tsx:90`).

## Plan

Smallest complete steps, in order. Each step leaves the demo working. `server/store.ts` and `src/engine/types.ts` have single owners per `AGENTS.md`, so route those edits through them.

1. **Add a funder type.**
   - Add `funderKind: 'category' | 'brand' | 'organizer'` to `SponsorSeed` (`nibiru-venues.ts:250`). Existing beer, energy and food sponsors become `category`; BT Pay becomes `brand`.
   - Add one organizer seed, "Festival", with a budget and no media fee.
   - Test: existing auction results are unchanged when only category sponsors bid.
2. **Let brand sponsors and the organizer fund vouchers.**
   - In `runSponsorAuction`, a `brand` sponsor bids on every target venue with a flat relevance, instead of being skipped.
   - The organizer becomes the fallback payer instead of `'Ursus'` (the four places listed above).
   - Lidl stays excluded, because free water is never tied to a purchase.
   - Tests: a brand sponsor wins when its bid is higher, and the organizer wins when no sponsor has budget left.
3. **Check 18+ before handing out an alcohol voucher.**
   - Mark venues or campaigns that sell alcohol.
   - At claim time, reject a fan without an 18+ age band, reusing the age-band check behind the existing 16+ gate (`server/store.ts:2336`).
   - Test: a 16–17 fan can't claim a bar voucher but can still see free directions.
4. **Show the right message to the fan.**
   - `brand`: "Coadă scurtată de {sponsor}".
   - `organizer`: "Ofertă de la festival".
   - `category`: the current wording.
   - Files: `VoucherPassTab.tsx`, `QueueListTab.tsx`, `VenueBottomSheet.tsx`.
5. **Report in each funder's terms.** Reuse the existing group test, the ledger and frozen report versions.
   - `organizer`: incremental sales from the group test × an assumed commission rate − discount cost, labelled as an estimate.
   - `brand`: cost per scan and number of branded moments. No sales-based return.
   - `category`: as today.
   - Files: `src/engine/sponsor-report.ts`, `server/campaign-reports.ts`, `src/features/ops/SponsorRoiPanel.tsx`.
6. **Pilot terms as configuration, not code:** a fixed fee plus per-scan payment, with the group-test result as the success measure, set per seed.
7. **Update `/progress`** (`src/features/progress/progress-data.ts`) for the voucher, sponsor report and any new feature entries, as `AGENTS.md` describes.

**Open questions before building:**
- What commission do Romanian festivals take from vendors? Step 5 needs a real figure, or a clearly labelled assumption.
- Would an organizer fund discounts at all, or prefer free directions only?
- Legal check on alcohol discounts at events in Romania. Is 18+ enough?

## Sources

### Sponsor funding

- [atVenu – Promotions & Discounts](https://atvenu.com/promos-discounts)
- [atVenu – How festivals turn fan moments into measurable sponsor ROI](https://www.atvenu.com/post/promotions-discounts-how-festivals-turn-fan-moments-into-measurable-sponsor-roi)
- [atVenu – Festival POS and payments](https://info.atvenu.com/festivals)
- [atVenu – Promotions that pay off](https://www.atvenu.com/post/promotions-that-pay-off-how-events-are-integrating-sponsors-and-making-more-money)
- [Ticket Fairy – Measurement frameworks festival sponsors believe in](https://www.ticketfairy.com/blog/measurement-frameworks-festival-sponsors-believe-in)
- [Ticket Fairy – Proving sponsor ROI in 2026](https://www.ticketfairy.com/blog/proving-sponsor-roi-in-2026-tech-tools-to-deliver-value-and-secure-partnerships)
- [Sponsorship Collective – Measuring festival sponsorships](https://sponsorshipcollective.com/how-to-measure-the-success-of-your-festival-sponsorships/)
- [Snapbar – Festival brand activations](https://snapbar.com/blog/festival-brand-activations)
- [Modern Retail – Brands planning festival activations (2024)](https://www.modernretail.co/marketing/how-brands-are-planning-for-festival-season-with-coachella-and-stagecoach-activations/)
- [Umbrex – Redemption rate analysis](https://umbrex.com/resources/company-analysis/marketing/redemption-rate-analysis/)
- [Clarkston Consulting – Coupon ROI](https://clarkstonconsulting.com/insights/drive-roi-on-coupons-in-a-digital-world/)
- [Snipp – Digital coupons for CPG](https://snipp.com/blog/digital-coupons-measurable-growth-cpg)
- [Wall-Street.ro – Madrí, official beer of Untold](https://www.wall-street.ro/articol/lifestyle/madri-excepcional-este-si-anul-acesta-berea-oficiala-untold.html)
- [Newsweek.ro – Bergenbier and Untold partnership](https://newsweek.ro/timp-liber/bergenbier-sa-incheie-un-parteneriat-pe-termen-lung-cu-festivalul-untold)
- [BeInCrypto – Bitget partners with Untold](https://beincrypto.com/bitget-partners-with-untold-festival-where-web3-takes-the-main-stage)
- [National Law Review – Sponsorship agreements and pouring rights](https://natlawreview.com/article/contracts-corner-sponsorship-agreements)
- [Ticket Fairy – Category exclusivity in festival sponsorship](https://www.ticketfairy.com/blog/category-exclusivity-without-handcuffs-precision-in-festival-sponsorship-deals)
- [Legea 148/2000 privind publicitatea (ANPC)](https://anpc.ro/download/384/brichete/60639/legea-nr-148-2000-privind-publicitatea-28.pdf)

### Queues and lost sales (from the earlier research)

- Lu, Musalem, Olivares, Schilkrut, "Measuring the Effect of Queues on Customer Purchases", *Management Science* 59(8), 2013: [IDEAS/RePEc](https://ideas.repec.org/a/inm/ormnsc/v59y2013i8p1743-1763.html). Observed deli data; queues of 15+ cut purchases by about 10%.
- Allon, Federgruen, Pierson, *M&SOM* 13(4), 2011: [Kellogg Insight summary](https://insight.kellogg.northwestern.edu/article/how_much_is_your_customers_time_worth). Drive-thru wait time valued at ≥ $0.04 per second.
- Ülkü, Hydock, Cui, *Management Science* 66(3), 2020: [SSRN](https://papers.ssrn.com/abstract=3007786). People who stay in long queues tend to buy more.
- Oracle Food & Beverage, 2019 fan survey: [PR Newswire](https://www.prnewswire.com/news-releases/survey-sports-fans-call-foul-on-long-concession-wait-times-at-stadiums-300840340.html). Company survey.
- Oracle and Turnkey Intelligence, 2016 fan survey: [PR Newswire](https://prnewswire.com/news-releases/oracle-cloud-solves-undiscovered-stadium-revenue-growth-as-sports-fans-desire-mobile-food--beverage-ordering-300297035.html). Company survey; over 40% abandoned a concession queue.
- Barclaycard, 2010 "two minute limit" survey: [press-release mirror](https://press-news.org/695-barclaycard-reveals-two-minute-limit-for-britain-s-impatient-shoppers.html). Stated preference. It does **not** support the "36% at 9 minutes" curve in `src/engine/economics.ts`.
- Box Technologies and Intel, 2015 survey (the source of the 9-minute figure): [EuroShop](https://www.euroshop-tradefair.com/en/Home/Archive/86_percent_of_shoppers_avoid_a_store_with_long_queues)
