// Agency details for the CBN format of the Payments by Bank report
// (controllers/Reports/cbnSchedule.js). Edit here when an account or
// address changes; no code change is needed.
module.exports = {
  agencyName: "NIGERIAN NAVY (NAVAL HEADQUARTERS)",
  addressLines: ["CENTRAL PAY OFFICE, 23 POINT ROAD, APAPA"],
  // The agency's account at CBN, printed on the schedule.
  // Left blank, the PDF prints a line to write it on.
  cbnAccountNumber: "",
  cbnBranchLines: ["The Branch Controller", "Central Bank of Nigeria", "Lagos Branch"],
  // Cover sheet "Purpose of Payment"; the month and year are added after it.
  purpose: "PERSONNEL EMOLUMENT",
  // Beneficiary lines: narration and reference columns
  detailNarration: "PERSONNEL EMOLUMENT",
  reference: "PAYMENT BY NN",
  // Closing DR line debiting the CBN account with the total (Excel and PDF list)
  addDebitLine: false,
  debitNarration: "NN PAYMENT",
};
