#!/usr/bin/env python3
"""A short addendum to the 2:28 walkthrough: the price is on chain first.

The main video was recorded before contract v3 existed. This one is four scenes and
about forty seconds, built entirely from the real output of the runs it shows
(`npm run quote:anchor`, `npm run quotes --all`) — terminal cards, English
voiceover, captions, the same pipeline as demo/build_video.py.
"""
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "build_addendum")
os.makedirs(OUT, exist_ok=True)

W, H = 1600, 900
BG, FG, DIM, ACC, OK, WARN = (11, 18, 32), (232, 238, 248), (140, 156, 180), (96, 165, 250), (74, 222, 128), (251, 191, 36)
SANS = "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"
SANSB = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
MONO = "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"

font = lambda p, s: ImageFont.truetype(p, s)


def canvas():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    for x in range(0, W, 40):
        d.line([(x, 0), (x, H)], fill=(14, 22, 38))
    for y in range(0, H, 40):
        d.line([(0, y), (W, y)], fill=(14, 22, 38))
    return img, d


def center(d, y, text, fnt, fill=FG):
    w = d.textlength(text, font=fnt)
    d.text(((W - w) / 2, y), text, font=fnt, fill=fill)


def title_card(path, title, sub, tag):
    img, d = canvas()
    center(d, 290, title, font(SANSB, 72))
    center(d, 400, sub, font(SANS, 38), ACC)
    center(d, 520, tag, font(MONO, 28), DIM)
    img.save(path)


def terminal_card(path, lines, heading):
    img, d = canvas()
    d.text((80, 70), heading, font=font(SANSB, 30), fill=ACC)
    y = 140
    for text, colour in lines:
        d.text((80, y), text, font=font(MONO, 26), fill=colour)
        y += 44
    img.save(path)


def run(args):
    p = subprocess.run(args, capture_output=True, text=True)
    if p.returncode != 0:
        sys.stderr.write(p.stderr[-1500:])
        raise SystemExit(f"failed: {' '.join(args)[:160]}")
    return p.stdout


def tts(text, path):
    chunks, cur = [], ""
    for word in text.split():
        if len(cur) + len(word) + 1 > 180:
            chunks.append(cur)
            cur = word
        else:
            cur = (cur + " " + word).strip()
    if cur:
        chunks.append(cur)
    parts = []
    for i, c in enumerate(chunks):
        url = (
            "https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&q="
            + urllib.parse.quote(c)
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        raw = urllib.request.urlopen(req, timeout=30).read()
        p = os.path.join(OUT, f"chunk_{os.path.basename(path)}_{i}.mp3")
        open(p, "wb").write(raw)
        parts.append(p)
        time.sleep(0.6)
    lst = os.path.join(OUT, f"list_{os.path.basename(path)}.txt")
    with open(lst, "w") as fh:
        for p in parts:
            fh.write(f"file '{p}'\n")
    run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
         "-c:a", "libmp3lame", "-q:a", "4", path])


def duration(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", path])
    return float(json.loads(out)["format"]["duration"])


# --- the four scenes ---------------------------------------------------------
title_card(os.path.join(HERE, "v3_01.png"), "The price is on chain first",
           "Orbit Meter v3 — open_quote, settle_quote, quote_state",
           "Stellar Hacks: Full Orbit · SIMSUE Labs · testnet")

terminal_card(
    os.path.join(HERE, "v3_02.png"),
    [
        ("open_quote 478edc56a6900e70_native  bf4a5589d6e3a27a…  SUCCESS", FG),
        ('quote_state "open"   quote {amount: "10000000", paid: false}', OK),
        ("", FG),
        ("settle(underpay)  REFUSED  Error(Contract, #7 QuoteMismatch)", WARN),
        ("settle(exact)     1829dd627f6c6335…  SUCCESS", OK),
        ('after   state "paid"  calls 1  total 10000000', OK),
        ("settle(again)     REFUSED  Error(Contract, #8 QuoteAlreadyPaid)", WARN),
    ],
    "npm run quote:anchor  —  a price the server cannot swap afterwards",
)

terminal_card(
    os.path.join(HERE, "v3_03.png"),
    [
        ("receipt   /v1/market/BTC  0.8389262 XLM  031463fba506…", FG),
        ("payment   OK 8389262 stroops from GDDQ5H6W… (ledger 6180980)", OK),
        ('committed {"amount":"8389262","asset":"native","paid":true}', OK),
        ("state     paid", OK),
        ("settle    …/tx/73766fe1d3bd2f4ced845ccf368fe3e7…", FG),
        ("verdict   OK: the payment matches the price committed on chain", OK),
        ("", FG),
        ("4/4 receipts with a committed price check out", OK),
    ],
    "npm run quotes --all  —  every call, checked against the chain",
)

title_card(os.path.join(HERE, "v3_04.png"), "The receipt is the payment",
           "and the price is a ledger entry, not a promise",
           "github.com/simsue-labs/orbit-meter · npm run demo")

SEGS = [
    ("v3_01.png", "title",
     "One addition since the walkthrough: the price is written to Stellar before the buyer is asked for money.",
     "v3 — the price is committed on Stellar before the 402 goes out"),
    ("v3_02.png", "shot",
     "The merchant opens a quote with the nonce that will ride in the payment memo. A settle one stroop short is refused by the contract itself. The exact amount books the call and burns the quote, and the same quote cannot pay twice.",
     "open_quote → a short payment is refused → the exact one books the call"),
    ("v3_03.png", "shot",
     "Any receipt can then be checked without trusting the merchant: the payment from Horizon, the committed price from the contract, the quote's state, and the settle transaction, side by side. Four of four calls agree.",
     "payment, committed price, state, settle — checked side by side"),
    ("v3_04.png", "title",
     "Orbit Meter. The receipt is the payment, and the price is a ledger entry.",
     "github.com/simsue-labs/orbit-meter"),
]

segs_meta = []
for i, (img, kind, narr, cap) in enumerate(SEGS, start=1):
    img_path = os.path.join(HERE, img)
    npath = os.path.join(OUT, "narr_" + hashlib.sha1(narr.encode()).hexdigest()[:10] + ".mp3")
    if not os.path.exists(npath):
        tts(narr, npath)
    nd = duration(npath)
    dur = max(round(nd + 0.9, 2), 4.5)
    seg = os.path.join(OUT, f"seg_{i:02d}.mp4")
    cap_esc = cap.replace("'", "\u2019").replace(":", r"\:")
    vf = (
        "scale=1600:-2,pad=1600:900:(ow-iw)/2:(oh-ih)/2:color=0x0b1220,"
        f"fade=t=in:st=0:d=0.35,fade=t=out:st={max(dur - 0.35, 0):.2f}:d=0.35,"
        f"drawtext=fontfile={SANS}:text='{cap_esc}':fontcolor=white:fontsize=30:"
        "box=1:boxcolor=0x000000@0.55:boxborderw=14:x=(w-text_w)/2:y=h-96"
    )
    run(["ffmpeg", "-y", "-loglevel", "error", "-loop", "1", "-i", img_path, "-i", npath,
         "-filter_complex", f"[0:v]{vf}[v];[1:a]adelay=350|350,apad[a]",
         "-map", "[v]", "-map", "[a]", "-t", f"{dur}", "-r", "30",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "medium", "-crf", "20",
         "-c:a", "aac", "-b:a", "160k", "-ar", "44100", "-ac", "2", seg])
    segs_meta.append(seg)
    print(f"{i:02d} {img} dur={dur:.2f}s narr={nd:.2f}s")

lst = os.path.join(OUT, "concat.txt")
with open(lst, "w") as fh:
    for p in segs_meta:
        fh.write(f"file '{p}'\n")
final = os.path.join(HERE, "orbit-meter-v3-addendum.mp4")
run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
     "-c", "copy", "-movflags", "+faststart", final])
print("TOTAL", round(duration(final), 1), "s ->", final, os.path.getsize(final), "bytes")
