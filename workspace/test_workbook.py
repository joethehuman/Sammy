import os
from datetime import date
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.comments import Comment
from openpyxl.formatting.rule import CellIsRule
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.table import Table

from workbook import local_formula, publish


class WorkbookPublication(unittest.TestCase):
    def test_published_file_retains_safe_structures_and_reports_unsupported_rules(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            workbook = Workbook()
            sheet = workbook.active
            sheet.title = 'Household'
            sheet.append(['Item', 'Budget', 'Date', 'Status'])
            sheet.append(['Paper', 6, date(2026,11,28), 'Ordered'])
            sheet.append(['Markers', 10, date(2026,11,29), 'Ready'])
            sheet['B2'].number_format = '$#,##0.00'
            sheet['C2'].number_format = 'yyyy-mm-dd'
            sheet['B4'] = '=SUM(B2:B3)'
            sheet.merge_cells('A6:D6')
            sheet['A6'] = 'Shopping list'
            sheet.freeze_panes = 'A2'
            sheet.column_dimensions['A'].width = 23
            sheet.add_table(Table(displayName='HouseholdBudget',ref='A1:D3'))
            sheet.add_data_validation(DataValidation(type='list', formula1='"Ordered,Ready"', sqref='D2:D3'))
            sheet.conditional_formatting.add('B2:B3', CellIsRule(operator='greaterThan',formula=['5']))
            chart = BarChart()
            chart.title = 'Supply budget'
            chart.x_axis.title = 'Supply'
            chart.add_data(Reference(sheet,min_col=2,min_row=1,max_row=3), titles_from_data=True)
            chart.set_categories(Reference(sheet,min_col=1,min_row=2,max_row=3))
            sheet.add_chart(chart,'F2')
            workbook.save(path / 'work.xlsx')
            subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('workbook.py').resolve()),
                            'workbook', 'work.xlsx'], cwd=path, check=True, capture_output=True, timeout=15)
            result = json.loads((path / '.reviewed.json').read_bytes())
            rebuilt = load_workbook(path / '.reviewed.xlsx').active
            self.assertEqual(rebuilt['B4'].value,'=SUM(B2:B3)')
            self.assertEqual(rebuilt['B2'].number_format,'$#,##0.00')
            self.assertEqual(rebuilt['C2'].number_format,'yyyy-mm-dd')
            self.assertIn('A6:D6', rebuilt.merged_cells)
            self.assertEqual(rebuilt.freeze_panes,'A2')
            self.assertEqual(rebuilt.column_dimensions['A'].width,23)
            self.assertEqual(rebuilt.tables['HouseholdBudget'].ref,'A1:D3')
            self.assertEqual(rebuilt.data_validations.dataValidation[0].formula1,'"Ordered,Ready"')
            self.assertEqual(rebuilt._charts[0].series[0].val.numRef.f,"'Household'!$B$2:$B$3")
            self.assertEqual(rebuilt._charts[0].series[0].cat.numRef.f,"'Household'!$A$2:$A$3")
            self.assertEqual(result['features']['omitted'],['conditional formatting'])
            self.assertEqual(result['features']['counts'],{'charts':1,'tables':1,'dropdowns':1,'merged ranges':1,'formatted cells':3})
            self.assertIn('Supply budget', result['features']['annotations'])

    def test_cli_writes_complete_utf8_review_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            workbook = Workbook()
            value = '\\\"' * 13000 + '🦈' * 3000
            workbook.active['A1'] = value
            workbook.save(path / 'work.xlsx')
            result = subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('workbook.py').resolve()),
                                     'workbook', 'work.xlsx'], cwd=path, check=True, capture_output=True, timeout=15)
            receipt = (path / '.reviewed.json').read_bytes()
            self.assertEqual(result.stdout, b'')
            self.assertGreater(len(receipt), 48000)
            self.assertIn(value, json.loads(receipt)['text'])
            self.assertEqual(json.loads(receipt)['sha256'], sha256((path / '.reviewed.xlsx').read_bytes()).hexdigest())

    def test_publishes_reviewed_values_and_local_calculations(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "work.xlsx"
            workbook = Workbook()
            sheet = workbook.active
            sheet.append(["Hours", "Total"])
            sheet.append([3, "=SUM(A2:A3)"])
            sheet.append([4])
            sheet["A1"].comment = Comment("Unreviewed comment", "Author")
            sheet["A1"].hyperlink = "https://example.com"
            workbook.save(path)
            previous = Path.cwd()
            try:
                os.chdir(folder)
                result = publish(path)
                self.assertIn("=SUM(A2:A3)", result["text"])
                with ZipFile(".reviewed.xlsx") as output:
                    self.assertFalse(any("comment" in name for name in output.namelist()))
                cells = load_workbook(".reviewed.xlsx").active
                self.assertEqual(cells["B2"].value, "=SUM(A2:A3)")
                self.assertIsNone(cells["A1"].hyperlink)
                sheet["B2"] = '=HYPERLINK("https://example.com","Link")'
                workbook.save(path)
                with self.assertRaises(ValueError):
                    publish(path)
            finally:
                os.chdir(previous)

    def test_only_existing_internal_sheets_can_be_referenced(self):
        names = {"stock", "summer stock", "jo's stock"}
        for value in ["=SUM(Stock!D2:D4)", "='Summer Stock'!$C$2+stock!B2", "='Jo''s stock'!A3"]:
            with self.subTest(value=value):
                self.assertTrue(local_formula(value, names))
        for value in ["=Missing!A1", "='[remote.xlsx]Stock'!A1", "=SUM(Stock:Missing!D2:D4)",
                      "=INDIRECT(A1)", "=SUM(InventoryName)", "=cmd|'inventory'!A1"]:
            with self.subTest(value=value):
                self.assertFalse(local_formula(value, names))

    def test_summary_retains_link_to_original_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            previous = Path.cwd()
            try:
                os.chdir(directory)
                book = Workbook()
                stock = book.active
                stock.title = "Stock"
                for quantity in [18, 20, 14]:
                    stock.append([quantity])
                summary = book.create_sheet("Summary")
                summary["A1"] = "=SUM(Stock!A1:A3)"
                book.save("inventory.xlsx")
                result = publish("inventory.xlsx")
                self.assertIn("Sheet: Summary\nA1: =SUM(Stock!A1:A3)", result["text"])
                rebuilt = load_workbook(".reviewed.xlsx")
                self.assertEqual(rebuilt["Summary"]["A1"].value, "=SUM(Stock!A1:A3)")
                self.assertEqual([c.value for c in rebuilt["Stock"]["A"]], [18, 20, 14])
                self.assertEqual(rebuilt["Summary"].max_column, 1)
                # A spreadsheet engine can validate both the original result
                # and the dependency after the source quantity changes.
                if shutil.which("soffice"):
                    profile = (Path(directory) / "office-profile").as_uri()
                    for index, (quantity, expected) in enumerate([(18, 52), (20, 54)]):
                        rebuilt["Stock"]["A1"] = quantity
                        name = f"edited-{index}.xlsx"
                        rebuilt.save(name)
                        subprocess.run(["soffice", "-env:UserInstallation=" + profile,
                                        "--headless", "--convert-to", "xlsx", "--outdir", "recalculated", name],
                                       check=True, capture_output=True, timeout=45)
                        values = load_workbook(Path("recalculated") / name, data_only=True)
                        self.assertEqual(values["Summary"]["A1"].value, expected)
            finally:
                os.chdir(previous)


if __name__ == "__main__":
    unittest.main()
