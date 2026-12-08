# Renders the link preview card and app icons from their sources:
#   og/holiday.png            <- tools/share-art.html (1200x630)
#   icons/apple-touch-icon.png, icons/icon-192.png, icons/icon-512.png  <- icons/home.svg
#   favicon.ico (16 + 32 px)  <- icons/icon.svg
# Needs: pip install playwright && playwright install chromium (same as the site tests), and internet for the web fonts.
# Run from the repo root:  python3 tools/share_art.py
import os, struct, pathlib
from playwright.sync_api import sync_playwright
ROOT = pathlib.Path(__file__).resolve().parent.parent

def ico(pngs):  # an .ico that simply wraps PNG images (supported by every current browser)
    head = struct.pack('<HHH', 0, 1, len(pngs)); off = 6 + 16 * len(pngs); dirs = b''; data = b''
    for size, png in pngs:
        dirs += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0, 1, 32, len(png), off + len(data)); data += png
    return head + dirs + data

with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={'width': 1200, 'height': 630}, device_scale_factor=1)
    pg.goto((ROOT / 'tools' / 'share-art.html').as_uri()); pg.wait_for_load_state('networkidle'); pg.evaluate('document.fonts.ready')
    pg.locator('#art').screenshot(path=str(ROOT / 'og' / 'holiday.png'))
    def svg_png(src, size):
        q = b.new_page(viewport={'width': size, 'height': size}, device_scale_factor=1)
        q.goto((ROOT / src).as_uri()); png = q.screenshot(omit_background=True); q.close(); return png
    for name, size in [('apple-touch-icon.png', 180), ('icon-192.png', 192), ('icon-512.png', 512)]:
        (ROOT / 'icons' / name).write_bytes(svg_png('icons/home.svg', size))
    (ROOT / 'favicon.ico').write_bytes(ico([(16, svg_png('icons/icon.svg', 16)), (32, svg_png('icons/icon.svg', 32))]))
    b.close()
print('wrote og/holiday.png, icons/*.png, favicon.ico')
