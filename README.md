# png-squeeze-01 entry — lossless PNG re-encoder for screenshots (v2)

Re-encodes each 1280×720 RGBA screenshot losslessly, in as few bytes as
possible. One run answers all 8 instances in `/input/<id>/image.png` and
writes `/output/<id>/image.png`.

## How it works (`main.ts`, Node 22, built-ins only)

1. **Decode** the stored RGBA PNG with a small self-contained decoder
   (signature, IHDR/PLTE/tRNS/IDAT/IEND, all five PNG filters).
2. **Colour reduction** — pick the cheapest exact form per image:
   palette (colour type 3, entries ordered by count, luminance, or first
   seen) when the image has at most 256 colours; grey (type 0) or
   grey+alpha (type 4) when every pixel is grey; RGB (type 2) when opaque;
   RGBA (type 6) otherwise; a tRNS key instead of an alpha channel when
   there is a single fully-transparent value no opaque pixel uses.
3. **Filter choice** — for every form, try the fixed filters 0–4, the
   minimum-sum heuristic, and the fewest-distinct-pairs heuristic, scored
   by zlib level 6. Then, for the winning form, a level-9 per-row trial
   (`brute9`): each row's filter is the one whose level-9 zlib stream
   after the previous 32 KiB is smallest. It runs only when the screen
   winner is not a fixed filter 0 and the form is not a palette — on
   flat images and filter-0 winners it loses — and the choice between
   the screen winner and the level-9 trial is made by a two-deflate
   mini final, because the level-6 screen score can mis-rank them.
4. **Deflate** — the winner is encoded with the smallest of a fixed
   spread of zlib level-9 settings and forced block splits: plain
   level 9 (default and filtered strategies) plus a new block every
   300 / 240 / 210 / 120 / 105 / 90 / 60 / 36 rows, the filtered
   strategy every 120 rows, and `Z_BLOCK` splits every 90 / 60 rows
   (`Z_BLOCK` ends a block without the empty-stored-block marker that
   `Z_SYNC_FLUSH` emits, so it is a few bytes cheaper per split).
   The filtered strategy plus splits wins big on rich RGB images
   (about 2,300 bytes on one practice instance).

## Determinism

No clock, no randomness, no environment reads, no network. The search is
budgeted by work (a fixed set of candidates and flush points), never by
elapsed time, so two runs on the same set produce byte-identical output.

## Local practice result (v2-safe: trimmed final deflate spread)

Practice set, kit `grade-local` (`node cli/makefun.mjs grade-local
--kit . --bot <repo> --driver process`):

- Score **712,551 / 1,000,000** (v2 full: 713,228; v1: 710,797;
  baseline fixed-paeth: 420,399)
- Per instance: i001 725,014 · i002 713,276 · i003 686,637 · i004 697,754 ·
  i005 748,107 · i006 698,068 · i007 706,527 · i008 725,025 (points ×1,000)
- Total output bytes **551,457** vs v2 551,299 (+158), vs v1 554,399 (−2,942)
- Runtime **~18 s for 8 images on this VM (limit 60 s)**, 8/8 passed,
  deterministic (two direct runs byte-identical; grade-local's two
  executions reproduce byte for byte)

Trim vs v2: the final deflate spread was cut from 13 candidates to 6
(plain level-9 DEF + FIL, and forced-block splits 105/DEF/SYNC,
120/FIL/SYNC, 90/DEF/BLOCK, 60/DEF/BLOCK). Measured per-candidate sizes
show the 13 candidates cluster within ~12–44 bytes of each other on 7 of
8 instances (only 120/FIL on rich i006 is a big outlier, −4,523 bytes,
and it is kept), so the trim costs only 158 bytes total while cutting
runtime from ~27 s to ~18 s. Dropping the `brute9` level-9 filter trial
was tried and REJECTED: it costs 4,240 bytes on grey i004 alone
(−3,197 score, below v1) because the final spread amplifies the better
filtered data far beyond the mini-final's 169-byte estimate.

## What was tried and dropped

- Palette re-orderings (luminance, RGB-lexicographic, Morton, adjacency
  greedy): no win over count order; dropped.
- Entropy-based per-row filter choice (two-pass histogram): always worse
  than the existing heuristics; dropped.
- A hand-written DEFLATE encoder (lazy matching with a bit-cost model,
  iterative Huffman refinement, block splitting by exact token cost):
  it beats zlib on one practice instance (grey, −1,091 bytes at very
  long hash chains) but is 3–31% worse overall at the chain limits fast
  enough for the 60 s budget, and a full optimal-parse (DP) version is
  far too slow in JS — so it was not integrated. Reference numbers:
  zopfli (1 iteration) is 6–13% smaller than the best zlib on the same
  filtered data, so a better DEFLATE parse still has headroom, but it
  needs a faster implementation than a JS lazy matcher to be usable here.

## Files

- `main.ts` — the whole entry (single file, Node built-ins only)
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the account's wallet
