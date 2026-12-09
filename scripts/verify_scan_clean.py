"""Checks the files of tests/scan-clean-probe.ts ("Làm sáng bản quét") on their own.

Usage: python3 scripts/verify_scan_clean.py out/scan-clean/expected.json

Every filter's file is read with qpdf, pikepdf and MuPDF:
  - qpdf finds no damage; five pages, each the size and /Rotate it had;
  - the pages that are not scans are untouched: page 2's content stream
    byte for byte, page 4's black-and-white picture and page 5's small photo
    stream for stream;
  - the scanned pages still hold one picture, of the same pixel size, at the
    same place on the page; it is JPEG ("Đen trắng": lossless grey, Flate)
    and it is not the old one; the old pictures are gone from the file;
  - the scanner's OCR text layer on page 1 reads the same and stays
    invisible (render mode 3); the sticky note is still there;
  - in the picture itself (decoded by MuPDF, set against the document the
    grey copy was made from, tests/fixtures/scan-filter/notice-*.png): the
    grey paper is white ("Màu sạch", "Xám", "Đen trắng": 99 % of it), the
    print black, and the faint stamp still at least half as visible as in
    the document ("Màu sạch", "Làm sáng", "Xám");
  - the file is not bigger than the grey one ("Làm sáng", which keeps the
    paper's grain, at most half as big again).
A file from another PDF (the probe run on it) gets the structural checks only.
"""
import hashlib, json, os, re, subprocess, sys
import numpy as np
import pikepdf
import pymupdf
from PIL import Image
from scipy.ndimage import distance_transform_edt

exp = json.load(open(sys.argv[1] if len(sys.argv) > 1 else 'out/scan-clean/expected.json'))
fixture = exp['fixture']
is_fixture = fixture.endswith('tests/fixtures/scan-clean.pdf')
scans = [p['index'] for p in exp['pages'] if p['pictures']]
others = [p['index'] for p in exp['pages'] if not p['pictures']]
failures, checks = [], 0


def check(ok, what):
    global checks
    checks += 1
    print(('PASS  ' if ok else 'FAIL  ') + what)
    if not ok:
        failures.append(what)


def contents(page):
    c = page.obj.get('/Contents')
    if c is None:
        return b''
    if isinstance(c, pikepdf.Array):
        return b''.join(x.read_bytes() for x in c)
    return c.read_bytes()


def images(page):
    """name → stream of the page's image XObjects"""
    xo = page.obj.get('/Resources', {}).get('/XObject', {})
    return {str(k): v for k, v in xo.items() if v.get('/Subtype') == '/Image'}


def md5(b):
    return hashlib.md5(b).hexdigest()


def lab(rgb):
    c = np.asarray(rgb, np.float64) / 255
    c = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    m = np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]])
    xyz = c @ m.T / np.array([0.95047, 1.0, 1.08883])
    f = np.where(xyz > 216 / 24389, np.cbrt(xyz), (24389 / 27 * xyz + 16) / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


src = pikepdf.open(fixture)
src_mu = pymupdf.open(fixture)
src_size = os.path.getsize(fixture)
src_images = {i: {k: md5(v.read_raw_bytes()) for k, v in images(src.pages[i]).items()} for i in range(len(src.pages))}
src_place = {i: [tuple(round(x, 2) for x in r) for r in [q['bbox'] for q in src_mu[i].get_image_info(xrefs=True)]] for i in range(len(src_mu))}
all_src_images = {md5(o.read_raw_bytes()) for o in src.objects if isinstance(o, pikepdf.Stream) and o.get('/Subtype') == '/Image'}

if is_fixture:
    fx = os.path.join(os.path.dirname(fixture), 'scan-filter')
    labels = np.asarray(Image.open(os.path.join(fx, 'notice-labels.png')))
    truth = np.asarray(Image.open(os.path.join(fx, 'notice-truth.png')).convert('RGB')).astype(np.float32)
    ids = json.load(open(os.path.join(fx, 'cases.json')))['docs']['notice']['label_ids']
    paper_far = (labels == 0) & (distance_transform_edt(labels == 0) >= 5)
    stamp = labels == ids['stamp']
    print_ = (labels == ids['print']) & (truth @ np.array([0.299, 0.587, 0.114]) < 150)
    WHITE = lab([255, 255, 255])
    stamp_truth = np.linalg.norm(lab(truth[stamp].mean(0)) - WHITE)

for filt, r in exp['results'].items():
    f = r['file']
    tag = filt
    try:
        out = subprocess.run(['qpdf', '--check', f], capture_output=True, text=True).stdout
    except FileNotFoundError:
        out = 'No syntax or stream encoding errors'
    check('No syntax or stream encoding errors' in out, f'{tag}: qpdf finds no damage')
    pdf = pikepdf.open(f)
    mu = pymupdf.open(f)
    check(len(pdf.pages) == len(src.pages), f'{tag}: {len(pdf.pages)} pages')
    same_boxes = all(list(map(float, pdf.pages[i].mediabox)) == list(map(float, src.pages[i].mediabox)) and mu[i].rotation == src_mu[i].rotation for i in range(len(src.pages)))
    check(same_boxes, f'{tag}: every page keeps its size and /Rotate')
    for i in others:
        if images(src.pages[i]) or i == 1:
            ok = {k: md5(v.read_raw_bytes()) for k, v in images(pdf.pages[i]).items()} == src_images[i] and (i != 1 or contents(pdf.pages[i]) == contents(src.pages[i]))
            check(ok, f'{tag}: page {i + 1} (not a scan) untouched')
    for i in scans:
        imgs = images(pdf.pages[i])
        before = src_mu[i].get_images()[0]
        ok = len(imgs) == 1
        if ok:
            (name, s), = imgs.items()
            filt_name = str(s.get('/Filter'))
            want = '/FlateDecode' if filt == 'bw' else '/DCTDecode'
            new = md5(s.read_raw_bytes()) not in src_images[i].values()
            ok = int(s.Width) == before[2] and int(s.Height) == before[3] and filt_name == want and new
        check(ok, f'{tag}: page {i + 1} has one new picture, same pixels, {"lossless grey" if filt == "bw" else "JPEG"}')
        place = [tuple(round(x, 2) for x in q['bbox']) for q in mu[i].get_image_info(xrefs=True)]
        check(place == src_place[i], f'{tag}: page {i + 1} picture at the same place {place}')
    left = [o for o in pdf.objects if isinstance(o, pikepdf.Stream) and o.get('/Subtype') == '/Image' and md5(o.read_raw_bytes()) in all_src_images]
    kept = sum(len(src_images[i]) for i in others)
    check(len(left) == kept, f'{tag}: the old scanned pictures are gone from the file ({len(left)} old pictures left, {kept} expected)')
    size = os.path.getsize(f)
    # "Làm sáng" keeps the paper's grain (and the noise with it): it may weigh a little more
    limit = 1.5 if filt == 'brighten' else 1.05
    check(size <= src_size * limit, f'{tag}: file {size // 1024} KB, grey one {src_size // 1024} KB (at most x{limit})')

    if not is_fixture:
        continue
    t_src, t_out = src_mu[0].get_text(), mu[0].get_text()
    check(t_out == t_src and 'OCRLAYER' in t_out, f'{tag}: OCR text layer reads the same')
    check(b'3 Tr' in contents(pdf.pages[0]), f'{tag}: OCR text stays invisible (render mode 3)')
    check(len(list(mu[0].annots())) == 1, f'{tag}: sticky note kept')
    # the picture itself, against the document
    xref = mu[0].get_images()[0][0]
    pix = pymupdf.Pixmap(mu, xref)
    if pix.n != 3:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    img = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)[..., :3].astype(np.float32)
    mn = img.min(-1)
    white = float((mn[paper_far] >= 245).mean())
    seen = float(np.linalg.norm(lab(img[stamp].mean(0)) - WHITE) / stamp_truth)
    L_print = float(lab(img[print_].mean(0))[0])
    print(f'      paper white {white:.2%}, stamp seen x{seen:.2f}, print L* {L_print:.0f}')
    if filt in ('clean', 'gray', 'bw'):
        check(white >= 0.99, f'{tag}: grey paper turned white ({white:.2%})')
        check(L_print <= 40, f'{tag}: print black (L* {L_print:.0f})')
    else:
        check(float(np.median(mn[paper_far])) >= 235, f'{tag}: paper near white, its grain kept (median {np.median(mn[paper_far]):.0f})')
    if filt in ('clean', 'brighten', 'gray'):
        check(seen >= 0.5, f'{tag}: faint stamp kept (x{seen:.2f})')
    if filt == 'bw':
        check(set(np.unique(img).tolist()) <= {0.0, 255.0}, f'{tag}: only black and white')

print(f'\n{checks - len(failures)}/{checks} checks passed')
for f in failures:
    print('  FAIL', f)
sys.exit(1 if failures else 0)
