# png-squeeze-01 entry — lossless PNG re-encoder for screenshots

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
   by zlib level 6; then brute-force refine the winning form (per row,
   the filter whose zlib level-4 stream after the previous 32 KiB is
   smallest).
4. **Deflate** — the winner is encoded at the smallest of: zlib levels 6
   and 9 (default strategy), level 9 with the filtered strategy, level 9
   with the RLE strategy, and level 9 / level 6 with a forced new deflate
   block every 180 / 120 / 90 / 60 / 45 rows (`Z_SYNC_FLUSH`, dictionary
   kept, so each block gets its own Huffman table adapted to that screen
   region).

## Determinism

No clock, no randomness, no environment reads, no network. The search is
budgeted by work (a fixed set of candidates and flush points), never by
elapsed time, so two runs on the same set produce byte-identical output.

## Local practice result

Practice set, kit scorer (`program/scorer/score.ts`):

- Score **710,797 / 1,000,000** (baseline fixed-paeth: 420,399)
- Per instance: i001 724, i002 713, i003 684, i004 697, i005 748,
  i006 690, i007 706, i008 724 (points ×1,000)
- Total output bytes **554,399** vs baseline 700,151, vs scale 584,079
- Runtime ~17.6 s for 8 images on this VM (limit 60 s), 8/8 passed

## Files

- `main.ts` — the whole entry (single file, Node built-ins only)
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the account's wallet
