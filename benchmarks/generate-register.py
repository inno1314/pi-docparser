"""Rebuild the fixed 120-page pagination fixture with ReportLab (no plugin calls)."""

from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen.canvas import Canvas


out = Path(__file__).with_name('corpus') / 'register.pdf'
out.parent.mkdir(parents=True, exist_ok=True)
pdf = Canvas(str(out), pagesize=letter, invariant=True, pageCompression=True)
pdf.setTitle('Dispatch register | Synthetic benchmark')
pdf.setAuthor('DocParser fixtures')
routes = ['Reykjavik', 'Glasgow', 'Lisbon', 'Marseille', 'Bergen', 'Tallinn']
for page in range(1, 121):
    pdf.setFillColor(HexColor('#154138'))
    pdf.setFont('Helvetica-Bold', 11)
    pdf.drawString(48, 738, 'NORTH QUAY    /    OPERATIONS')
    pdf.drawRightString(564, 738, f'LOG    {page:03d} / 120')
    pdf.setFont('Helvetica-Bold', 24)
    pdf.drawString(48, 681, f'Dispatch record {page:03d}')
    pdf.setFillColor(HexColor('#273843'))
    pdf.setFont('Helvetica', 12)
    pdf.drawString(48, 644, f'Route {page:03d}: {routes[page % 6]} to {routes[(page + 1) % 6]}.')
    pdf.drawString(48, 622, 'Only release the shipment after all crate labels have been checked.')
    for i, label in enumerate(['Crate', 'Manifest', 'Weight (kg)', 'Status']):
        pdf.setFont('Helvetica-Bold', 11)
        pdf.drawString(48 + 129 * i, 570, label)
    pdf.setFont('Helvetica', 11)
    for row in range(12):
        n = (page - 1) * 12 + row
        y = 543 - row * 28
        if row % 2 == 0:
            pdf.setFillColor(HexColor('#EDF3F1'))
            pdf.rect(40, y - 7, 530, 24, fill=1, stroke=0)
        pdf.setFillColor(HexColor('#273843'))
        for col, value in enumerate([f'NQ-{n:04d}', f'M{1000+n}', str(53 + n % 127),
                                     'Recheck' if n % 47 == 0 else 'Verified']):
            pdf.drawString(48 + 129 * col, y, value)
    pdf.setFont('Helvetica', 12)
    pdf.drawString(48, 147, f'Dispatch receipt {page:03d} needs a signature from the receiving terminal.')
    if page in (7, 101, 120):
        pdf.drawString(48, 117, 'Inspection required before departure.')
    pdf.showPage()
pdf.save()
