// ============================================================================
// services/helpers/monthendTaxHistory.js
//
// Month-end: save the month's tax (PAYE) to py_payhistory as PY02.
//
// PAYE is calculated into py_mastercum.his_taxmth (one row per staff per
// month, his_type = month). py_py37Monthend copies pay elements and net pay
// (PY01) to py_payhistory but, as far as this code base shows, never tax, so
// reports for a closed month had no tax line once py_mastercum no longer
// held that month. The procedure's body is not in this repository (and
// differs from DSA's), so instead of replacing it this step runs right after
// it, on the same connection, from routes/administration/monthendProcessing.js.
//
// It overwrites (never adds), so running it twice, or after a procedure that
// already saves PY02, changes nothing. Tax to date goes in totpaidtodate<N>.
// config/sql/navy-monthend-tax-to-history.sql backfills the months closed
// before this step existed.
// ============================================================================

async function saveTaxToHistory(connection, month, year) {
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y)) {
    throw new Error(`Invalid month-end period ${month}/${year}`);
  }
  const [result] = await connection.query(
    `INSERT INTO py_payhistory (
        his_empno, his_year, his_type, createdby, datecreated,
        amtthismth${m}, totpaidtodate${m}
     )
     SELECT mc.his_empno, ?, 'PY02', mc.createdby, mc.datecreated,
            IFNULL(mc.his_taxmth, 0), IFNULL(mc.his_taxtodate, 0)
       FROM py_mastercum mc
      WHERE mc.his_type = ?
        AND IFNULL(mc.his_taxmth, 0) <> 0
     ON DUPLICATE KEY UPDATE
        amtthismth${m} = VALUES(amtthismth${m}),
        totpaidtodate${m} = VALUES(totpaidtodate${m})`,
    [y, m],
  );
  return result && typeof result.affectedRows === "number" ? result.affectedRows : 0;
}

module.exports = { saveTaxToHistory };
