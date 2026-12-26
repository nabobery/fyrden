import json, sys
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
import uharfbuzz as hb

src, text, weight, tracking_em = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4])
font = TTFont(src)
font.flavor = None
inst = instancer.instantiateVariableFont(font, {"wght": weight})
import io
buf = io.BytesIO(); inst.save(buf); data = buf.getvalue()
face = hb.Face(data); hbfont = hb.Font(face)
b = hb.Buffer(); b.add_str(text); b.guess_segment_properties()
hb.shape(hbfont, b, {"kern": True, "liga": True})
upm = inst["head"].unitsPerEm
gs = inst.getGlyphSet()
order = inst.getGlyphOrder()
x = 0
pen = SVGPathPen(gs)
track = tracking_em * upm
for info, pos in zip(b.glyph_infos, b.glyph_positions):
    name = order[info.codepoint]
    tp = TransformPen(pen, (1, 0, 0, -1, x + pos.x_offset, 0))
    gs[name].draw(tp)
    x += pos.x_advance + track
x -= track
os2 = inst["OS/2"]
print(json.dumps({"upm": upm, "advance": round(x, 2), "capHeight": os2.sCapHeight, "ascender": os2.sTypoAscender, "descender": os2.sTypoDescender, "d": pen.getCommands()}))
