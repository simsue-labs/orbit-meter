#!/usr/bin/env python3
"""Assemble the Orbit Meter demo video (W4): stills + English voiceover + captions."""
import os, subprocess, urllib.parse, urllib.request, time, json, sys, hashlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "build")
os.makedirs(OUT, exist_ok=True)

SANS = "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"

SEGS = [
    ("01_title.png", "title",
     "Orbit Meter. Pay-per-call data for agents, settled on Stellar.",
     "Orbit Meter — pay-per-call data for agents, on Stellar"),
    ("02_problem.png", "card",
     "An agent that calls an API a thousand times does not want a subscription, an invoice, or a human. So it asks. The meter answers four oh two, with a price and a twenty-eight byte memo.",
     "An agent does not want an invoice — it asks; the meter answers 402"),
    ("02b_whopays.png", "card",
     "Who pays: the API seller, who would otherwise build accounts, invoices and a billing pipeline for calls that cost a fraction of a cent. The meter is the whole billing system.",
     "The meter is the billing system: 402, a quote, a verified receipt"),
    ("03_402.png", "card",
     "The buyer pays on Stellar carrying that memo. A payment for one resource cannot be spent on another, and cannot be spent twice. Underpay it, and it is refused.",
     "A payment for one resource cannot buy another, or be spent twice"),
    ("04_finality.png", "card",
     "The meter reads Horizon before it serves anything. If the ledger has not closed yet, it refuses. When it has, the data is real market data: its source, its time, and whether the feed went stale.",
     "Horizon is read first: no closed ledger, no data"),
    ("dash.png", "shot",
     "Every paid call leaves a receipt. This dashboard is built from nothing but those receipts, and npm run audit re-checks every row against the chain.",
     "The dashboard is built from receipts, rechecked against the chain"),
    ("network.png", "shot",
     "The receipt book is a Soroban contract that emits one event per sale. The network tracker indexes every merchant's events, so the numbers are not a vendor's dashboard.",
     "The receipt book is a contract; the tracker reads events only"),
    ("tx.png", "shot",
     "Here is one of today's payments on the public explorer, ledger six million one hundred eighty thousand three hundred and sixteen.",
     "Today's payment, on the public explorer (ledger 6,180,316)"),
    ("07_shop.png", "card",
     "A shop can be one HTML file. No backend, no build step, no secret it could keep. It asks the facilitator for a quote over CORS, the buyer pays from any wallet, and the page settles exactly once.",
     "A shop in one HTML file: CORS quote, wallet payment, one settle"),
    ("08_tests.png", "card",
     "One hundred and three offline tests, continuous integration on Node twenty and twenty-two, plus a Rust contract job. Everything in this video ran on testnet.",
     "103 offline tests · CI on Node 20/22 + a Rust contract job"),
    ("09_howtorun.png", "card",
     "To run it yourself: npm ci, npm test, npm run demo. No keys, no funds, no account to sign into. The demo makes its own accounts from the testnet faucet and prints the hashes.",
     "npm ci · npm test · npm run demo — no keys, no funds"),
    ("10_close.png", "title",
     "Orbit Meter. The receipt is the payment.",
     "github.com/simsue-labs/orbit-meter"),
]


def run(args, **kw):
    p = subprocess.run(args, capture_output=True, text=True, **kw)
    if p.returncode != 0:
        sys.stderr.write(p.stderr[-2000:])
        raise SystemExit(f"command failed: {' '.join(args)[:200]}")
    return p.stdout


def tts(text, path):
    chunks, cur = [], ""
    for word in text.split():
        if len(cur) + len(word) + 1 > 180:
            chunks.append(cur); cur = word
        else:
            cur = (cur + " " + word).strip()
    if cur:
        chunks.append(cur)
    parts = []
    for i, c in enumerate(chunks):
        url = ("https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q="
               + urllib.parse.quote(c))
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        raw = urllib.request.urlopen(req, timeout=30).read()
        p = os.path.join(OUT, f"chunk_{os.path.basename(path)}_{i}.mp3")
        open(p, "wb").write(raw)
        parts.append(p)
        time.sleep(0.7)
    lst = os.path.join(OUT, f"list_{os.path.basename(path)}.txt")
    with open(lst, "w") as fh:
        for p in parts:
            fh.write(f"file '{p}'\n")
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0",
         "-i", lst, "-c:a", "libmp3lame", "-q:a", "4", path])


def duration(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
               "-of", "json", path])
    return float(json.loads(out)["format"]["duration"])


def video_filter(kind, caption, dur):
    cap = caption.replace("'", "\u2019").replace(":", r"\:")
    if kind == "shot":
        base = "scale=1600:-2,pad=1600:900:(ow-iw)/2:(oh-ih)/2:color=0x0b1220"
    else:
        base = ("scale=1600:-2,pad=1600:900:(ow-iw)/2:(oh-ih)/2:color=0x0b1220")
    dt = (f"drawtext=fontfile={SANS}:text='{cap}':fontcolor=white:fontsize=30:"
          f"box=1:boxcolor=0x000000@0.55:boxborderw=14:x=(w-text_w)/2:y=h-96")
    return (f"{base},fade=t=in:st=0:d=0.35,fade=t=out:st={max(dur-0.35,0):.2f}:d=0.35,{dt}")


segs_meta = []
for i, (img, kind, narr, cap) in enumerate(SEGS, start=1):
    img_path = os.path.join(HERE, img)
    if not os.path.exists(img_path):
        raise SystemExit(f"missing {img_path}")
    npath = os.path.join(OUT, "narr_" + hashlib.sha1(narr.encode()).hexdigest()[:10] + ".mp3")
    if not os.path.exists(npath):
        tts(narr, npath)
    nd = duration(npath)
    dur = round(nd + 0.9, 2)
    if dur < 4.5:
        dur = 4.5
    seg_mp4 = os.path.join(OUT, f"seg_{i:02d}.mp4")
    vf = video_filter(kind, cap, dur)
    run(["ffmpeg", "-y", "-loglevel", "error", "-loop", "1", "-i", img_path,
         "-i", npath,
         "-filter_complex",
         f"[0:v]{vf}[v];[1:a]adelay=350|350,apad[a]",
         "-map", "[v]", "-map", "[a]", "-t", f"{dur}",
         "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "medium",
         "-crf", "20", "-c:a", "aac", "-b:a", "160k", "-ar", "44100", "-ac", "2",
         seg_mp4])
    segs_meta.append((seg_mp4, dur))
    print(f"{i:02d} {img} dur={dur:.2f}s narr={nd:.2f}s")

lst = os.path.join(OUT, "concat.txt")
with open(lst, "w") as fh:
    for p, _ in segs_meta:
        fh.write(f"file '{p}'\n")
final = os.path.join(HERE, "orbit-meter-demo-w4.mp4")
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
     "-c", "copy", "-movflags", "+faststart", final])
print("TOTAL", duration(final), "s ->", final)
