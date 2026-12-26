#!/usr/bin/env python3
"""抓取 ipcollect/data/asn_logos.json 中各品牌的官网 favicon 并规范化为 32x32 PNG。

用法:
  .venv/bin/python scripts/fetch-asn-logos.py              # 抓取缺失项 + 重新生成前端映射
  .venv/bin/python scripts/fetch-asn-logos.py --force      # 强制重新抓取全部
  .venv/bin/python scripts/fetch-asn-logos.py --only a,b   # 仅抓取指定品牌 slug
  .venv/bin/python scripts/fetch-asn-logos.py --gen-only   # 仅基于现有 PNG 重建前端映射

输出:
  ipcollect/web/public/logos/<slug>.png   (32x32 RGBA PNG, 优化压缩)
  ipcollect/web/src/lib/asn-logos.js      (ASN -> slug、op -> slug、暗色模式需亮底集合)
"""
from __future__ import annotations

import argparse
import concurrent.futures
import io
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urljoin

import requests
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SPEC_PATH = ROOT / "ipcollect" / "data" / "asn_logos.json"
OUT_DIR = ROOT / "ipcollect" / "web" / "public" / "logos"
JS_OUT = ROOT / "ipcollect" / "web" / "src" / "lib" / "asn-logos.js"

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
SIZE = 32
TIMEOUT = 12

LINK_RE = re.compile(r"<link\b[^>]*>", re.I)
ATTR_RE = re.compile(r'([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s>]+))')


def _parse_attrs(tag: str) -> dict[str, str]:
    out = {}
    for m in ATTR_RE.finditer(tag):
        k = m.group(1).lower()
        v = m.group(2) if m.group(2) is not None else (m.group(3) if m.group(3) is not None else m.group(4))
        out[k] = v.strip()
    return out


def _is_svg(data: bytes, ctype: str, url: str) -> bool:
    head = data[:512].lstrip()
    return (
        "svg" in ctype.lower()
        or url.lower().split("?", 1)[0].endswith(".svg")
        or head.startswith(b"<svg")
        or (head.startswith(b"<?xml") and b"<svg" in data[:2048])
    )


def _decode_image(data: bytes, ctype: str, url: str) -> Image.Image | None:
    if not data or len(data) < 32:
        return None
    if _is_svg(data, ctype, url):
        try:
            proc = subprocess.run(
                ["rsvg-convert", "-w", "64", "-h", "64", "--keep-aspect-ratio"],
                input=data,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=10,
                check=True,
            )
            im = Image.open(io.BytesIO(proc.stdout))
            return im.convert("RGBA")
        except Exception:
            return None
    try:
        im = Image.open(io.BytesIO(data))
        # Multi-size ICO: pick the largest frame >= 32 (or largest overall)
        if getattr(im, "format", "") == "ICO" and hasattr(im, "ico") and im.ico:
            sizes = sorted(im.ico.sizes(), key=lambda s: (s[0] * s[1]), reverse=True)
            if sizes:
                im = im.ico.getimage(sizes[0])
        im.load()
        return im.convert("RGBA")
    except Exception:
        return None


def _is_usable_icon(im: Image.Image) -> bool:
    w, h = im.size
    if w < 12 or h < 12:
        return False
    # Reject completely transparent or single solid color
    alpha = im.getchannel("A")
    if alpha.getbbox() is None:
        return False
    colors = im.convert("RGB").getcolors(maxcolors=8)
    if colors is not None and len(colors) <= 1:
        return False
    return True


def _normalize_icon(im: Image.Image) -> Image.Image:
    im = im.convert("RGBA")
    # Crop only excessive transparent margin if icon occupies < 75% of canvas
    bbox = im.getchannel("A").getbbox()
    if bbox:
        bw, bh = bbox[2] - bbox[0], bbox[3] - bbox[1]
        if bw > 0 and bh > 0 and (bw < im.width * 0.8 or bh < im.height * 0.8):
            im = im.crop(bbox)
    w, h = im.size
    # Preserve aspect ratio inside SIZE x SIZE with 1px breathing room if cropped tight
    scale = min(SIZE / w, SIZE / h)
    nw = max(1, round(w * scale))
    nh = max(1, round(h * scale))
    resized = im.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    canvas.paste(resized, ((SIZE - nw) // 2, (SIZE - nh) // 2), resized)
    return canvas


def _fetch_url(sess: requests.Session, url: str) -> tuple[bytes, str] | None:
    try:
        r = sess.get(url, timeout=TIMEOUT, allow_redirects=True)
        if not r.ok or not r.content:
            return None
        ct = r.headers.get("Content-Type", "")
        if "text/html" in ct.lower() and not _is_svg(r.content, ct, url):
            return None
        return r.content, ct
    except Exception:
        return None


def _discover_html_icons(sess: requests.Session, domain: str) -> list[tuple[int, str]]:
    candidates: list[tuple[int, str]] = []
    for scheme_host in (f"https://{domain}", f"https://www.{domain}"):
        try:
            r = sess.get(scheme_host, timeout=TIMEOUT, allow_redirects=True)
            if not r.ok or "html" not in r.headers.get("Content-Type", "").lower():
                continue
            html = r.text[:120_000]
            base = r.url
            for m in LINK_RE.finditer(html):
                attrs = _parse_attrs(m.group(0))
                rel = attrs.get("rel", "").lower()
                href = attrs.get("href", "")
                if not href or "icon" not in rel or "mask-icon" in rel:
                    continue
                abs_url = urljoin(base, href)
                # Score: prefer svg or 32-192px png/apple-touch-icon
                score = 10
                if "apple-touch-icon" in rel:
                    score = 50
                if abs_url.lower().split("?", 1)[0].endswith(".svg"):
                    score = 70
                sizes = attrs.get("sizes", "")
                mm = re.search(r"(\d+)x(\d+)", sizes)
                if mm:
                    sz = int(mm.group(1))
                    if 32 <= sz <= 256:
                        score += 30
                    elif sz > 256:
                        score += 15
                    elif sz >= 16:
                        score += 5
                candidates.append((score, abs_url))
            if candidates:
                break
        except Exception:
            continue
    candidates.sort(key=lambda x: -x[0])
    seen = set()
    uniq = []
    for sc, u in candidates:
        if u not in seen:
            seen.add(u)
            uniq.append((sc, u))
    return uniq


def fetch_brand(slug: str, info: dict) -> tuple[str, bool, str]:
    sess = requests.Session()
    sess.headers.update({"User-Agent": UA, "Accept": "image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8"})
    domains = [info["domain"]] + list(info.get("alt_domains") or [])

    best: tuple[int, Image.Image, str] | None = None

    def try_candidate(url: str, base_score: int) -> None:
        nonlocal best
        res = _fetch_url(sess, url)
        if not res:
            return
        im = _decode_image(res[0], res[1], url)
        if im is None or not _is_usable_icon(im):
            return
        w, h = im.size
        # Prefer >= 32px, square-ish icons
        aspect_pen = 0 if max(w, h) / max(1, min(w, h)) <= 1.8 else -25
        size_bonus = 25 if min(w, h) >= 32 else (10 if min(w, h) >= 24 else 0)
        sc = base_score + size_bonus + aspect_pen
        if best is None or sc > best[0]:
            best = (sc, im, url)

    if info.get("local_svg_square"):
        svg_path = ROOT / info["local_svg_square"]
        if svg_path.exists():
            # Render the left square mark of a horizontal lockup SVG (e.g. dmit.svg)
            raw_svg = svg_path.read_text(encoding="utf-8")
            m = re.search(r'viewBox="([^"]+)"', raw_svg)
            if m:
                parts = [float(x) for x in m.group(1).split()]
                if len(parts) == 4 and parts[2] > parts[3]:
                    sq = raw_svg.replace(m.group(0), f'viewBox="{parts[0]} {parts[1]} {parts[3]} {parts[3]}"', 1)
                    im = _decode_image(sq.encode("utf-8"), "image/svg+xml", str(svg_path))
                    if im is not None and _is_usable_icon(im):
                        best = (200, im, f"local:{info['local_svg_square']}")

    if info.get("url") and not best:
        try_candidate(info["url"], 120)

    # 1. Try direct official site HTML <link rel="icon"> and /favicon.ico
    for d in domains:
        if best and best[0] >= 100:
            break
        for sc, u in _discover_html_icons(sess, d)[:5]:
            try_candidate(u, sc)
            if best and best[0] >= 100:
                break
        if not best or best[0] < 80:
            try_candidate(f"https://{d}/favicon.ico", 40)
        if not best or best[0] < 80:
            try_candidate(f"https://www.{d}/favicon.ico", 38)

    # 2. Fallback to public favicon aggregators (Google S2 / DuckDuckGo) when corporate site blocks direct fetch
    if best is None or best[0] < 45:
        for d in domains:
            # Google S2 sz=64 returns a 16x16 generic globe when unknown; require >= 32px to avoid generic placeholder
            res = _fetch_url(sess, f"https://www.google.com/s2/favicons?domain={d}&sz=64")
            if res:
                im = _decode_image(res[0], res[1], f"google:{d}")
                if im and _is_usable_icon(im) and min(im.size) >= 32:
                    sc = 55
                    if best is None or sc > best[0]:
                        best = (sc, im, f"google-s2:{d}")
                        break
        if best is None:
            for d in domains:
                try_candidate(f"https://icons.duckduckgo.com/ip3/{d}.ico", 30)
                if best:
                    break

    if best is None:
        return slug, False, "no icon found"

    norm = _normalize_icon(best[1])
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_DIR / f"{slug}.png"
    norm.save(out_path, format="PNG", optimize=True)
    return slug, True, best[2]


def _pixels(im: Image.Image) -> list[tuple[int, int, int, int]]:
    if hasattr(im, "get_flattened_data"):
        return list(im.get_flattened_data())
    return list(im.getdata())


def classify_contrast(png_path: Path) -> tuple[bool, bool]:
    """Return (needs_light_bg_in_dark, needs_dark_bg_in_light) for transparent-bg icons."""
    im = Image.open(png_path).convert("RGBA")
    px = _pixels(im)
    total = len(px)
    opaque = [(r, g, b, a) for (r, g, b, a) in px if a > 40]
    if not opaque:
        return False, False
    w, h = im.size
    # Detect rounded/full solid tiles (e.g. dmit, cloudflare, aws): high fill ratio + saturated or non-black fill
    fill_ratio = len(opaque) / total
    corners = [im.getpixel((1, 1))[3], im.getpixel((w - 2, 1))[3], im.getpixel((1, h - 2))[3], im.getpixel((w - 2, h - 2))[3]]
    solid_bg = (fill_ratio >= 0.85 and sum(a > 200 for a in corners) >= 3)
    if solid_bg:
        return False, False
    # Check per-pixel luminance & saturation: bright saturated icons (blue/orange/red/green) read well on dark bg
    lums = [0.2126 * r + 0.7152 * g + 0.0722 * b for (r, g, b, _) in opaque]
    sats = [(max(r, g, b) - min(r, g, b)) for (r, g, b, _) in opaque]
    mean_lum = sum(lums) / len(lums)
    mean_sat = sum(sats) / len(sats)
    dark_neutral = sum(l < 85 and s < 65 for l, s in zip(lums, sats)) / len(lums)
    bright_neutral = sum(l > 200 and s < 35 for l, s in zip(lums, sats)) / len(lums)
    # Needs light pill on dark bg: mostly dark neutral/navy strokes, NOT a bright colorful/saturated tile
    need_light = (dark_neutral > 0.42) or (mean_lum < 78 and mean_sat < 90)
    # Needs dark pill on light bg: almost pure white/very pale neutral strokes on transparency (e.g. cnnic)
    need_dark = (mean_lum > 205 and bright_neutral > 0.72 and max(sats) < 45)
    return need_light, need_dark


def generate_js(spec: dict) -> None:
    brands = spec.get("brands") or {}
    op_defaults = spec.get("op_defaults") or {}

    existing = {p.stem for p in OUT_DIR.glob("*.png")} if OUT_DIR.exists() else set()
    asn_map: dict[int, str] = {}
    for slug, info in brands.items():
        if slug not in existing:
            continue
        for asn in info.get("asns") or []:
            asn_map[int(asn)] = slug

    op_map = {op: slug for op, slug in op_defaults.items() if slug in existing}
    light_bg = []
    dark_bg = []
    for slug in sorted(existing):
        nl, nd = classify_contrast(OUT_DIR / f"{slug}.png")
        binfo = brands.get(slug) or {}
        if nl or binfo.get("light_bg"):
            light_bg.append(slug)
        if nd or binfo.get("dark_bg"):
            dark_bg.append(slug)

    lines = [
        "// 自动生成文件（由 scripts/fetch-asn-logos.py 从 ipcollect/data/asn_logos.json 生成），请勿手改。",
        "// 仅包含 ipcollect/web/public/logos/*.png 实际存在且校验通过的品牌。",
        "",
        f"export const ASN_LOGO = {json.dumps({str(k): asn_map[k] for k in sorted(asn_map)}, ensure_ascii=False, separators=(',', ':'))}",
        f"export const OP_LOGO = {json.dumps(op_map, ensure_ascii=False, separators=(',', ':'))}",
        f"export const LIGHT_BG_LOGOS = new Set({json.dumps(light_bg, ensure_ascii=False, separators=(',', ':'))})",
        f"export const DARK_BG_LOGOS = new Set({json.dumps(dark_bg, ensure_ascii=False, separators=(',', ':'))})",
        "",
    ]
    JS_OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"Generated {JS_OUT.relative_to(ROOT)}: {len(existing)} logos, {len(asn_map)} explicit ASNs, {len(op_map)} op defaults, {len(light_bg)} light-bg, {len(dark_bg)} dark-bg")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--gen-only", action="store_true")
    ap.add_argument("--only", default="", help="comma-separated brand slugs")
    ap.add_argument("--workers", type=int, default=12)
    args = ap.parse_args()

    spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
    brands = spec.get("brands") or {}

    if not args.gen_only:
        only = {s.strip() for s in args.only.split(",") if s.strip()} if args.only else None
        todo = []
        for slug, info in brands.items():
            if only is not None and slug not in only:
                continue
            dst = OUT_DIR / f"{slug}.png"
            if info.get("custom") and dst.exists():
                continue
            if dst.exists() and not args.force:
                continue
            todo.append((slug, info))

        if todo:
            print(f"Fetching {len(todo)} brand favicons...")
            ok_cnt = 0
            failed = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
                futs = {ex.submit(fetch_brand, slug, info): slug for slug, info in todo}
                for fut in concurrent.futures.as_completed(futs):
                    slug, ok, msg = fut.result()
                    if ok:
                        ok_cnt += 1
                        print(f"  [OK]   {slug:16s} <- {msg}")
                    else:
                        failed.append((slug, msg))
                        print(f"  [FAIL] {slug:16s} : {msg}", file=sys.stderr)
            print(f"Done: {ok_cnt}/{len(todo)} succeeded, {len(failed)} failed")

    generate_js(spec)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
