"""
Generate REAL documents of each extractable type (plan task 3.2).

The Done-when is "one real file of each type produces readable body text", so
the fixtures must be genuinely produced by the tools that make that format -
not a renamed text file. python-docx writes the .docx, openpyxl the .xlsx,
reportlab the .pdf.

They are written into the watched folder so ingest picks them up, and they are
deleted and regenerated on every run so the content hash stays deterministic.
"""
import pathlib

WATCH = pathlib.Path(__file__).resolve().parent / "server" / ".data" / "watch"

DOCX = """Vendor Onboarding Checklist

Every new RFQ vendor must complete these steps before their first quotation is
accepted into the pipeline.

1. Signed master services agreement filed with Operations.
2. Banking details verified by Finance against the remittance letter.
3. Compliance questionnaire reviewed by the legal team.
4. Sandbox credentials issued for the vendor portal.

Median turnaround for a completed onboarding is 4.2 days. Escalations go to the
Operations group when a step has been open for more than two working days.
"""

XLSX_ROWS = [
    ["Stage", "Count", "Median days"],
    ["Qualification", "18", "3.1"],
    ["Proposal", "11", "5.4"],
    ["Negotiation", "7", "8.9"],
    ["Closed Won", "12", "14.0"],
]

PDF_LINES = [
    "Q3 Procurement Policy Supplement",
    "",
    "Purchase orders above 5,00,000 INR require two independent approvals.",
    "Quotations older than thirty days must be refreshed before acceptance.",
    "The vendor pricing policy caps indexation at six percent per financial year.",
    "",
    "Requests for exception are routed to the Finance group and recorded in the",
    "audit trail with the requester identity and the reason for the exception.",
]


def main() -> None:
    WATCH.mkdir(parents=True, exist_ok=True)
    # Sub-folders too: on a fresh clone only .data/ exists, so the writers below
    # would fail on a missing parent. A fixture generator must work from zero.
    (WATCH / "Operations" / "FY27").mkdir(parents=True, exist_ok=True)
    (WATCH / "Sales").mkdir(parents=True, exist_ok=True)

    # ---- .docx
    from docx import Document

    d = Document()
    for para in DOCX.strip().split("\n"):
        d.add_paragraph(para)
    d.save(WATCH / "Operations" / "FY27" / "Vendor_Onboarding_Checklist.docx")

    # ---- .xlsx
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "Pipeline"
    for row in XLSX_ROWS:
        ws.append(row)
    ws2 = wb.create_sheet("Notes")
    ws2["A1"] = "Figures exclude the two opportunities still in legal review."
    wb.save(WATCH / "Sales" / "Pipeline_Quarter.xlsx")

    # ---- .pdf
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.units import mm
    from reportlab.pdfgen import canvas

    pdf = WATCH / "Operations" / "FY27" / "Policy_Supplement.pdf"
    c = canvas.Canvas(str(pdf), pagesize=A4)
    y = A4[1] - 25 * mm
    c.setFont("Helvetica-Bold", 13)
    c.drawString(20 * mm, y, PDF_LINES[0])
    y -= 9 * mm
    c.setFont("Helvetica", 10)
    for line in PDF_LINES[1:]:
        c.drawString(20 * mm, y, line)
        y -= 6 * mm
    c.showPage()
    c.save()

    for name in (
        "Operations/FY27/Vendor_Onboarding_Checklist.docx",
        "Sales/Pipeline_Quarter.xlsx",
        "Operations/FY27/Policy_Supplement.pdf",
    ):
        p = WATCH / name
        print(f"  {p.stat().st_size:>8,} B  {name}")


if __name__ == "__main__":
    main()
