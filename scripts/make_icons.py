"""Generate the raster extension icons from a deterministic vector-like drawing."""
from PIL import Image, ImageDraw, ImageFilter
from pathlib import Path
import math, sys

out = Path(sys.argv[1] if len(sys.argv) > 1 else 'extension/icons')
out.mkdir(parents=True, exist_ok=True)
SIZE = 1024

def lerp(a, b, t): return int(round(a + (b - a) * t))
def color(t):
    # Top-left tangerine -> bottom-right vermilion.
    return (lerp(255, 230, t), lerp(142, 65, t), lerp(73, 27, t), 255)

base = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
pixels = base.load()
for y in range(SIZE):
    for x in range(SIZE):
        t = max(0.0, min(1.0, (x * 0.52 + y * 0.48) / SIZE))
        # Add a soft light spot in the upper-left corner.
        distance = math.hypot(x - SIZE * 0.24, y - SIZE * 0.16) / (SIZE * 0.78)
        highlight = max(0.0, 1.0 - distance) * 0.10
        pixels[x, y] = color(t + highlight)

# Squircle mask with a transparent outer margin (helps small toolbar sizes).
mask = Image.new('L', (SIZE, SIZE), 0)
ImageDraw.Draw(mask).rounded_rectangle((36, 36, SIZE - 36, SIZE - 36), radius=230, fill=255)
base.putalpha(mask)
draw = ImageDraw.Draw(base)

# Soft top-edge gloss.
gloss = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
gd = ImageDraw.Draw(gloss)
gd.ellipse((-120, -560, SIZE + 120, 410), fill=(255, 255, 255, 36))
gloss.putalpha(Image.composite(gloss.getchannel('A'), Image.new('L', (SIZE, SIZE), 0), mask))
base = Image.alpha_composite(base, gloss)
draw = ImageDraw.Draw(base)

white = (255, 255, 255, 255)
# Down arrow with rounded corners.
arrow = [(420, 184), (604, 184), (604, 530), (742, 530), (742, 566), (512, 786), (282, 566), (282, 530), (420, 530)]
draw.polygon(arrow, fill=white)
draw.line(arrow + [arrow[0]], fill=white, width=46, joint='curve')
# Small cut-out inside the arrowhead for a sharper, layered mark.
cut = (245, 143, 36, 255)
# Tray: an open U-shaped line below the arrow.
points = [(205, 696), (205, 824), (819, 824), (819, 696)]
draw.line(points, fill=white, width=72, joint='curve')
for cx, cy in points:
    draw.ellipse((cx - 36, cy - 36, cx + 36, cy + 36), fill=white)
# Cut the top of the tray lightly? Keep it connected and bold for 16px.

for size in (16, 32, 48, 128):
    icon = base.resize((size, size), Image.Resampling.LANCZOS)
    # Avoid semi-transparent dark fringes at tiny sizes by compositing on nothing via straight alpha.
    icon.save(out / f'icon{size}.png', optimize=True)
print('icons written:', ', '.join(str(p.name) for p in sorted(out.glob('icon*.png'))))