#!/usr/bin/env python3
"""Regenerate the original PDF and image fixtures with ReportLab, Pillow and fontTools."""

import argparse
import io
import random
from pathlib import Path

from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont as OutlineFont
from PIL import Image, ImageDraw, ImageFilter, ImageFont
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas


OUT = Path(__file__).resolve().parent / "corpus" / "pdf"
DEFAULT_FONT = Path("/Applications/LibreOffice.app/Contents/Resources/fonts/truetype/DejaVuSans.ttf")
WIDTH, HEIGHT = 612, 792
RASTER_SCALE = 2
FACE = "FixtureSans"
INK = "#17262c"
ACCENT = "#245f68"


def canvas(name):
    pdf = Canvas(str(OUT / name), pagesize=(WIDTH, HEIGHT), invariant=True, pageCompression=True)
    pdf.setAuthor("pi-docparser synthetic corpus")
    return pdf


def wrap(text, width, measure):
    line = ""
    for word in text.split(" "):
        candidate = f"{line} {word}" if line else word
        if line and measure(candidate) > width:
            yield line
            line = word
        else:
            line = candidate
    if line:
        yield line


def label(pdf, text, x, baseline, size=12, color=INK):
    pdf.setFont(FACE, size)
    pdf.setFillColor(color)
    pdf.drawString(x, HEIGHT - baseline, text)


def paragraphs(pdf, texts, x=58, baseline=133, width=496, size=12):
    leading = 1.48 * size
    for text in texts:
        for line in wrap(text, width, lambda line: pdfmetrics.stringWidth(line, FACE, size)):
            label(pdf, line, x, baseline, size)
            baseline += leading
        baseline += 0.58 * leading


def lecture():
    pdf = canvas("lecture-river-scale.pdf")
    label(pdf, "Лекция 04. Как читать речную шкалу", 58, 69, 21, ACCENT)
    # Truth boxes use the visible glyph bounds at the fixed text origins.
    label(pdf, "СТВОР 04", 58, 105, 18)
    paragraphs(pdf, [
        "У Клёнового брода водомерная рейка закреплена на каменной опоре. Нуль водомерной рейки отмечает условную высоту, а не дно реки. Поэтому отсчёт 126 см нельзя принимать за глубину у берега.",
        "Поставьте глаз на высоте воды и подождите, пока пройдёт волна от лодки. Запишите три отсчёта с интервалом 30 секунд. Если край воды качается между делениями, берите середину колебаний, а не самое высокое значение.",
        "Разность читают со знаком: 126 − 131 = −5 см. В журнале слово «убыль» ставят рядом с числом, чтобы не спутать его с отметкой следующего дня. На полях оставьте место для времени наблюдения.",
        "Домашнее задание: объясните, почему два поста на одной реке могут показать разные числа при одинаковом подъёме воды.",
    ], baseline=146)
    pdf.showPage()
    label(pdf, "Лекция 04. Запись после дождя", 58, 69, 21, ACCENT)
    label(pdf, "ПОСТ 17", 58, 105, 18)
    paragraphs(pdf, [
        "После ночного дождя старое русло заполнилось не сразу. Дежурная пришла к водомерной рейке в 07:10 и повторила измерение в 07:40. До полудня она не переносила нуль шкалы, хотя нижние деления покрыла глина.",
        "На схеме серая полоса шириной 2–3 м отмечает место, где нельзя стоять во время отсчёта. В тетради рядом с отметкой 131 см записали ветер и время прохода лодки. На следующий день эти записи помогли объяснить короткий скачок.",
        "Резервная метка на опоре выше нуля на 28 см. Если водомерная рейка сместится, сначала проверьте расстояние до резервной метки, а потом начните новую строку журнала.",
    ], baseline=146)
    pdf.save()


def identifiers():
    pdf = canvas("identifier-notes.pdf")
    label(pdf, "Blue drawer label register", 58, 69, 21, ACCENT)
    label(pdf, "COVE-418", 58, 105, 18)
    paragraphs(pdf, [
        "The label above belongs to the blue drawer. The slip inside the grey drawer reads СOVE-418; its first letter is Cyrillic. Keep the two records separate when copying them into the register.",
        "A short runner carries QUAY-52. A narrow paper sleeve reads QUAY‑52. The dial log uses QUAY–52 for a span, QUAY—52 in its margin and QUAY−52 in a subtraction note. Write the mark you see, even when the drawer closes over one end.",
        "The lower shelf has tag COVE-41B and the spare tray has tag COVE-4I8. A ticket marked LOCK-0O has a zero before the letter O. A ticket marked LOCK-O0 reverses them.",
        "The lunch slip says café on the front and café on the carbon copy. The clerk wrote pin+clip on the envelope. Neither mark means that the drawer contains a spare spring.",
    ], baseline=146)
    pdf.save()


def columns():
    pdf = canvas("columns-shift-guide.pdf")
    label(pdf, "West gate shift guide", 58, 69, 21, ACCENT)
    left = [
        "The morning keeper lifts the west latch after the first delivery. Leave the east chain in place until the cart is on level ground.",
        "Take the red chalk from the tray and draw one short line beside the hinge. If the mark rubs off, note the time on the route card.",
        "Return the route card to the small drawer before visiting the yard. The closing keeper checks the latch against that card.",
    ]
    right = [
        "Вечерний обход начинают у сарая. Дежурный берёт ключ с синей биркой и оставляет второй ключ в ящике у двери.",
        "После осмотра ворот мел убирают с подоконника. Если на пороге осталась вода, отметьте её уровень на обороте карточки.",
        "В конце обхода закрывают ставни. Карточку кладут под план двора, чтобы утром её не унесли вместе с почтой.",
    ]
    pdf.setStrokeColor("#a1b3b7")
    pdf.line(306, HEIGHT - 107, 306, HEIGHT - 470)
    label(pdf, "Morning latch", 58, 125, 15, ACCENT)
    label(pdf, "Вечерний обход", 328, 125, 15, ACCENT)
    # Paint across the gutter so PDF stream order cannot stand in for reading order.
    for baseline, english, russian in zip((159, 266, 373), left, right):
        paragraphs(pdf, [english], 58, baseline, 226, 11)
        paragraphs(pdf, [russian], 328, baseline, 226, 11)
    label(pdf, "Route card W7", 58, 517, 11)
    pdf.save()


def table():
    pdf = canvas("table-pump-readings.pdf")
    label(pdf, "Workshop pressure readings", 58, 69, 21, ACCENT)
    paragraphs(pdf, [
        "The bench gauge was read before and after each valve opened. A negative loss means the pressure rose. All readings use the same gauge.",
    ], baseline=106)
    rows = [
        ("Valve", "Start, kPa", "End, kPa", "Loss, kPa"),
        ("A12", "104.0", "98.5", "5.5"),
        ("A21", "96.0", "96.5", "−0.5"),
        ("B07", "112.5", "110.0", "2.5"),
        ("B70", "101.0", "100.5", "0.5"),
        ("C03", "89.5", "89.5", "0.0"),
    ]
    pdf.setFillColor("#e8eff0")
    pdf.rect(58, HEIGHT - 203, 496, 29, fill=1, stroke=0)
    pdf.setStrokeColor("#a1b3b7")
    for x in (58, 156, 293, 422, 554):
        pdf.line(x, HEIGHT - 174, x, HEIGHT - 348)
    for row in range(len(rows) + 1):
        y = HEIGHT - 174 - 29 * row
        pdf.line(58, y, 554, y)
    for row, values in enumerate(rows):
        for x, value in zip((72, 173, 310, 439), values):
            label(pdf, value, x, 193 + 29 * row)
    paragraphs(pdf, [
        "Valve A21 was checked twice because its handle stuck before the first reading. The log shows the second run. The two B valves feed separate pipes.",
    ], baseline=391)
    pdf.save()


class GlyphPath(BasePen):
    def __init__(self, glyphs):
        super().__init__(glyphs)
        self.commands = []

    def _emit(self, operator, *points):
        numbers = " ".join(f"{coordinate:.4f}" for point in points for coordinate in point)
        self.commands.append(f"{numbers} {operator}" if numbers else operator)

    def _moveTo(self, point):
        self._emit("m", point)

    def _lineTo(self, point):
        self._emit("l", point)

    def _curveToOne(self, first, second, end):
        self._emit("c", first, second, end)

    def _closePath(self):
        self._emit("h")


def pdf_stream(data):
    return f"<< /Length {len(data)} >>\nstream\n{data}\nendstream"


def write_pdf(path, objects):
    data = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{index} 0 obj\n{obj}\nendobj\n".encode("ascii"))
    xref = len(data)
    data.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for offset in offsets:
        data.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    data.extend(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode("ascii"))
    path.write_bytes(data)


def legacy(font_path):
    texts = [
        "Ёмкость у Мельничного пруда опорожняют по четвергам. Сначала смотритель ставит деревянный лоток под нижний кран и проверяет, свободен ли желоб у стены.",
        "Когда струя ослабеет, подождите одну минуту. Затем снимите сетку, промойте её в ведре и верните на место. Не закрывайте кран, пока в лотке остаются листья.",
        "В журнале запишите время слива и цвет воды. Если на дне есть песок, возьмите пробу в банку и приклейте бумажную бирку. Отнесите банку мастеру до обеда.",
    ]
    lines = [(58, 69, 21, "Журнал старой насосной")]
    baseline = 117
    for text in texts:
        for line in wrap(text, 496, lambda line: pdfmetrics.stringWidth(line, FACE, 12)):
            lines.append((58, baseline, 12, line))
            baseline += 18
        baseline += 12
    encoded = [(x, y, size, line.encode("cp1251")) for x, y, size, line in lines]
    used = sorted({byte for _, _, _, line in encoded for byte in line})

    # The bytes are CP1251, but the simple PDF font declares WinAnsi and has no
    # ToUnicode map. Embedded outlines still paint the intended Cyrillic text.
    names = pdfmetrics.getEncoding("WinAnsiEncoding").vector
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {WIDTH} {HEIGHT}] "
        "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        "",  # Font dictionary, filled after the glyph streams have object numbers.
        pdf_stream("\n".join(f"BT /F1 {size} Tf 1 0 0 1 {x} {HEIGHT - y} Tm <{line.hex()}> Tj ET"
                             for x, y, size, line in encoded)),
    ]
    procedures = []
    widths = {}
    with OutlineFont(font_path) as font:
        glyphs = font.getGlyphSet()
        cmap = font.getBestCmap()
        head = font["head"]
        unit = 1 / head.unitsPerEm
        font_box = f"{head.xMin} {head.yMin} {head.xMax} {head.yMax}"
        for code in used:
            glyph = glyphs[cmap[ord(bytes([code]).decode("cp1251"))]]
            path = GlyphPath(glyphs)
            glyph.draw(path)
            widths[code] = glyph.width
            procedures.append(f"/{names[code]} {len(objects) + 1} 0 R")
            paint = [*path.commands, "f"] if path.commands else []
            objects.append(pdf_stream("\n".join([f"{glyph.width} 0 d0", *paint])))
    widths_array = " ".join(str(widths.get(code, 0)) for code in range(used[0], used[-1] + 1))
    objects[3] = (
        f"<< /Type /Font /Subtype /Type3 /FontBBox [{font_box}] /FontMatrix [{unit:.12f} 0 0 {unit:.12f} 0 0] "
        f"/Encoding /WinAnsiEncoding /FirstChar {used[0]} /LastChar {used[-1]} /Widths [{widths_array}] "
        f"/CharProcs << {' '.join(procedures)} >> /Resources << >> >>"
    )
    write_pdf(OUT / "legacy-pump-journal.pdf", objects)


def raster(font_path, title, texts):
    scale = RASTER_SCALE
    page = Image.new("L", (WIDTH * scale, HEIGHT * scale), 250)
    draw = ImageDraw.Draw(page)
    heading = ImageFont.truetype(str(font_path), 23 * scale)
    body = ImageFont.truetype(str(font_path), 14 * scale)
    draw.text((58 * scale, 59 * scale), title, font=heading, fill=32, anchor="lt")
    draw.line((58 * scale, 95 * scale, 554 * scale, 95 * scale), fill=130, width=2)
    y = 123 * scale
    for text in texts:
        for line in wrap(text, 496 * scale, body.getlength):
            draw.text((58 * scale, y), line, font=body, fill=37, anchor="lt")
            y += 22 * scale
        y += 13 * scale
    return page


def raster_pdf(name, image, footer=None):
    pdf = canvas(name)
    if footer:
        image = image.crop((0, 0, image.width, 710 * RASTER_SCALE))
    data = io.BytesIO()
    image.save(data, format="JPEG", quality=89, optimize=True)
    height = image.height / RASTER_SCALE
    pdf.drawImage(ImageReader(data), 0, HEIGHT - height, width=WIDTH, height=height)
    if footer:
        label(pdf, footer, 58, 754, 12)
    pdf.save()


def scans(font_path):
    raster_pdf("scan-ferry-notice.pdf", raster(font_path, "Ferry landing notice", [
        "On Tuesday the small ferry leaves from the shelter with the green roof. Walk past the dry fountain and wait beside the painted bench until the keeper opens the gate.",
        "Take one paper ticket for each bicycle. Put the ticket in your coat pocket before crossing the ramp. The keeper counts tickets near the mooring post and leaves the gate open until the ramp is clear.",
        "The first departure is at 08:15. If the landing is flooded, the keeper hangs a yellow board on the fence. The notice inside the shelter lists the next departure.",
    ]))

    page = raster(font_path, "Записка из переплётной", [
        "Переплётчик оставил две тетради на верхней полке. У одной отошла обложка, а у другой порвалась нитка у сгиба. Положите между ними лист серой бумаги, чтобы не перепутать работу.",
        "К обеду нужно нарезать узкие полоски ткани. Когда клей подсохнет, прижмите края гладкой дощечкой. Не кладите дощечку на свежую надпись, иначе буквы отпечатаются на ткани.",
        "На корешке синей тетради карандашом написано «Липа». Вторую тетрадь вернут в читальный зал после четверга. Квитанция осталась в жестяной коробке у окна.",
    ])
    # Simulate a skewed, low-resolution photocopy with contrast loss and paper speckle.
    page = page.rotate(1.7, resample=Image.Resampling.BICUBIC, fillcolor=250)
    page = page.resize((850, 1100), Image.Resampling.LANCZOS).filter(ImageFilter.GaussianBlur(0.55))
    page = page.point(lambda pixel: 102 + pixel * 0.55)
    randomizer = random.Random(4607)
    draw = ImageDraw.Draw(page)
    for _ in range(2450):
        x, y = randomizer.randrange(page.width), randomizer.randrange(page.height)
        draw.point((x, y), fill=min(page.getpixel((x, y)), randomizer.randrange(166, 236)))
    page.save(OUT / "scan-bindery-copy.jpg", quality=52, optimize=True, dpi=(100, 100))

    page = raster(font_path, "Greenhouse evening round", [
        "The runner waters the two seed trays on the lower bench and leaves the empty can by the tap. The tray of sorrel stays dry until the morning round.",
        "Open the small roof vent before closing the side door. The paper strip tied to the handle shows whether the vent is moving. If the strip hangs still, check the wooden stop.",
        "Write the temperature on the slate beside the steps. Do not copy yesterday's value from the corner of the board. The slate must be blank before the next shift begins.",
    ])
    raster_pdf("mixed-greenhouse-round.pdf", page, "Archive footer GATE-706")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--font", type=Path, default=DEFAULT_FONT, help="path to DejaVuSans.ttf")
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    pdfmetrics.registerFont(TTFont(FACE, str(args.font)))
    lecture()
    identifiers()
    columns()
    table()
    legacy(args.font)
    scans(args.font)


if __name__ == "__main__":
    main()
