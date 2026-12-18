# Task 3: incremental picture evidence

## Local synthetic cache

The fixture uses three 10-frame scenes. The compiler capture callback reads a
shared indirect import, a declared JSON resource and a font for two providers;
only the first imports the prop. Cache receipts and verification are real;
bundling and media generation are substituted. The test compares plan counts
with actual range materialization. Each edit starts from verified entries.

| Case                                   | Generated frames | Reused frames |
| -------------------------------------- | ---------------: | ------------: |
| Empty cache                            |               30 |             0 |
| Warm cache                             |                0 |            30 |
| Local prop                             |               10 |            20 |
| Shared helper, resource or font (each) |               20 |            10 |
| Corrupt outro                          |               10 |            20 |
| Music gain, independent visuals        |                0 |            30 |
| Music gain, middle scene driven by mix |               10 |            20 |

## Outstanding scheduled evidence

- **Decoded correctness, not run locally:** `tests/integration/picture-cache.native.spec.ts`
  compares cached and clean renders after dialogue insertion, shortening an SVG
  prop and replacing the outro. For identical software settings on one host the
  tolerance is zero: identical decoded YUV420p bytes and audio sample arrays.
  Existing shifted-clock, corruption and saved-packet checks remain in place.
- **Performance, not measured locally:** run the [revision driver](CLI.md#revision-benchmarks)
  on the generated project. Capture the baseline and each of `insertDialogue`,
  `shortenProp`, `replaceOutro` with the same backend and encoder. Record
  cold/warm generated and reused frames separately from median seconds to a
  playable bounded review and full export. Synthetic counts above are not
  timings or evidence of decoded media equivalence.
