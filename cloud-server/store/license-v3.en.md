<!-- Borrador v3 del 24-dic-2026: IVA, PayPal y entrega inmediata. Sin conectar: hoy se firma license-v2.en.md. Al conectarlo sustituye a la v2, no convive con ella. -->
<!-- El texto del contrato es lo que está entre INICIO y FIN. Debajo están los valores de cada licencia. -->

<!-- INICIO -->
# Beat License Agreement: {{license_name}} ({{exclusivity}})

Agreement no. {{order_id}} · Effective Date: {{date}} · Terms {{version}}

| | |
|---|---|
| **Licensor** (the producer and seller) | {{seller_name}} (@{{seller_handle}}), {{seller_country}} |
| **Licensee** (the buyer) | {{buyer_name}} |
| **Beat** | {{beat_title}} |
| **Files** | {{files}} |
| **Samples** | {{samples}} |
| **Price** | {{price}}, paid once, plus VAT where it applies |

This agreement is between the Licensor and the Licensee. BeatGaler provides the software used to make it. BeatGaler is not the Licensor and is not a party. Where the buyer's country charges VAT on this purchase, BeatGaler collects it and pays it to the tax authority.

## 1. What the Licensee may do

The Licensor grants the Licensee {{exclusivity_lower}}, worldwide license to use the Beat to make {{song_count}} by adding vocals, lyrics or other original material (the "New Song"), and to release, sell, stream, perform and promote the New Song within the limits in section 2. Edits of the same song, such as a clean or radio version, count as the same New Song.

The Licensee may let distributors, labels, stores and platforms do these things for the New Song. The Licensee may not otherwise transfer this license{{transfer_exception}}.

{{exclusive_clause}}{{samples_notice}}

## 2. Limits

{{limits}}

The limits are totals for the whole term, across all services. For this agreement:

- **Audio stream:** a play on a music service that pays for it. Plays on internet radio count here.
- **Paid sale or download:** each paid download and each physical copy sold. Free downloads do not count.
- **Music video:** a video made to promote the New Song. Lyric videos count. Short clips on services like TikTok, Reels or Shorts do not count.
- **Monetized video stream:** a view, including of a short clip, that earns the Licensee money.
- **Radio station:** each AM, FM or satellite station that plays the New Song.
- **Paid performance:** a live show with a ticket price or a fee for the artist.

The Licensee keeps track of these totals and shows the reports of their distributor if the Licensor reasonably asks.

**When a limit is reached,** the Licensee has 30 days to get a higher license or stop the use that is over the limit. {{upgrade_note}}

## 3. Term

{{term_clause}} When the term ends, the Licensee must renew the license or remove the New Song from sale and streaming within 30 days. Copies already sold are not affected.

## 4. What the Licensee may not do

- Sell, share, license or release the Beat, its stems or any sound from it on its own, or with only minor changes.
- Use the Beat or its sounds to make sample packs, loops, kits or other beats, or to train AI models.
- Claim to have made the Beat.
- {{sync_clause}}

## 5. Ownership and recording income

The Licensor keeps all rights in the Beat, both the composition and the recording. This is a license, not a sale of the Beat or its copyright. The Licensee owns what they add and the recording of the New Song, but not the Beat inside it.

The Licensee keeps all the income from the recording of the New Song. The Licensor does not take a share of it.

## 6. Songwriting

The Licensor and the Licensee's side are co-writers of the New Song. The Licensor has {{writer_share}}% of the songwriting, and of the publishing that goes with it. The Licensee's side has the rest and shares it among its own writers.

Each side registers and collects its own share, through its own collecting society or publisher. The price of this license does not replace those royalties. Where the law makes the person who releases a recording pay songwriters directly, for example for downloads or physical copies, the Licensee pays the Licensor's share at the legal rate.

## 7. Credit

The Licensee must credit "Prod. by @{{seller_handle}}" wherever credits can be shown, including the song's metadata. If the credit is missing, the Licensee has 14 days after notice to add it.

## 8. Content ID

{{content_id}}{{samples_content_id}}

## 9. The Licensor's promises

The Licensor promises that:

- {{rights_promise}}
- {{samples_promise}}
- nobody else has an exclusive license to the Beat on the Effective Date.{{samples_clause}}

If someone claims rights in the Beat, each side tells the other promptly. {{claim_clause}}

## 10. Refunds

Because the files are delivered right away, the sale is final. The Licensor gives a full refund if:

- the files are missing, damaged or not what was described, and this is not fixed within 7 days after notice;
- a promise in section 9 was not true and the Licensee cannot use the Beat as agreed; or
- the law gives the Licensee a refund.

If the Licensee is a consumer in the European Union or the United Kingdom, they asked for the files right away and accepted that they lose the 14-day right to cancel once the files are delivered. That does not affect their rights if the files are missing, damaged or not as described.

When the full price is refunded, the VAT is returned too. If the payment is refunded or reversed, this license ends. The Licensee must then delete the files and remove the New Song within 14 days.

## 11. If someone breaks this agreement

The other side gives written notice, by email if there is an address for it, or through BeatGaler. If the problem can be fixed and is not fixed within 14 days, the other side may end this license. The Licensee must then stop using the Beat and remove the New Song. Selling or registering the Beat itself as in section 4 or 8 allows the Licensor to end the license immediately.

## 12. Responsibility

Each side pays for the direct loss it causes by breaking this agreement. Neither side pays for indirect losses, such as expected profits. The total each side can owe is limited to the higher of US$1,000 or ten times the price. That cap does not cover fraud, breaches made on purpose, use beyond the limits of this license, or anything the law does not allow to be limited.

## 13. Law and disputes

The law of the place where the Licensor lives or has their business on the Effective Date applies. In a country with states or provinces, that includes the law of the state or province. Consumer rules that protect the Licensee where they live still apply.

The two sides first try to solve any dispute directly for 30 days. After that, a claim is made in the courts of the place where the side being claimed against lives or has their business. Either side may ask any competent court for urgent measures against copyright infringement.

## 14. General

- Each side is at least 18 and able to make this contract.
- This license stays valid if either side closes their BeatGaler account or if BeatGaler closes.
- The Licensor signs with their legal name by offering this license for sale. The Licensee signs with their legal name by accepting it before paying. Both accept electronic signatures and records.
- If a part of this agreement is not valid, the rest still applies.
- This is the full agreement about the Beat. Changes must be in writing and accepted by both sides.

**Signed electronically**
Licensor: {{seller_name}}, {{seller_signed_at}}
Licensee: {{buyer_name}}, {{buyer_signed_at}}
<!-- FIN -->

---

## Values for each license

`limits`, `files`, `writer_share` (50) and `territory` come from the table already approved (design §8.4). They are not repeated by hand.

| Field | Basic, Premium, Trackout, Unlimited | Exclusive |
|---|---|---|
| `exclusivity` / `exclusivity_lower` | Non-exclusive license / a non-exclusive | Exclusive license / an exclusive |
| `song_count` | one new song | one or more new songs |
| `transfer_exception` | *(empty)* | , except together with the New Song and with all the duties in this agreement |
| `sync_clause` | Use the New Song in films, series, games, ads or other people's videos. Music videos are allowed within section 2. | Use the Beat in films, series, games or ads without the New Song. |

### `exclusive_clause`

**Non-exclusive:**
> The Licensor may keep selling licenses of the Beat to others, including an exclusive one. If the Licensor sells an exclusive license later, this license stays valid until its own term or limits end, but it cannot be renewed or upgraded.

**Exclusive:**
> From the Effective Date, the Licensor will not license, release or sell the Beat to anyone else, or use it in a new song. **Licenses sold before the Effective Date stay valid until their own term or limits end, and the Licensor will not renew or upgrade them.** On the Effective Date, {{prior_licenses}} earlier licenses of the Beat sold through BeatGaler are active. The Licensor may also have sold licenses elsewhere, and lists them within 5 business days if the Licensee asks. The Licensor may keep the Beat on their profile, marked as sold, as part of their portfolio.

### `upgrade_note`

**Non-exclusive:** If the Licensor has sold an exclusive license to someone else, a higher license is no longer available and the Licensee must stop that use.

**Exclusive:** *(empty: there are no limits)*. In the Exclusive license, `limits` says that there are no limits of quantity, and the rest of section 2 is left out.

### `term_clause`

| Case | Text |
|---|---|
| Non-exclusive | This license lasts 10 years from the Effective Date. |
| Exclusive, Licensor outside Mexico | This license lasts as long as copyright in the Beat lasts. If the law that applies only allows a shorter time, it lasts the longest time that law allows. |
| Exclusive, Licensor in Mexico | This license lasts 15 years from the Effective Date. |

The short summary shown before buying must say the same: "10 years", "As long as copyright lasts" or "15 years". It must not say "perpetual".

### `content_id`

| License | Text |
|---|---|
| Basic | The Licensee may not register the Beat or the New Song in YouTube Content ID or any similar system, and may not earn money from videos of the New Song. |
| Premium, Trackout, Unlimited | The Licensee may not register the Beat or the New Song in YouTube Content ID or any similar system. The Licensee may earn money from videos of the New Song within the limits in section 2. If the Licensor's own Content ID claims one of those videos, the Licensor releases the claim within 5 business days after notice. |
| Exclusive | The Licensee may register the New Song in YouTube Content ID or a similar system if the rules of that system allow it. The Beat on its own may not be registered. Earlier licensees may be using the same Beat legally: the Licensee releases any claim against them within 5 business days after notice. The Licensor removes the Beat from any such system within 5 business days after the Effective Date. |

### Samples

The producer says, beat by beat, whether it contains samples that are not cleared yet. The store and the order only say "Contains uncleared samples": the explanation is here.

| Field | No uncleared samples | Declared |
|---|---|---|
| `samples` | None that need to be cleared | Contains uncleared samples. See section 9 |
| `rights_promise` | they made the Beat or have all the rights needed to grant this license; | they made everything in the Beat except the uncleared samples, or have all the rights needed to license it; |
| `samples_promise` | the Beat contains no recording or composition by someone else without permission. Royalty-free sounds used under their own license are allowed. Selling the Beat without saying that it has a sample that is not cleared breaks this promise; | they told the Licensee before the purchase that the Beat contains uncleared samples. If the Licensee asks which ones, the Licensor says everything they know about them within 5 business days; |
| `claim_clause` | If the claim is valid, section 10 applies. | If the claim is valid and is not about the uncleared samples, section 10 applies. |

`samples_notice`, `samples_content_id` and `samples_clause` are empty when no samples are declared. When they are:

**`samples_notice`:**
> **The Beat contains uncleared samples. The Licensee must clear them before releasing the New Song. Section 9 explains it, and it applies before everything else in this agreement.**

**`samples_content_id`:**
> **Until the samples are cleared, the Licensee may not register the New Song in any of these systems or earn money from videos of it.**

**`samples_clause`:**
> **Uncleared samples.** The Beat uses parts of recordings or songs that belong to other people who have not given permission yet. This license covers only what belongs to the Licensor. It gives no rights in the samples, and the Licensor does not promise that their owners will give permission or at what price.

> Before releasing, selling or streaming the New Song, or using it in any other way to earn money, the Licensee must get written permission from the owners of each sample, for both the recording and the composition, or take the samples out. The Licensee pays for that permission. If the Licensee uses the New Song without it, the Licensee answers for it, not the Licensor. Not getting permission is not a reason for a refund, unless the law says so.
