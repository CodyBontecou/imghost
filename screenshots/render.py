#!/usr/bin/env python3
"""Compose the App Store screenshots from real app captures in source/.

Usage: python3 screenshots/render.py   (needs Google Chrome; the headline font comes from Google Fonts)
Replace a capture in source/ after a UI change and run it again. Never draw app screens by hand.
"""
import pathlib, subprocess, tempfile

ROOT = pathlib.Path(__file__).resolve().parent
OUT = ROOT.parent / "frontend/imghost/fastlane/screenshots/en-US"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
SHOTS = [
    ("detail", "photo_in_link_out", "PHOTO IN.<br>LINK OUT.", "Turn a photo, screenshot or video into a link you can paste anywhere."),
    ("done", "copied_for_you", "COPIED<br>FOR YOU.", "The link is on your clipboard when the upload finishes."),
    ("upload", "pick_paste_share", "PICK, PASTE<br>OR SHARE.", "From your library, Files, the clipboard, or any app’s share button."),
    ("formats", "every_format", "LINKS FOR<br>EVERYWHERE.", "Plain URL, Markdown, HTML, BBCode, or your own template."),
    ("media", "all_in_one_place", "FIND IT<br>AGAIN.", "Every upload in one place. Copy, share or delete it any time."),
]
DEVICES = {"iphone": ("iphone_67", 1290, 2796, 1010, 150, 1.0), "ipad": ("ipad_129", 2064, 2752, 1560, 60, 1.25)}

PAGE = """<!doctype html><meta charset=utf-8>
<link href="https://fonts.googleapis.com/css2?family=Anton&display=block" rel="stylesheet">
<style>
*{{margin:0;box-sizing:border-box}} body{{width:{w}px;height:{h}px;overflow:hidden;color:#fff;
background:radial-gradient(circle at 50% 62%,#262626 0,#0b0b0b 48%,#000 75%);font-family:-apple-system,"SF Pro Display",sans-serif}}
.text{{position:absolute;left:{m}px;top:{m}px;right:{m}px}}
h1{{font:400 {f}px/1.12 Anton,sans-serif;letter-spacing:-1px}}
p{{margin-top:{pt}px;font-size:{pf}px;line-height:1.32;color:#b8b8b8;max-width:{pw}px}}
.ghost{{position:absolute;right:{gr}px;top:{gt}px;width:{g}px;mix-blend-mode:screen}}
.device{{position:absolute;left:50%;top:{dt}px;width:{d}px;transform:translateX(-50%);padding:{b}px;border-radius:{r}px;
background:#050505;box-shadow:0 0 0 4px #5b5b5b,0 0 0 9px #1d1d1d,0 60px 160px #000}}
.device img{{display:block;width:100%;border-radius:{ri}px}}
</style><div class=text><h1>{title}</h1><p>{sub}</p></div><img class=ghost src="{ghost}">
<div class=device><img src="{shot}"></div>"""


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for device, (label, w, h, d, r, k) in DEVICES.items():
        for i, (name, slug, title, sub) in enumerate(SHOTS, 1):
            shot = ROOT / "source" / device / f"{name}.png"
            if not shot.exists():
                print("missing", shot)
                continue
            b = int(22 * k)
            html = PAGE.format(w=w, h=h, m=int(96 * k), f=int(200 * k), pt=int(34 * k), pf=int(50 * k), pw=int(960 * k),
                               gr=int(40 * k), gt=int(70 * k), g=int(240 * k), dt=int(850 * k), d=d, b=b, r=r, ri=r - b,
                               title=title, sub=sub, ghost=(ROOT / "source/ghost.png").as_uri(), shot=shot.as_uri())
            target = OUT / f"{i:02d}_{label}_{slug}.png"
            with tempfile.TemporaryDirectory() as tmp:
                page = pathlib.Path(tmp) / "page.html"
                page.write_text(html, encoding="utf-8")
                subprocess.run([CHROME, "--headless=new", f"--user-data-dir={tmp}/profile", "--hide-scrollbars",
                                "--force-device-scale-factor=1", f"--window-size={w},{h}", "--virtual-time-budget=8000",
                                f"--screenshot={target}", page.as_uri()], check=True, capture_output=True, timeout=60)
            print(target.name)


main()
