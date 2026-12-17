/**
 * FILE: routes/user-dashboard/emolument/report-excel.helper.js
 *
 * Shared Excel output for the emolument admin reports (ships, ship users,
 * form listing, progress). Each report controller already builds its rows
 * for the PDF; when the request carries ?format=excel it hands the same
 * rows here instead of rendering the PDF.
 */

"use strict";

const { GenericExcelExporter } = require("../../../controllers/helpers/excel");
const exportFilename = require("../../../controllers/helpers/exportFilename");

function wantsExcel(req) {
  return String(req.query?.format || "").trim().toLowerCase() === "excel";
}

// GenericExcelExporter blanks 0 values; counts should still show "0".
const showZero = (value) => (value === 0 ? "0" : value);

/**
 * @param {import('express').Response} res
 * @param {object}   opts
 * @param {string}   opts.title              Report title
 * @param {Array}    [opts.filterSummary]    [{ label, value }] filters in use
 * @param {string}   [opts.emptyFilterSummary]
 * @param {string}   [opts.preparedBy]
 * @param {Array}    opts.columns            [{ header, key, width, align, numeric, numFmt }]
 * @param {Array}    opts.data               Row objects keyed by column key
 * @param {object}   [opts.totals]           { label, values: { [colIndex1Based]: value } }
 * @param {string}   opts.filename           Base filename (no extension)
 */
async function sendExcelReport(res, opts) {
  const {
    title,
    filterSummary = [],
    emptyFilterSummary = "All records",
    preparedBy,
    columns,
    data,
    totals,
    filename,
  } = opts;

  const filters = filterSummary.length
    ? filterSummary.map((f) => `${f.label}: ${f.value}`).join(" · ")
    : emptyFilterSummary;

  const subtitle = [
    filters,
    `Total: ${data.length.toLocaleString("en-NG")}`,
    preparedBy ? `Prepared by: ${preparedBy}` : null,
    `Generated: ${new Date().toLocaleString("en-GB")}`,
  ]
    .filter(Boolean)
    .join(" | ");

  const exporter = new GenericExcelExporter();
  const workbook = await exporter.createWorkbook({
    title: String(title).toUpperCase(),
    subtitle,
    columns: columns.map((col) =>
      col.numeric
        ? {
            ...col,
            align: col.align || "right",
            numFmt: col.numFmt || "#,##0",
            transform: showZero,
          }
        : col,
    ),
    data,
    totals,
    sheetName: String(title).replace(/[\\/?*[\]:]/g, " ").slice(0, 31),
  });

  return exporter.exportToResponse(
    workbook,
    res,
    await reportFilename(filename, filterSummary, "xlsx"),
  );
}

/**
 * Download name for an emolument report (Excel or PDF):
 * <report>_<filter>-<value>..._<processing month>.<ext>. Emolument reports
 * are not tied to a payroll class, so no class part.
 */
function reportFilename(report, filterSummary = [], ext = "pdf") {
  return exportFilename.forRequest(null, {
    report: String(report || "report").replace(/-/g, "_"),
    payrollClass: "",
    filters: (filterSummary || []).map((f) => [f.label, f.value]),
    period: "current",
    ext,
  });
}

module.exports = { wantsExcel, sendExcelReport, reportFilename };
