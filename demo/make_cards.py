#!/usr/bin/env python3
"""Build the still cards for the Orbit Meter demo video (W4)."""
from PIL import Image, ImageDraw, ImageFont
import os

W, H = 1600, 900
BG = (11, 18, 32)
BG2 = (16, 26, 45)
FG = (232, 238, 248)
DIM = (140, 156, 180)
ACC = (96, 165, 250)
OK = (74, 222, 128)
WARN = (251, 191, 36)
ERR = (248, 113, 113)

SANS = "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"
SANSB = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
MONO = "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"
MONOB = "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf"

def f(path, size):
    return ImageFont.truetype(path, size)

def canvas():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    # subtle grid
    for x in range(0, W, 40):
        d.line([(x, 0), (x, H)], fill=(14, 22, 38))
    for y in range(0, H, 40):
        d.line([(0, y), (W, y)], fill=(14, 22, 38))
    return img, d

def center(d, y, text, font, fill=FG):
    w = d.textlength(text, font=font)
    d.text(((W - w) / 2, y), text, font=font, fill=fill)

def title_card(path, title, sub, tag):
    img, d = canvas()
    center(d, 300, title, f(SANSB, 96))
    center(d, 430, sub, f(SANS, 40), ACC)
    center(d, 520, tag, f(SANS, 26), DIM)
    d.line([(W/2 - 120, 400), (W/2 + 120, 400)], fill=ACC, width=3)
    img.save(path)

def problem_card(path):
    img, d = canvas()
    lines = [
        ("An agent that calls an API 1,000 times", FG, f(SANSB, 46)),
        ("does not want a subscription, an invoice, or a human.", FG, f(SANSB, 46)),
        ("", FG, f(SANS, 20)),
        ("GET /v1/market/BTC", ACC, f(MONO, 40)),
        ("→  HTTP 402   price + a 28-byte memo", OK, f(MONO, 34)),
        ("The payment carries the quote.", DIM, f(SANS, 34)),
    ]
    y = 210
    for text, color, font in lines:
        center(d, y, text, font, color)
        y += 82 if font.size > 30 else 40
    img.save(path)

def whopays_card(path):
    img, d = canvas()
    center(d, 120, "Who pays, and for what", f(SANSB, 64))
    rows = [
        ("An API seller", ACC, f(SANSB, 40)),
        ("bills agents per call without accounts, invoices or a billing pipeline.", FG, f(SANS, 34)),
        ("", FG, f(SANS, 16)),
        ("An agent operator", ACC, f(SANSB, 40)),
        ("lets an agent buy small things under a budget: per-call ceiling,", FG, f(SANS, 34)),
        ("only assets it holds, cheapest acceptable price.", FG, f(SANS, 34)),
        ("", FG, f(SANS, 16)),
        ("A buyer or auditor", ACC, f(SANSB, 40)),
        ("does not have to trust the seller: every row re-read from Horizon.", FG, f(SANS, 34)),
    ]
    y = 230
    for text, color, font in rows:
        center(d, y, text, font, color)
        y += 62 if font.size >= 34 else 24
    img.save(path)

def howtorun_card(path):
    img, d = canvas()
    center(d, 140, "Run it yourself", f(SANSB, 68))
    cmds = ["npm ci", "npm test      # 103 tests, no network", "npm run demo  # real testnet payment"]
    fm = f(MONO, 34)
    y = 300
    for c in cmds:
        d.text((330, y), "$ " + c, font=fm, fill=OK if "demo" in c else FG)
        y += 70
    center(d, 580, "No keys. No funds. No account to sign into.", f(SANS, 34), DIM)
    center(d, 650, "The demo prints the hashes; the explorer shows the payments.", f(SANS, 30), DIM)
    img.save(path)

def terminal_card(path, lines):
    img, d = canvas()
    d.rectangle([60, 70, W - 60, H - 70], fill=(6, 10, 18), outline=(40, 52, 74), width=2)
    d.rectangle([60, 70, W - 60, 116], fill=(22, 32, 50))
    for i, c in enumerate([(248, 113, 113), (251, 191, 36), (74, 222, 128)]):
        d.ellipse([86 + i * 30, 84, 106 + i * 30, 104], fill=c)
    d.text((188, 84), "orbit-meter — npm run demo (Stellar testnet)", font=f(MONO, 20), fill=DIM)
    fm = f(MONO, 25)
    y = 146
    for text, color in lines:
        d.text((92, y), text, font=fm, fill=color)
        y += 39
    bottom = y + 40
    d.rectangle([60, bottom, W - 60, bottom + 2], fill=(40, 52, 74))
    img.crop((0, 0, W, bottom + 60)).save(path)

def tests_card(path):
    img, d = canvas()
    center(d, 170, "103 tests · 0 failures", f(SANSB, 78))
    center(d, 280, "node --test test/*.test.js", f(MONO, 30), ACC)
    rows = [
        ("ok 101 - a merchant can restrict which pages may call the facilitator", OK),
        ("ok 102 - CORS can be switched off entirely for a closed deployment", OK),
        ("ok 103 - the static shop page is one file with no server-side code", OK),
    ]
    fm = f(MONO, 24)
    y = 400
    for text, color in rows:
        d.text((150, y), text, font=fm, fill=color)
        y += 46
    d.text((150, 600), "# pass 103   # fail 0   # cancelled 0   # duration_ms 8898", font=fm, fill=FG)
    d.text((150, 680), "CI: Node 20 + Node 22 + a Rust/wasm contract job (GitHub Actions)", font=f(SANS, 30), fill=DIM)
    img.save(path)

def shop_card(path):
    img, d = canvas()
    center(d, 130, "A shop with no server", f(SANSB, 68))
    center(d, 230, "examples/static-shop/index.html — one file, 9.7 KB", f(MONO, 30), ACC)
    code = [
        ("// no backend. no build step. no secret it could keep.", DIM),
        ("const q = await fetch(FACILITATOR + '/quote', {method:'POST', body})", FG),
        ("// the buyer pays the memo from any Stellar wallet", DIM),
        ("await fetch(FACILITATOR + '/verify?id=' + q.id)   // as often as you like", FG),
        ("await fetch(FACILITATOR + '/settle', {method:'POST', body})  // exactly once", FG),
        ("// the facilitator answers preflight: access-control-allow-origin", DIM),
    ]
    fm = f(MONO, 24)
    y = 330
    for text, color in code:
        d.text((110, y), text, font=fm, fill=color)
        y += 52
    center(d, 720, "settled on testnet: tx b1944402…  ·  ledger 6,180,169", f(MONO, 26), OK)
    img.save(path)

def close_card(path):
    img, d = canvas()
    center(d, 280, "Orbit Meter", f(SANSB, 100))
    center(d, 410, "The receipt is the payment.", f(SANS, 42), ACC)
    center(d, 540, "github.com/simsue-labs/orbit-meter", f(MONO, 32), FG)
    center(d, 600, "simsue-labs.github.io/orbit-meter", f(MONO, 32), DIM)
    img.save(path)

out = os.path.dirname(os.path.abspath(__file__))
title_card(os.path.join(out, "01_title.png"), "Orbit Meter",
           "Pay-per-call data for agents, settled on Stellar",
           "Stellar Hacks: Full Orbit  ·  SIMSUE Labs  ·  testnet")
problem_card(os.path.join(out, "02_problem.png"))
terminal_card(os.path.join(out, "03_402.png"), [
    ("402   2 option(s): 0.8401153 XLM | 0.1000000 TUSDC  memo \"72c7604228f528b0\"", FG),
    ("PAY   sent 0.8401153 XLM with memo \"72c7604228f528b0\" -> ffe99c3689c7b26c…", ACC),
    ("", FG),
    ("REPLAY   same hash again -> http 402 \"receipt_already_spent\"", WARN),
    ("MEMO     payment memo \"not-the-nonce\" vs quote -> http 402 \"memo_mismatch\"", WARN),
    ("UNDERPAY asked 0.8401153 XLM, sent 0.8401152 -> http 402 \"underpaid\"", WARN),
])
terminal_card(os.path.join(demo_tx := out, "04_finality.png"), [
    ("PAY   sent 0.8401153 XLM with memo \"72c7604228f528b0\" -> ffe99c3689c7b26c…", ACC),
    ("[meter] reject: not_enough_confirmations:1/2", WARN),
    ("WAIT     one ledger to close (finality)…", DIM),
    ("", FG),
    ("DATA     http 200 | BTC $47550.56 USD (coinbase-spot)", OK),
    ("         paid 0.8401153 XLM @ ledger 6180316 (2 conf)", OK),
    ("", FG),
    ("STATS    15 paid calls, $2.5500, 1 payer(s)", FG),
])
whopays_card(os.path.join(out, "02b_whopays.png"))
howtorun_card(os.path.join(out, "09_howtorun.png"))
tests_card(os.path.join(out, "08_tests.png"))
shop_card(os.path.join(out, "07_shop.png"))
close_card(os.path.join(out, "10_close.png"))
print("cards built")
