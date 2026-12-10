# Demo video (W4)

`orbit-meter-demo-w4.mp4` — 2:00, 1600×900, English voiceover, burned-in captions.
It walks: the 402 quote → the payment carrying the memo → the refusals (replay, memo
mismatch, underpayment) → finality (data only after 2 ledgers) → the dashboard →
the network tracker built from contract events → one payment on the public explorer →
the one-file static shop over CORS → 103 tests (104 as of 2026-12-11 03:15; the video was recorded just before the quote-expiry test was added).

Nothing in it is a mock: the terminal frames are the transcript of the 2026-12-11 02:53 KST
run (`STATS 15 paid calls, $2.5500`), and the three screenshots are the published pages
(`simsue-labs.github.io/orbit-meter/`, `/network.html`) and the StellarExpert page for that
run's XLM payment (`ffe99c36…`, ledger 6180316).

## Rebuild

```bash
python3 make_cards.py      # title/problem/terminal/test/shop stills (PIL)
python3 build_video.py     # narration (Google TTS) + stills + captions -> orbit-meter-demo-w4.mp4
```

`build_video.py` fetches the voiceover per segment and sizes each segment to its narration,
so editing the `SEGS` list (image, kind, narration, caption) and re-running regenerates the
whole video. The screenshots (`dash.png`, `network.png`, `tx.png`) are captured by hand from
the public pages; replace them after a new published snapshot.

Needs: `ffmpeg`/`ffprobe`, `python3` with Pillow, network access for the TTS endpoint.
