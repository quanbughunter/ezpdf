"""A scanned PDF for "Làm sáng bản quét" (src/engine/scan-clean.ts).

Usage: python3 scripts/make_scan_clean_fixture.py [tests/fixtures/scan-clean.pdf]

Five A4 pages, made from the scan filter fixtures (tests/fixtures/scan-filter,
run scripts/make_scan_filter_fixtures.py first):
  1  the grey copy of a certificate (notice.jpg: grey all over, a faint
     grey-blue stamp under a signature) as one JPEG over the whole page,
     with an invisible OCR text layer (render mode 3, as scanners write it)
     and a sticky note
  2  real text, no picture: not a scan
  3  a phone photo of a page (smudges.jpg), the page stored turned (/Rotate 90)
  4  a black-and-white scan (1 bit per pixel, Flate): already white, left alone
  5  real text with a small photo: not a scan
"""
import io, os, sys
import numpy as np
import pikepdf
import pymupdf
from PIL import Image

OUT = sys.argv[1] if len(sys.argv) > 1 else 'tests/fixtures/scan-clean.pdf'
FIX = os.path.join(os.path.dirname(OUT), 'scan-filter')
SANS = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
A4 = pymupdf.paper_rect('a4')

doc = pymupdf.open()
# 1: the grey certificate, the JPEG as it is (DCT), over the whole page
p = doc.new_page(width=A4.width, height=A4.height)
p.insert_image(A4, filename=os.path.join(FIX, 'notice.jpg'))
p.insert_font(fontname='dv', fontfile=SANS)
for y, line in ((70, 'GIẤY XÁC NHẬN ĐĂNG KÝ'), (100, 'trong hệ thống bảo hiểm xã hội'), (165, 'OCRLAYER Số sổ 012-345-678 90')):
    p.insert_text((150, y), line, fontname='dv', fontsize=14, render_mode=3)
p.add_text_annot((520, 60), 'Ghi chú trên trang quét').set_info(title='ezPDF')
# 2: real text
p = doc.new_page(width=A4.width, height=A4.height)
p.insert_font(fontname='dv', fontfile=SANS)
p.insert_text((72, 100), 'Trang chữ thường: không phải ảnh quét.', fontname='dv', fontsize=16)
p.insert_text((72, 130), 'TEXTPAGE', fontname='dv', fontsize=12)
# 3: a phone photo of a page, the page turned
p = doc.new_page(width=A4.width, height=A4.height)
p.insert_image(A4, filename=os.path.join(FIX, 'smudges.jpg'))
p.set_rotation(90)
# 4: a black-and-white scan (filled in below with a 1-bit image)
p = doc.new_page(width=A4.width, height=A4.height)
p.insert_image(A4, filename=os.path.join(FIX, 'notice.jpg'))
# 5: text and a small photo
p = doc.new_page(width=A4.width, height=A4.height)
p.insert_font(fontname='dv', fontfile=SANS)
p.insert_text((72, 100), 'Báo cáo có ảnh nhỏ: không phải ảnh quét.', fontname='dv', fontsize=16)
p.insert_image(pymupdf.Rect(72, 130, 272, 263), filename=os.path.join(FIX, '..', 'photo.jpg'))
doc.subset_fonts()
buf = io.BytesIO()
doc.save(buf, garbage=3, deflate=True)

# page 4's picture as 1 bit per pixel (PyMuPDF would store it as 8-bit grey)
pdf = pikepdf.open(io.BytesIO(buf.getvalue()))
truth = Image.open(os.path.join(FIX, 'notice-truth.png')).convert('L')
bits = truth.point(lambda v: 255 if v > 160 else 0).convert('1')
page4 = pdf.pages[3]
name, xobj = next(iter(page4.Resources.XObject.items()))
w, h = bits.size
raw = np.packbits(np.asarray(bits, dtype=np.uint8) > 0, axis=1).tobytes()
img = pikepdf.Stream(pdf, raw)
img.Type = pikepdf.Name.XObject
img.Subtype = pikepdf.Name.Image
img.Width, img.Height = w, h
img.ColorSpace = pikepdf.Name.DeviceGray
img.BitsPerComponent = 1
img.write(__import__('zlib').compress(raw), filter=pikepdf.Name.FlateDecode)
page4.Resources.XObject[name] = img
pdf.save(OUT, deterministic_id=True)
print('wrote', OUT, os.path.getsize(OUT), 'bytes')
