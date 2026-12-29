"""Publish a fresh, standalone workbook and the complete cell text for review."""
from datetime import date, datetime
from hashlib import sha256
import json
import re
from pathlib import Path
import sys
import zipfile

from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, LineChart, PieChart, Reference
from openpyxl.chart.data_source import AxDataSource, NumRef, StrRef
from openpyxl.chart.series import SeriesLabel
from openpyxl.formula import Tokenizer
from openpyxl.formula.tokenizer import TokenizerError
from openpyxl.styles import Font, PatternFill
from openpyxl.styles.numbers import BUILTIN_FORMATS
from openpyxl.utils import get_column_letter
from openpyxl.utils.cell import range_boundaries, range_to_tuple
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.table import Table, TableStyleInfo


# Rebuild formulas only from local cell references, scalar operands and ordinary
# calculation functions. The published workbook contains no links or macros.
functions = set("SUM SUMIF SUMIFS AVERAGE MIN MAX COUNT COUNTA COUNTIF COUNTIFS IF IFERROR AND OR NOT ROUND ROUNDUP ROUNDDOWN ABS MOD DATE YEAR MONTH DAY WEEKDAY TODAY".split())
cell_range = re.compile(r"\$?[A-Z]{1,3}\$?[1-9][0-9]{0,6}(:\$?[A-Z]{1,3}\$?[1-9][0-9]{0,6})?", re.I)
format_codes = set(BUILTIN_FORMATS.values()) | {"yyyy-mm-dd", "yyyy-mm-dd hh:mm", "yyyy-mm-dd hh:mm:ss", "mm/dd/yyyy", "m/d/yyyy", "dd/mm/yyyy", "mmm d, yyyy"}
currency_format = re.compile(r'(?:[$€£¥]|"[$€£¥]"|\[\$[$€£¥](?:-[0-9A-Fa-f]+)?\]) ?[#,]*0+(?:\.0+)?')
review_text_limit = 32000
feature_text_limit = 12000
max_row, max_column = 5000, 128


class FormulaReviewError(ValueError):
    pass


def local_reference(value, sheets):
    if cell_range.fullmatch(value):
        return True
    sheet, separator, address = value.rpartition("!")
    if not separator or not cell_range.fullmatch(address):
        return False
    if re.fullmatch(r"'(?:[^']|'')+'", sheet):
        sheet = sheet[1:-1].replace("''", "'")
    elif not re.fullmatch(r"[\w.]+", sheet):
        return False
    # Excel uses these characters to address external workbooks, DDE and 3-D ranges.
    return not any(c in sheet for c in "[]:|") and sheet.casefold() in sheets


def local_formula(value, sheets):
    if not isinstance(value, str):
        return False
    try:
        tokens = Tokenizer(value).items
    except TokenizerError:
        return False
    for token in tokens:
        if token.type == "FUNC" and token.subtype == "OPEN":
            if token.value[:-1].upper() not in functions:
                return False
        elif token.type == "OPERAND" and token.subtype == "RANGE":
            if not local_reference(token.value, sheets):
                return False
        elif token.type not in {"OPERAND", "FUNC", "PAREN", "OPERATOR-INFIX",
                                "OPERATOR-PREFIX", "OPERATOR-POSTFIX", "SEP", "WHITE-SPACE"}:
            return False
    return True


def sheet_range(address):
    if not isinstance(address, str) or not cell_range.fullmatch(address):
        return None
    left, top, right, bottom = range_boundaries(address)
    return (left, top, right, bottom) if 1 <= left <= right <= max_column and 1 <= top <= bottom <= max_row else None


def chart_reference(source, workbook):
    if not source or not source.f or len(source.f) > 100:
        return None
    try:
        sheet, (left, top, right, bottom) = range_to_tuple(source.f)
    except ValueError:
        return None
    if sheet not in workbook or not (1 <= left <= right <= max_column and 1 <= top <= bottom <= max_row):
        return None
    if left != right and top != bottom:
        return None
    return Reference(workbook[sheet], min_col=left, min_row=top, max_col=right, max_row=bottom)


def chart_label(title):
    rich = title and title.tx and title.tx.rich
    if not rich:
        return ""
    return " ".join("".join(run.t or "" for run in paragraph.r) for paragraph in rich.p).strip()[:240]


def rebuild_chart(source, workbook, target, features):
    if type(source) not in {BarChart, LineChart, PieChart} or len(source._charts) != 1 or not 1 <= len(source.series) <= 8:
        return False
    output = type(source)()
    annotations = []
    title = chart_label(source.title)
    if title:
        output.title = title
        annotations.append(title)
    if isinstance(source, BarChart):
        output.type = source.type
        output.grouping = source.grouping
        output.overlap = source.overlap
    if isinstance(source, (BarChart, LineChart)):
        for axis in ("x_axis", "y_axis"):
            axis_title = chart_label(getattr(source, axis).title)
            if axis_title:
                getattr(output, axis).title = axis_title
                annotations.append(axis_title)
    for series in source.series:
        values = chart_reference(series.val and series.val.numRef, workbook)
        if not values:
            return False
        output.add_data(values, from_rows=values.min_row == values.max_row)
        added = output.series[-1]
        annotations.append(str(values))
        if series.cat:
            data = series.cat.strRef or series.cat.numRef
            categories = chart_reference(data, workbook)
            if not categories:
                return False
            source_ref = {"strRef": StrRef(f=str(categories))} if series.cat.strRef else {"numRef": NumRef(f=str(categories))}
            added.cat = AxDataSource(**source_ref)
            annotations.append(str(categories))
        if series.tx:
            label_cell = chart_reference(series.tx.strRef, workbook)
            if label_cell and len(label_cell) == 1:
                added.tx = SeriesLabel(strRef=StrRef(f=str(label_cell)))
                annotations.append(str(label_cell))
            elif series.tx.v:
                label = series.tx.v[:120]
                added.tx = SeriesLabel(v=label)
                annotations.append(label)
            else:
                return False
    marker = getattr(source.anchor, "_from", None)
    if not marker or not (0 <= marker.col < max_column and 0 <= marker.row < max_row):
        return False
    if not features("charts", "Chart: " + " | ".join(annotations)):
        return False
    target.add_chart(output, get_column_letter(marker.col+1) + str(marker.row+1))
    return True


def rebuild_structures(source, target, workbook, features, omitted):
    # Build only the supported structures from scalar fields and local ranges.
    # Source OOXML relationships, caches and extension parts never enter the download.
    for merge in source.merged_cells.ranges:
        bounds = sheet_range(str(merge))
        if bounds and (bounds[2]-bounds[0]+1)*(bounds[3]-bounds[1]+1) <= 2048 and features("merged ranges"):
            target.merge_cells(str(merge))
        else:
            omitted.add("merged ranges")
    for table in source.tables.values():
        bounds = sheet_range(table.ref)
        headers = [target.cell(bounds[1], col).value for col in range(bounds[0],bounds[2]+1)] if bounds else []
        if (not headers or any(not isinstance(header,str) or not header.strip() for header in headers) or
                len({header.casefold() for header in headers}) != len(headers) or
                not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]{0,63}", table.displayName) or
                table.headerRowCount != 1 or table.totalsRowCount or
                not features("tables", f"Table: {table.displayName} ({table.ref})")):
            omitted.add("tables")
            continue
        safe_table = Table(displayName=table.displayName,ref=table.ref)
        style = table.tableStyleInfo
        if style and style.name and re.fullmatch(r"TableStyle(?:Light|Medium|Dark)\d{1,2}", style.name):
            safe_table.tableStyleInfo = TableStyleInfo(name=style.name,showRowStripes=style.showRowStripes,showColumnStripes=style.showColumnStripes)
        target.add_table(safe_table)
    for validation in source.data_validations.dataValidation:
        criteria = validation.formula1 or ""
        ranges = str(validation.sqref)
        inline = re.fullmatch(r'"[^"\x00-\x1f]{1,253}"',criteria)
        if (validation.type != "list" or not (inline or sheet_range(criteria.removeprefix("="))) or
                not ranges or len(ranges) > 512 or not all(sheet_range(reference) for reference in ranges.split()) or
                not features("dropdowns", f"Dropdown {ranges}: {criteria}")):
            omitted.add("validation rules")
            continue
        target.add_data_validation(DataValidation(type="list", formula1=criteria, sqref=ranges,
            allowBlank=validation.allowBlank, showErrorMessage=True, showDropDown=False))
    for chart in source._charts:
        if not rebuild_chart(chart, workbook, target, features):
            omitted.add("charts")
    if source.conditional_formatting:
        omitted.add("conditional formatting")
    if source._images:
        omitted.add("embedded drawings")


def publish(path):
    with zipfile.ZipFile(path) as archive:
        if len(archive.infolist()) > 1024 or sum(entry.file_size for entry in archive.infolist()) > 24 << 20:
            raise ValueError("Workbook exceeds review limit")
        omitted = set()
        if any(name.startswith(("xl/externalLinks/", "xl/embeddings/")) or name.endswith("vbaProject.bin") for name in archive.namelist()):
            omitted.add("active or external content")

    source = load_workbook(path, keep_links=False)
    output = Workbook()
    output.remove(output.active)
    if source.chartsheets:
        omitted.add("charts")
    review = []
    addressed_review = []
    length = 0
    counts = {}
    annotations = []
    annotation_length = 0

    def features(kind, caption=""):
        nonlocal annotation_length
        if counts.get(kind,0) >= 96 or annotation_length + len(caption) + 1 > feature_text_limit:
            return False
        counts[kind] = counts.get(kind,0)+1
        if caption:
            annotations.append(caption)
            annotation_length += len(caption)+1
        return True

    if not 1 <= len(source.worksheets) <= 24:
        raise ValueError("Unexpected sheet count")
    sheets = {sheet.title.casefold() for sheet in source.worksheets}
    for sheet in source.worksheets:
        if sheet.max_row > max_row or sheet.max_column > max_column:
            raise ValueError("Sheet exceeds review limit")
        target = output.create_sheet(sheet.title)
        review.append(sheet.title)
        addressed_review.append("Sheet: " + sheet.title)
        length += len(sheet.title) + 1
        widths = {}
        for row_number, row in enumerate(sheet.rows, start=1):
            cells = []
            addressed_cells = []
            for col, original in enumerate(row, start=1):
                value = original.value
                if original.data_type == "f" and not local_formula(value, sheets):
                    raise FormulaReviewError("Unsupported workbook formula")
                if original.comment or getattr(original, "hyperlink", None):
                    omitted.add("comments or hyperlinks")
                if value is None:
                    continue
                cell = target.cell(row_number, col, value)
                if isinstance(value, str) and original.data_type != "f":
                    cell.data_type = "s"
                number_format = original.number_format
                if number_format != "General" and (number_format in format_codes or currency_format.fullmatch(number_format)):
                    cell.number_format = number_format
                    counts["formatted cells"] = counts.get("formatted cells",0)+1
                elif number_format != "General":
                    omitted.add("custom cell formats")
                    if isinstance(value, (datetime, date)):
                        cell.number_format = "yyyy-mm-dd hh:mm" if isinstance(value, datetime) and value.time().isoformat() != "00:00:00" else "yyyy-mm-dd"
                if row_number == 1:
                    cell.font = Font(bold=True, color="FFFFFF")
                    cell.fill = PatternFill("solid", fgColor="24546C")
                cells.append(str(value))
                addressed_cells.append(f"{cell.coordinate}: {value}")
                widths[col] = max(widths.get(col, 0), min(68, len(str(value)) + 2))
            if cells:
                line = " | ".join(cells)
                length += len(line) + 1
                if length > review_text_limit:
                    raise ValueError("Workbook exceeds review limit")
                review.append(line)
                addressed_review.append(" | ".join(addressed_cells))
        for col, width in widths.items():
            letter = get_column_letter(col)
            original = sheet.column_dimensions.get(letter)
            target.column_dimensions[letter].width = min(68,max(5,original.width)) if original else max(12,width)
        target.freeze_panes = sheet.freeze_panes if sheet_range(sheet.freeze_panes) else None
    for sheet in source.worksheets:
        rebuild_structures(sheet, output[sheet.title], output, features, omitted)
    source.close()
    output_path = Path(".reviewed.xlsx")
    output_path.unlink(missing_ok=True)
    with output_path.open("xb") as stream:
        output.save(stream)
    detailed_text = "\n".join(addressed_review)
    text = detailed_text if len(detailed_text) <= review_text_limit else "\n".join(review)
    return {"text": text, "sha256": sha256(output_path.read_bytes()).hexdigest(),
            "features": {"counts": counts, "annotations": "\n".join(annotations), "omitted": sorted(omitted)}}


if __name__ == "__main__":
    receipt_path = Path(".reviewed.json")
    receipt_path.unlink(missing_ok=True)
    try:
        receipt = json.dumps(publish(sys.argv[2]), ensure_ascii=False).encode("utf-8")
        with receipt_path.open("xb") as stream:
            stream.write(receipt)
    except FormulaReviewError:
        print(json.dumps({"error": "unsupported_formula"}))
        sys.exit(2)
