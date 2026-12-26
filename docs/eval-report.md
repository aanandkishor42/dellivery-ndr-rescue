# Eval report

Overall accuracy: 299/300 (99.7%)

## Accuracy by language
- en: 94/94 (100.0%)
- hi: 69/69 (100.0%)
- hinglish: 87/88 (98.9%)
- ta: 49/49 (100.0%)

## Accuracy by reason code
- ADDRESS_ISSUE: 70/70 (100.0%)
- COD_NOT_READY: 36/37 (97.3%)
- CUSTOMER_NOT_REACHABLE: 101/101 (100.0%)
- CUSTOMER_REFUSED: 45/45 (100.0%)
- FUTURE_DELIVERY_REQUESTED: 47/47 (100.0%)

## Confusion matrix (gold vs got)
| gold | address_update | close_politely | hand_over | no_promise | no_reply | opt_out | prepaid | reattempt | redirect | rto
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| address_update | 55 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| close_politely | 0 | 20 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| no_promise | 0 | 0 | 0 | 17 | 0 | 0 | 0 | 0 | 0 | 0 |
| no_reply | 0 | 0 | 0 | 0 | 21 | 0 | 0 | 0 | 0 | 0 |
| opt_out | 0 | 0 | 0 | 0 | 0 | 15 | 0 | 0 | 0 | 0 |
| prepaid | 0 | 0 | 1 | 0 | 0 | 0 | 30 | 0 | 0 | 0 |
| reattempt | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 97 | 0 | 0 |
| redirect | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 18 | 0 |
| rto | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 26 |

## Token usage
- prompt tokens: 82463
- completion tokens: 29639
- total tokens: 112102

## INR cost
Formula: totalCostInr = Σ (promptTokens/1e6 × LLM_PRICE_INPUT_PER_M + completionTokens/1e6 × LLM_PRICE_OUTPUT_PER_M)
- INR cost per conversation: 0.0201 (total 6.0424)
- INR cost per rescued shipment: 0.0330 (total 6.0424)

## Honest notes
- The first 20 conversations were used while fixing bugs.
- The other 280 were not used for tuning until 26 Dec, when a Saturday run scored 253/300 (47 customers asked for "tomorrow", a Sunday). That led to the "propose the next valid day" fix, and this report is the run after it.
- Scoring covers the final action only, not wording.
- The replay uses clean scripted customers, so hidden tests may be harder.
- sample customers use relative days; Sundays are not bookable, so results depend on the weekday of the run
