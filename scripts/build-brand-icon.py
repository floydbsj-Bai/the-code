"""Archived The Code Refraction Loop generator; not the release icon.

The procedural artwork below is the superseded Refraction Loop design.
The approved C three-line icon is supplied separately at the existing path.
Execution is disabled to prevent overwriting that release asset.
"""
raise SystemExit("Legacy Refraction Loop generator disabled; use the supplied The Code C icon.")

from pathlib import Path
import io
import math
import struct

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "desktop" / "icons"
DEST.mkdir(parents=True, exist_ok=True)
SIZE, AA = 512, 4
S = SIZE * AA

def rotation(axis, angle):
    a = math.radians(angle)
    c, s = math.cos(a), math.sin(a)
    if axis == "x":
        return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])
    if axis == "y":
        return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])

ROT = rotation("z", -33) @ rotation("x", 36) @ rotation("y", -18)

def point(u, v):
    radius = 1 + .46 * v * math.cos(u / 2)
    return ROT @ np.array([radius * math.cos(u), radius * math.sin(u), .46 * v * math.sin(u / 2)])

def project(p):
    perspective = 5.5 / (5.5 - p[2])
    return (256 + p[0] * 133 * perspective, 249 - p[1] * 133 * perspective)

def normalize(v):
    return v / np.linalg.norm(v)

LIGHT = normalize(np.array([-.5, .85, 1.7]))
FILL = normalize(np.array([.9, -.3, 1.1]))
VIEW = np.array([0, 0, 1.0])
HALF = normalize(LIGHT + VIEW)
GOLD = np.array([255., 215., 160.])
JADE = np.array([75., 205., 192.])

def shade(u, v):
    epsilon = .0001
    n = normalize(np.cross(point(u + epsilon, v) - point(u - epsilon, v), point(u, v + epsilon) - point(u, v - epsilon)))
    if n[2] < 0:
        n = -n
    p = point(u, v)
    # The lower sweep cools into jade; the upper fold catches champagne light.
    mix = float(np.clip((-.15 - p[1]) / .85, 0, 1))
    mix = mix * mix * (3 - 2 * mix)
    base = GOLD * (1 - mix) + JADE * mix
    diffuse = max(0., float(np.dot(n, LIGHT)))
    specular = max(0., float(np.dot(n, HALF))) ** 34
    edge = abs(v) ** 14 * .08
    fill = max(0., float(np.dot(n, FILL)))
    rgb = base * (.64 + .42 * diffuse + .16 * fill + edge) + np.array([255, 239, 210]) * specular * .36
    return tuple(int(np.clip(c, 0, 255)) for c in rgb)

triangles = []
NU, NV = 480, 28
for i in range(NU):
    u0, u1 = i / NU * math.tau, (i + 1) / NU * math.tau
    for j in range(NV):
        v0, v1 = -1 + 2 * j / NV, -1 + 2 * (j + 1) / NV
        vertices = [point(u0, v0), point(u1, v0), point(u1, v1), point(u0, v1)]
        color = shade((u0 + u1) / 2, (v0 + v1) / 2)
        for indices in [(0, 1, 2), (0, 2, 3)]:
            points = [vertices[k] for k in indices]
            triangles.append((sum(p[2] for p in points) / 3, [project(p) for p in points], color))
triangles.sort(key=lambda item: item[0])

# Deep ink tile, restrained top light, no text that could disintegrate at 16 px.
y, x = np.mgrid[0:S, 0:S].astype(np.float32)
radial = np.clip(1 - np.sqrt(((x / S - .28) / 1.0) ** 2 + ((y / S - .16) / 1.1) ** 2), 0, 1)
dark, light = np.array([11, 17, 22]), np.array([40, 51, 57])
rgb = (dark + radial[..., None] * (light - dark)).astype(np.uint8)
canvas = Image.fromarray(rgb).convert("RGBA")
mask = Image.new("L", (S, S))
ImageDraw.Draw(mask).rounded_rectangle((20*AA, 20*AA, 492*AA, 492*AA), radius=110*AA, fill=255)
canvas.putalpha(mask)
draw = ImageDraw.Draw(canvas)
draw.rounded_rectangle((20*AA, 20*AA, 492*AA-1, 492*AA-1), radius=110*AA, outline=(133, 162, 169, 48), width=AA)
shadow = Image.new("RGBA", (S, S))
shadow_draw = ImageDraw.Draw(shadow)
for _, points, _ in triangles:
    shadow_draw.polygon([(round(px*AA), round((py+15)*AA)) for px, py in points], fill=(0, 0, 0, 100))
shadow = shadow.filter(ImageFilter.GaussianBlur(10*AA))
shadow.putalpha(Image.fromarray((np.array(shadow.getchannel("A"), dtype=np.uint16) * np.array(mask, dtype=np.uint16) // 255).astype(np.uint8)))
canvas = Image.alpha_composite(canvas, shadow)
draw = ImageDraw.Draw(canvas)
for _, points, color in triangles:
    draw.polygon([(round(px*AA), round(py*AA)) for px, py in points], fill=color+(255,))
icon = canvas.resize((SIZE, SIZE), Image.Resampling.LANCZOS)
icon.save(DEST / "independent-agent.png", optimize=True)

def optical_icon(size):
    """Larger silhouette and flatter lighting for 16-24 px; no tiny shadow detail."""
    scale = 8
    small = Image.new("RGBA", (size*scale, size*scale))
    pen = ImageDraw.Draw(small)
    unit = size*scale/512
    pen.rounded_rectangle((12*unit, 12*unit, 500*unit, 500*unit), radius=112*unit, fill="#182329")
    for _, points, color in triangles:
        rgb = tuple(round(c*.55 + b*.45) for c,b in zip(color, (250,214,155) if color[0] > color[1] else (72,214,196)))
        coords = [((256+(px-256)*1.12)*unit, (252+(py-249)*1.12)*unit) for px,py in points]
        pen.polygon(coords, fill=rgb+(255,))
    return small.resize((size,size), Image.Resampling.LANCZOS)

# PNG-compressed images in the Windows ICO container, including small DPI sizes.
sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
images = []
for size in sizes:
    output = io.BytesIO()
    frame = optical_icon(size) if size <= 24 else icon.resize((size, size), Image.Resampling.LANCZOS)
    frame.save(output, format="PNG", optimize=True)
    if size <= 24:
        frame.save(DEST / f"independent-agent-{size}.png", optimize=True)
    images.append(output.getvalue())
offset = 6 + 16 * len(sizes)
entries = []
for size, image in zip(sizes, images):
    entries.append(struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(image), offset))
    offset += len(image)
(DEST / "independent-agent.ico").write_bytes(struct.pack("<HHH", 0, 1, len(sizes)) + b"".join(entries) + b"".join(images))

# Vector master: a depth-sorted triangle mesh, matching the procedural surface.
svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="The Code · 折光环（旧设计）">',
       '<title>The Code · 折光环（旧设计）</title>',
       '<defs><radialGradient id="tile" cx="28%" cy="16%" r="110%"><stop stop-color="#283339"/><stop offset="1" stop-color="#0b1116"/></radialGradient></defs>',
       '<rect x="20" y="20" width="472" height="472" rx="110" fill="url(#tile)" stroke="#425057" stroke-width="1"/>',
       '<g stroke-linejoin="round" stroke-width=".3">']
for _, points, color in triangles:
    fill = "#%02x%02x%02x" % color
    coords = " ".join(f"{px:.2f},{py:.2f}" for px, py in points)
    svg.append(f'<polygon points="{coords}" fill="{fill}" stroke="{fill}"/>')
svg.extend(['</g>', '</svg>'])
(DEST / "independent-agent.svg").write_text("\n".join(svg) + "\n", encoding="utf-8")

# Review sheet shows the actual icon on light/dark desktops and native sizes.
review = Image.new("RGB", (1200, 660), "#efeee9")
review_draw = ImageDraw.Draw(review)
review_draw.rectangle((600, 0, 1200, 660), fill="#141c22")
try:
    font = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 22)
    small = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 16)
except OSError:
    font = small = ImageFont.load_default()
for offset, text_color in [(0, "#182126"), (600, "#ece9df")]:
    review.paste(icon.resize((340, 340), Image.Resampling.LANCZOS), (offset+130, 80), icon.resize((340, 340), Image.Resampling.LANCZOS))
    review_draw.text((offset+52, 35), "REFRACTION LOOP (LEGACY)  /  The Code", font=small, fill=text_color)
    pos = offset+65
    for size in [16, 24, 32, 48, 64, 96]:
        thumb = optical_icon(size) if size <= 24 else icon.resize((size, size), Image.Resampling.LANCZOS)
        review.paste(thumb, (pos, 530-size), thumb)
        review_draw.text((pos, 547), str(size), font=small, fill=text_color)
        pos += size+24
    review_draw.text((offset+52, 603), "Original procedural artwork / Windows multi-size icon", font=small, fill=text_color)
(ROOT / "output").mkdir(exist_ok=True)
review.save(ROOT / "output" / "brand-icon-preview-20261022.png")
print(f"Generated original icon: {DEST}")
print(f"ICO sizes: {sizes}")
