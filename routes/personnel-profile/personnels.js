const express = require("express");
const pool = require("../../config/db"); // mysql2 pool
const verifyToken = require("../../middware/authentication");
const { logEmployeeHistory } = require("../helpers/emplHistoryLogger");
//const { attachPayrollClass } = require('../../middware/attachPayrollClass');
const router = express.Router();

// =============================================================================
// HELPER FUNCTION: Get Payroll Class from Current Database
// =============================================================================

/**
 * Maps database name to payroll class code from py_payrollclass
 * @param {string} dbName - Current database name
 * @returns {string} Payroll class code
 */
async function getPayrollClassFromDb(dbName) {
  const masterDb = pool.getMasterDb();
  const connection = await pool.getConnection();

  try {
    await connection.query(`USE \`${masterDb}\``);
    const [rows] = await connection.query(
      "SELECT classcode FROM py_payrollclass WHERE db_name = ?",
      [dbName],
    );

    const result = rows.length > 0 ? rows[0].classcode : null;
    console.log("🔍 Database:", dbName, "→ Payroll Class:", result);
    return result;
  } finally {
    connection.release();
  }
}

// =============================================================================
// HR_EMPLOYEES CRUD OPERATIONS
// =============================================================================

// ─────────────────────────────────────────────────────────────────────────────
// HELPER: replaces the per-employee N×3 serial COUNT queries with 3 bulk
// queries regardless of how many employees are in the page.
// ─────────────────────────────────────────────────────────────────────────────
async function attachRelationshipCounts(employees) {
  if (!employees.length) return;

  const ids = employees.map((e) => e.Empl_ID);

  const [childrenRows] = await pool.query(
    "SELECT Empl_ID, COUNT(*) as count FROM children WHERE Empl_ID IN (?) AND chactive = 1 GROUP BY Empl_ID",
    [ids],
  );
  const [nokRows] = await pool.query(
    "SELECT Empl_ID, COUNT(*) as count FROM nextofkin WHERE Empl_ID IN (?) AND IsActive = 1 GROUP BY Empl_ID",
    [ids],
  );
  const [spouseRows] = await pool.query(
    "SELECT Empl_ID, COUNT(*) as count FROM spouse WHERE Empl_ID IN (?) AND spactive = 1 GROUP BY Empl_ID",
    [ids],
  );

  const childrenMap = Object.fromEntries(
    childrenRows.map((r) => [r.Empl_ID, r.count]),
  );
  const nokMap = Object.fromEntries(nokRows.map((r) => [r.Empl_ID, r.count]));
  const spouseMap = Object.fromEntries(
    spouseRows.map((r) => [r.Empl_ID, r.count]),
  );

  for (const employee of employees) {
    employee.children_count = childrenMap[employee.Empl_ID] ?? 0;
    employee.nok_count = nokMap[employee.Empl_ID] ?? 0;
    employee.spouse_count = spouseMap[employee.Empl_ID] ?? 0;
  }
}

// GET all current employees
router.get("/employees-current", verifyToken, async (req, res) => {
  try {
    // Get database from pool using user_id as session
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    //console.log('🔍 Current database:', currentDb);
    //console.log('🔍 Payroll class filter:', payrollClass);
    //console.log('🔍 User ID:', req.user_id);

    // Get employees filtered by payroll class
    const [rows] = await pool.query(
      `
      SELECT Empl_ID, Title, Surname, OtherName
      FROM hr_employees 
      WHERE (
          -- a future exit date keeps the person current until that date, whatever the exit type
          REPLACE(COALESCE(DateLeft, ''), '-', '') > DATE_FORMAT(CURDATE(), '%Y%m%d')
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND (exittype IS NULL OR exittype = ''))
        )
        AND payrollclass = ?
      ORDER BY Empl_ID ASC
    `,
      [payrollClass],
    );

    await attachRelationshipCounts(rows);

    console.log(
      "✅ Query returned:",
      rows.length,
      "records for payroll class",
      payrollClass,
    );

    res.json({
      success: true,
      data: rows,
      payrollClass,
      database: currentDb,
    });
  } catch (error) {
    console.error("❌ Query error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET all current employees with pagination
router.get("/employees-current-pages", verifyToken, async (req, res) => {
  try {
    // Get database from pool using user_id as session
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    //console.log('🔍 Current database:', currentDb);
    //console.log('🔍 Payroll class filter:', payrollClass);
    //console.log('🔍 User ID:', req.user_id);

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    console.log("Pagination - Page:", page, "Limit:", limit, "Offset:", offset);

    // Get total count with payroll class filter
    const [countResult] = await pool.query(
      `
      SELECT COUNT(*) as total
      FROM hr_employees 
      WHERE (
          -- a future exit date keeps the person current until that date, whatever the exit type
          REPLACE(COALESCE(DateLeft, ''), '-', '') > DATE_FORMAT(CURDATE(), '%Y%m%d')
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND (exittype IS NULL OR exittype = ''))
        )
        AND payrollclass = ?
    `,
      [payrollClass],
    );

    const totalRecords = countResult[0].total;
    const totalPages = Math.ceil(totalRecords / limit);

    // Get paginated employees with payroll class filter
    const [rows] = await pool.query(
      `
      SELECT Empl_ID, Title, Surname, OtherName 
      FROM hr_employees 
      WHERE (
          -- a future exit date keeps the person current until that date, whatever the exit type
          REPLACE(COALESCE(DateLeft, ''), '-', '') > DATE_FORMAT(CURDATE(), '%Y%m%d')
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND (exittype IS NULL OR exittype = ''))
        )
        AND payrollclass = ?
      ORDER BY Empl_ID ASC
      LIMIT ? OFFSET ?
    `,
      [payrollClass, limit, offset],
    );

    await attachRelationshipCounts(rows);

    console.log("🔍 Query returned:", rows.length, "records");

    res.json({
      success: true,
      data: rows,
      payrollClass,
      pagination: {
        currentPage: page,
        totalPages: totalPages,
        totalRecords: totalRecords,
        limit: limit,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (error) {
    console.error("❌ Query error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET current employees with SEARCH
router.get("/employees-current/search", verifyToken, async (req, res) => {
  try {
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    const searchTerm = req.query.q || req.query.search || "";
    const rankFilter = req.query.rank || "";
    const findEmployee = req.query.findEmployee || ""; // NEW: Find which page an employee is on
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    console.log("🔎 Search term:", searchTerm);
    console.log("🔎 Rank filter:", rankFilter);
    console.log("🔎 Find employee:", findEmployee);
    console.log(
      "📄 Pagination - Page:",
      page,
      "Limit:",
      limit,
      "Offset:",
      offset,
    );

    // Base WHERE clause
    let whereClause = `
      WHERE (
          -- a future exit date keeps the person current until that date, whatever the exit type
          REPLACE(COALESCE(DateLeft, ''), '-', '') > DATE_FORMAT(CURDATE(), '%Y%m%d')
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND (exittype IS NULL OR exittype = ''))
        )
        AND payrollclass = ?
    `;

    const params = [payrollClass];

    // Add search conditions if search term provided
    if (searchTerm) {
      whereClause += ` AND (
        Empl_ID LIKE ? OR
        Surname LIKE ? OR
        OtherName LIKE ? OR
        Title LIKE ? OR
        email LIKE ? OR
        gsm_number LIKE ? OR
        CONCAT(Surname, ' ', OtherName) LIKE ?
      )`;

      const searchPattern = `%${searchTerm}%`;
      params.push(
        searchPattern, // Empl_ID
        searchPattern, // Surname
        searchPattern, // OtherName
        searchPattern, // Title
        searchPattern, // email
        searchPattern, // gsm_number
        searchPattern, // Full name
      );
    }

    // Add rank filter if provided
    if (rankFilter) {
      whereClause += ` AND Title = ?`;
      params.push(rankFilter);
    }

    // ===== NEW: FIND EMPLOYEE PAGE LOGIC =====
    if (findEmployee) {
      console.log("🎯 Finding page for employee:", findEmployee);

      // Count how many records come BEFORE this employee (with same filters)
      const positionQuery = `
        SELECT COUNT(*) as position
        FROM hr_employees 
        ${whereClause}
        AND Empl_ID < ?
      `;

      const [positionResult] = await pool.query(positionQuery, [
        ...params,
        findEmployee,
      ]);
      const recordsBefore = positionResult[0].position;

      // Calculate which page this employee is on
      const employeePage = Math.floor(recordsBefore / limit) + 1;

      console.log(
        "📍 Employee position:",
        recordsBefore + 1,
        "→ Page:",
        employeePage,
      );

      // Return just the page number
      return res.json({
        success: true,
        employeePage: employeePage,
        position: recordsBefore + 1,
        totalRecords: recordsBefore + 1, // Will be updated with actual total if needed
      });
    }
    // ===== END NEW LOGIC =====

    // Get total count with all filters
    const countQuery = `
      SELECT COUNT(*) as total
      FROM hr_employees 
      ${whereClause}
    `;

    const [countResult] = await pool.query(countQuery, params);
    const totalRecords = countResult[0].total;
    const totalPages = Math.ceil(totalRecords / limit);

    // Get paginated results with all filters
    const dataQuery = `
      SELECT Empl_ID, Title, Surname, OtherName
      FROM hr_employees 
      ${whereClause}
      ORDER BY Empl_ID ASC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await pool.query(dataQuery, [...params, limit, offset]);

    await attachRelationshipCounts(rows);

    console.log(
      "🔍 Search returned:",
      rows.length,
      "of",
      totalRecords,
      "total records",
    );

    res.json({
      success: true,
      data: rows,
      payrollClass,
      searchTerm: searchTerm,
      rankFilter: rankFilter,
      pagination: {
        currentPage: page,
        totalPages: totalPages,
        totalRecords: totalRecords,
        limit: limit,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (error) {
    console.error("❌ Search error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET old employees
router.get("/employees-old", verifyToken, async (req, res) => {
  try {
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    //console.log('🔍 Current database:', currentDb);
    //console.log('🔍 Payroll class filter:', payrollClass);
    //console.log('🔍 User ID:', req.user_id);

    // Get employees with payroll class filter
    const [rows] = await pool.query(
      `
      SELECT Empl_ID, Title, Surname, OtherName
      FROM hr_employees 
      WHERE (
          (REPLACE(COALESCE(DateLeft, ''), '-', '') <> '' AND REPLACE(COALESCE(DateLeft, ''), '-', '') <= DATE_FORMAT(CURDATE(), '%Y%m%d'))
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND exittype IS NOT NULL AND exittype <> '')
        ) 
        AND payrollclass = ?
      ORDER BY Empl_ID ASC
      `,
      [payrollClass],
    );

    await attachRelationshipCounts(rows);

    console.log("🔍 Query returned:", rows.length, "records");

    res.json({ success: true, data: rows, payrollClass });
  } catch (error) {
    console.error("❌ Query error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET old employees with pagination
router.get("/employees-old-pages", verifyToken, async (req, res) => {
  try {
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    //console.log('🔍 Current database:', currentDb);
    //console.log('🔍 Payroll class filter:', payrollClass);
    //console.log('🔍 User ID:', req.user_id);

    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    console.log("Pagination - Page:", page, "Limit:", limit, "Offset:", offset);

    // Get total count with payroll class filter
    const [countResult] = await pool.query(
      `
      SELECT COUNT(*) as total
      FROM hr_employees 
      WHERE (
          (REPLACE(COALESCE(DateLeft, ''), '-', '') <> '' AND REPLACE(COALESCE(DateLeft, ''), '-', '') <= DATE_FORMAT(CURDATE(), '%Y%m%d'))
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND exittype IS NOT NULL AND exittype <> '')
        ) 
        AND payrollclass = ?
    `,
      [payrollClass],
    );

    const totalRecords = countResult[0].total;
    const totalPages = Math.ceil(totalRecords / limit);

    // Get paginated employees with payroll class filter
    const [rows] = await pool.query(
      `
      SELECT Empl_ID, Title, Surname, OtherName
      FROM hr_employees 
      WHERE (
          (REPLACE(COALESCE(DateLeft, ''), '-', '') <> '' AND REPLACE(COALESCE(DateLeft, ''), '-', '') <= DATE_FORMAT(CURDATE(), '%Y%m%d'))
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND exittype IS NOT NULL AND exittype <> '')
        ) 
        AND payrollclass = ?
      ORDER BY Empl_ID ASC
      LIMIT ? OFFSET ?
    `,
      [payrollClass, limit, offset],
    );

    await attachRelationshipCounts(rows);

    console.log("🔍 Query returned:", rows.length, "records");

    res.json({
      success: true,
      data: rows,
      payrollClass,
      pagination: {
        currentPage: page,
        totalPages: totalPages,
        totalRecords: totalRecords,
        limit: limit,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (error) {
    console.error("❌ Query error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET old employees with SEARCH
router.get("/employees-old/search", verifyToken, async (req, res) => {
  try {
    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    const searchTerm = req.query.q || req.query.search || "";
    const rankFilter = req.query.rank || "";
    const findEmployee = req.query.findEmployee || ""; // ← ADD THIS
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    console.log("🔎 Search term:", searchTerm);
    console.log("🔎 Rank filter:", rankFilter);
    console.log("🔎 Find employee:", findEmployee); // ← ADD THIS
    console.log(
      "📄 Pagination - Page:",
      page,
      "Limit:",
      limit,
      "Offset:",
      offset,
    );

    // Base WHERE clause
    let whereClause = `
      WHERE (
          (REPLACE(COALESCE(DateLeft, ''), '-', '') <> '' AND REPLACE(COALESCE(DateLeft, ''), '-', '') <= DATE_FORMAT(CURDATE(), '%Y%m%d'))
          OR (REPLACE(COALESCE(DateLeft, ''), '-', '') = '' AND exittype IS NOT NULL AND exittype <> '')
        ) 
        AND payrollclass = ?
    `;

    const params = [payrollClass];

    // Add search conditions if search term provided
    if (searchTerm) {
      whereClause += ` AND (
        Empl_ID LIKE ? OR
        Surname LIKE ? OR
        OtherName LIKE ? OR
        Title LIKE ? OR
        email LIKE ? OR
        gsm_number LIKE ? OR
        CONCAT(Surname, ' ', OtherName) LIKE ?
      )`;

      const searchPattern = `%${searchTerm}%`;
      params.push(
        searchPattern,
        searchPattern,
        searchPattern,
        searchPattern,
        searchPattern,
        searchPattern,
        searchPattern,
      );
    }

    // Add rank filter if provided
    if (rankFilter) {
      whereClause += ` AND Title = ?`;
      params.push(rankFilter);
    }

    // ===== ADD THIS BLOCK: FIND EMPLOYEE PAGE LOGIC =====
    if (findEmployee) {
      console.log("🎯 Finding page for employee:", findEmployee);

      const positionQuery = `
        SELECT COUNT(*) as position
        FROM hr_employees 
        ${whereClause}
        AND Empl_ID < ?
      `;

      const [positionResult] = await pool.query(positionQuery, [
        ...params,
        findEmployee,
      ]);
      const recordsBefore = positionResult[0].position;

      const employeePage = Math.floor(recordsBefore / limit) + 1;

      console.log(
        "📍 Employee position:",
        recordsBefore + 1,
        "→ Page:",
        employeePage,
      );

      return res.json({
        success: true,
        employeePage: employeePage,
        position: recordsBefore + 1,
        totalRecords: recordsBefore + 1,
      });
    }
    // ===== END FIND EMPLOYEE PAGE LOGIC =====

    // Get total count with all filters
    const countQuery = `
      SELECT COUNT(*) as total
      FROM hr_employees 
      ${whereClause}
    `;

    const [countResult] = await pool.query(countQuery, params);
    const totalRecords = countResult[0].total;
    const totalPages = Math.ceil(totalRecords / limit);

    // Get paginated results with all filters
    const dataQuery = `
      SELECT Empl_ID, Title, Surname, OtherName
      FROM hr_employees 
      ${whereClause}
      ORDER BY Empl_ID ASC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await pool.query(dataQuery, [...params, limit, offset]);

    await attachRelationshipCounts(rows);

    console.log(
      "🔍 Search returned:",
      rows.length,
      "of",
      totalRecords,
      "total records",
    );

    res.json({
      success: true,
      data: rows,
      payrollClass,
      searchTerm: searchTerm,
      rankFilter: rankFilter,
      pagination: {
        currentPage: page,
        totalPages: totalPages,
        totalRecords: totalRecords,
        limit: limit,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (error) {
    console.error("❌ Search error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// =============================================================================
// SHARED HELPER: Parse promotion date (handles YYYYMMDD, ISO, and JS Date)
// =============================================================================
function parsePromotionDate(raw) {
  if (!raw) return null;
  const dateStr = raw.toString().trim();

  // YYYYMMDD  e.g. "20150815"
  if (dateStr.length === 8 && /^\d{8}$/.test(dateStr)) {
    const y = dateStr.substring(0, 4);
    const m = dateStr.substring(4, 6);
    const d = dateStr.substring(6, 8);
    const dt = new Date(`${y}-${m}-${d}`);
    return isNaN(dt.getTime()) ? null : dt;
  }

  // YYYYMM  e.g. "201508"  — treat as first of month
  if (dateStr.length === 6 && /^\d{6}$/.test(dateStr)) {
    const dt = new Date(
      `${dateStr.substring(0, 4)}-${dateStr.substring(4, 6)}-01`,
    );
    return isNaN(dt.getTime()) ? null : dt;
  }

  // Everything else: ISO, DD/MM/YYYY, JS Date string …
  const dt = new Date(dateStr);
  return isNaN(dt.getTime()) ? null : dt;
}

/**
 * Compute grade step from a promotion date + step20 cap.
 * Returns { yearsSincePromotion, currentStep, displayValue }.
 */
function computeGradeStep(gradeLevelPrefix, promotionDate, step20) {
  const today = new Date();
  let years = today.getFullYear() - promotionDate.getFullYear();
  const mDiff = today.getMonth() - promotionDate.getMonth();
  if (mDiff < 0 || (mDiff === 0 && today.getDate() < promotionDate.getDate())) {
    years--;
  }
  if (years < 0) years = 0;

  const currentStep = Math.min(1 + years, step20);
  const pad = currentStep < 10 ? "0" : "";
  return {
    yearsSincePromotion: years,
    currentStep,
    displayValue: `${gradeLevelPrefix}${pad}${currentStep}`,
  };
}

// Grade step calculation (standalone – used by client-side before full profile load)
router.get("/employees/:id/grade-step", verifyToken, async (req, res) => {
  try {
    const employeeId = req.params.id.replace(/_SLASH_/g, "/");

    const [employee] = await pool.query(
      "SELECT gradelevel, datepmted FROM hr_employees WHERE Empl_ID = ?",
      [employeeId],
    );

    if (!employee || employee.length === 0) {
      return res
        .status(404)
        .json({ success: false, error: "Employee not found" });
    }

    const { gradelevel, datepmted } = employee[0];

    if (!gradelevel || !datepmted) {
      return res.json({
        success: true,
        data: {
          gradeLevel: gradelevel || "N/A",
          currentStep: null,
          displayValue: gradelevel || "N/A",
        },
      });
    }

    const gradeLevelPrefix = gradelevel.toString().substring(0, 2);

    const [scaleData] = await pool.query(
      "SELECT step20 FROM py_salaryscale WHERE grade = ? LIMIT 1",
      [gradeLevelPrefix],
    );

    if (!scaleData || scaleData.length === 0) {
      return res.json({
        success: true,
        data: {
          gradeLevel: gradeLevelPrefix,
          currentStep: 1,
          displayValue: `${gradeLevelPrefix}01`,
        },
      });
    }

    const step20 = parseInt(scaleData[0].step20);
    const promotionDate = parsePromotionDate(datepmted);

    if (!promotionDate) {
      // Date unparseable — default to step 1
      return res.json({
        success: true,
        data: {
          gradeLevel: gradeLevelPrefix,
          currentStep: 1,
          displayValue: `${gradeLevelPrefix}01`,
          step20,
          yearsSincePromotion: 0,
          warning: "Could not parse promotion date; defaulted to step 1",
        },
      });
    }

    const stepData = computeGradeStep(gradeLevelPrefix, promotionDate, step20);

    res.json({
      success: true,
      data: {
        gradeLevel: gradeLevelPrefix,
        step20,
        ...stepData,
      },
    });
  } catch (error) {
    console.error("❌ Grade step calculation error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET single employee (no payroll class filter needed - specific ID lookup)
router.get("/employees/:id", verifyToken, async (req, res) => {
  try {
    const employeeId = req.params.id.replace(/_SLASH_/g, "/");

    // Existing employee query...
    const [employees] = await pool.query(
      "SELECT * FROM hr_employees WHERE Empl_ID = ?",
      [employeeId],
    );

    if (employees.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Employee not found",
      });
    }

    const employee = employees[0];

    // Calculate grade step if gradelevel and datepmted exist
    let gradeStepData = null;
    if (employee.gradelevel && employee.datepmted) {
      const gradeLevelPrefix = employee.gradelevel.toString().substring(0, 2);

      const [scaleData] = await pool.query(
        "SELECT step20 FROM py_salaryscale WHERE grade = ? LIMIT 1",
        [gradeLevelPrefix],
      );

      if (scaleData && scaleData.length > 0) {
        const step20 = parseInt(scaleData[0].step20);
        const promotionDate = parsePromotionDate(employee.datepmted);

        if (promotionDate) {
          const stepData = computeGradeStep(
            gradeLevelPrefix,
            promotionDate,
            step20,
          );
          gradeStepData = { gradeLevel: gradeLevelPrefix, step20, ...stepData };
        } else {
          gradeStepData = {
            gradeLevel: gradeLevelPrefix,
            currentStep: 1,
            displayValue: `${gradeLevelPrefix}01`,
            step20,
            yearsSincePromotion: 0,
            warning: "Could not parse promotion date; defaulted to step 1",
          };
        }
      }
    }

    // Get related data (children, NOK, spouse)...
    const [children] = await pool.query(
      "SELECT * FROM children WHERE Empl_ID = ? AND chactive = 1",
      [employeeId],
    );

    const [nextOfKin] = await pool.query(
      "SELECT * FROM nextofkin WHERE Empl_ID = ? AND IsActive = 1",
      [employeeId],
    );

    const [spouse] = await pool.query(
      "SELECT * FROM spouse WHERE Empl_ID = ? AND spactive = 1",
      [employeeId],
    );

    res.json({
      success: true,
      data: {
        employee: employee,
        children: children,
        nextOfKin: nextOfKin,
        spouse: spouse,
        gradeStep: gradeStepData,
      },
    });
  } catch (error) {
    console.error("❌ Error fetching employee:", error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// Validation (no payroll class filter - checking uniqueness across all classes)
router.get("/employees/check/:field/:value", verifyToken, async (req, res) => {
  const { field, value } = req.params;
  const { exclude } = req.query;

  const allowedFields = ["Empl_ID"];
  if (!allowedFields.includes(field)) {
    return res.status(400).json({ error: "Invalid field" });
  }

  try {
    let query = `SELECT ${field} FROM hr_employees WHERE ${field} = ?`;
    let params = [value];

    if (exclude) {
      query += " AND Empl_ID != ?";
      params.push(exclude);
    }

    const [existing] = await pool.query(query, params);

    res.json({ exists: existing.length > 0 });
  } catch (err) {
    console.error(`Error checking ${field}:`, err);
    res.status(500).json({ error: "Database error" });
  }
});

// POST create employee - AUTO-ASSIGN PAYROLL CLASS
router.post("/employees", verifyToken, async (req, res) => {
  try {
    console.log("=== CREATE EMPLOYEE ===");

    const currentDb = pool.getCurrentDatabase(req.user_id.toString());
    const payrollClass = await getPayrollClassFromDb(currentDb);

    console.log("🔍 Current database:", currentDb);
    console.log("🔍 Auto-assigning payroll class:", payrollClass);
    console.log("Received fields:", Object.keys(req.body));
    console.log("Passport present?", !!req.body.passport);

    if (req.body.passport) {
      console.log("Passport length:", req.body.passport.length);
    }

    // Add created_by and payroll class automatically
    const createdBy = req.user_fullname || "System";
    req.body.createdby = createdBy;
    req.body.payrollclass = payrollClass; // ← AUTO-ASSIGN based on current DB

    const fields = Object.keys(req.body);
    const values = Object.values(req.body);
    const placeholders = fields.map(() => "?").join(", ");

    const query = `INSERT INTO hr_employees (${fields.join(", ")}) VALUES (${placeholders})`;
    console.log("Executing query with", fields.length, "fields");
    console.log("✅ Payroll class assigned:", payrollClass);

    const [result] = await pool.query(query, values);

    console.log("Insert successful, ID:", req.body.Empl_ID);

    res.status(201).json({
      success: true,
      message: "New Personnel created successfully",
      employeeId: req.body.Empl_ID,
      payrollClass: payrollClass,
      created_by: createdBy,
    });
  } catch (error) {
    console.error("CREATE ERROR:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT update employee (no payroll class modification allowed)
router.put("/employees/:id", verifyToken, async (req, res) => {
  try {
    const id = req.params.id.replace(/_SLASH_/g, "/");

    console.log("=== UPDATE EMPLOYEE ===");
    console.log("Employee ID:", id);
    console.log("Received fields:", Object.keys(req.body));

    // ── EMPLOYEE HISTORY LOGGING ─────────────────────────────────────────────────
    // Must run BEFORE the UPDATE below — it captures the true pre-update state.
    // First edit this month → snapshot copied into py_emplhistory.
    // Later edits this same month → just bumps that snapshot's period timestamp.
    await logEmployeeHistory(id);
    // ── END EMPLOYEE HISTORY LOGGING ─────────────────────────────────────────────

    // Prevent payroll class from being modified
    if (req.body.payrollclass) {
      delete req.body.payrollclass;
      console.log("⚠️ Removed payrollclass from update - cannot be modified");
    }

    // ── 2210 HANDLING ──────────────────────────────────────────────────────────
    // gradelevel '2210' = retired but still drawing restricted allowances.
    // When this status is applied we clear `payded` so the payroll engine
    // re-evaluates which allowances apply from scratch.
    // The frontend can also send clearPayded=true explicitly to force a clear
    // regardless of gradelevel (e.g. when correcting data).
    const is2210 = req.body.gradelevel === "2210";
    const forceClear =
      req.body.clearPayded === true || req.body.clearPayded === "true";
    let paydedCleared = false;

    if (is2210 || forceClear) {
      delete req.body.clearPayded; // not a real DB column – remove before building query
      // Delete ALL py_payded rows for this employee so the payroll engine
      // re-applies only the allowances permitted under the 2210 (retired) status.
      await pool.query("DELETE FROM py_payded WHERE Empl_ID = ?", [id]);
      paydedCleared = true;
      console.log(
        `🔔 py_payded rows deleted (reason: ${is2210 ? "gradelevel=2210" : "forced"}) for ${id}`,
      );
    }
    // ── END 2210 HANDLING ──────────────────────────────────────────────────────

    console.log("Passport present?", !!req.body.passport);

    if (req.body.passport) {
      console.log("Passport length:", req.body.passport.length);
    }

    const fields = Object.keys(req.body);
    const values = Object.values(req.body);
    const setClause = fields.map((field) => `${field} = ?`).join(", ");

    const query = `UPDATE hr_employees SET ${setClause} WHERE Empl_ID = ?`;
    const [result] = await pool.query(query, [...values, id]);

    console.log("Affected rows:", result.affectedRows);

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }

    res.json({
      success: true,
      message: "Personnel updated successfully",
      ...(paydedCleared && {
        notice:
          "payded cleared — allowances will be re-evaluated on next payroll run",
      }),
    });
  } catch (error) {
    console.error("UPDATE ERROR:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE employee (cascades to related tables)
router.delete("/employees/:id", verifyToken, async (req, res) => {
  try {
    const id = req.params.id.replace(/_SLASH_/g, "/");

    const [result] = await pool.query(
      "DELETE FROM hr_employees WHERE Empl_ID = ?",
      [id],
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }

    res.json({
      success: true,
      message: "Personnel and all related records deleted successfully",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// =============================================================================
// CHILDREN CRUD OPERATIONS
// =============================================================================

// GET all children for an employee
router.get("/employees/:id/children", verifyToken, async (req, res) => {
  try {
    const id = req.params.id.replace(/_SLASH_/g, "/");
    const [rows] = await pool.query(
      "SELECT * FROM children WHERE Empl_ID = ? AND chactive = 1 ORDER BY dateofbirth",
      [id],
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST create new child
router.post("/employees/:id/children", verifyToken, async (req, res) => {
  try {
    // Convert URL-safe format back to actual employee ID
    const id = req.params.id.replace(/_SLASH_/g, "/");

    console.log("📝 Creating child for employee:", id);

    // Verify employee exists
    const [employeeCheck] = await pool.query(
      "SELECT Empl_ID FROM hr_employees WHERE Empl_ID = ?",
      [id],
    );

    if (employeeCheck.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Employee not found",
        message: `Employee with ID ${id} does not exist in the system`,
      });
    }

    const childData = {
      ...req.body,
      Empl_ID: id, // Use the converted ID
    };

    const fields = Object.keys(childData);
    const values = Object.values(childData);
    const placeholders = fields.map(() => "?").join(", ");

    const query = `INSERT INTO children (${fields.join(", ")}) VALUES (${placeholders})`;
    const [result] = await pool.query(query, values);

    console.log("✅ Child created successfully, ID:", result.insertId);

    res.status(201).json({
      success: true,
      message: "Child record created successfully",
      childId: result.insertId,
      employeeId: id,
    });
  } catch (error) {
    console.error("❌ Child creation failed:", error.message);

    if (error.code === "ER_NO_REFERENCED_ROW_2") {
      return res.status(400).json({
        success: false,
        error: "Foreign key constraint failed",
        message: "The specified employee does not exist",
      });
    }

    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// PUT update child
router.put("/children/:childId", verifyToken, async (req, res) => {
  try {
    const fields = Object.keys(req.body);
    const values = Object.values(req.body);
    const setClause = fields.map((field) => `${field} = ?`).join(", ");

    const query = `UPDATE children SET ${setClause} WHERE child_id = ?`;
    const [result] = await pool.query(query, [...values, req.params.childId]);

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Child record not found" });
    }

    res.json({ success: true, message: "Child record updated successfully" });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE child (soft delete by setting chactive = 0)
router.delete("/children/:childId", verifyToken, async (req, res) => {
  try {
    const [result] = await pool.query(
      "UPDATE children SET chactive = 0 WHERE child_id = ?",
      [req.params.childId],
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Child record not found" });
    }

    res.json({ success: true, message: "Child record deleted successfully" });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// =============================================================================
// NEXT OF KIN CRUD OPERATIONS
// =============================================================================

// GET all next of kin for an employee
router.get("/employees/:id/nextofkin", verifyToken, async (req, res) => {
  try {
    const id = req.params.id.replace(/_SLASH_/g, "/");
    const [rows] = await pool.query(
      "SELECT * FROM nextofkin WHERE Empl_ID = ? AND IsActive = 1 ORDER BY NextofkinType DESC, FirstName",
      [id],
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST create new next of kin
router.post("/employees/:id/nextofkin", verifyToken, async (req, res) => {
  try {
    // Convert URL-safe format back to actual employee ID
    const id = req.params.id.replace(/_SLASH_/g, "/");

    console.log("📝 Creating NOK for employee:", id);
    console.log("📝 Original URL param:", req.params.id);

    // First, verify the employee exists
    const [employeeCheck] = await pool.query(
      "SELECT Empl_ID FROM hr_employees WHERE Empl_ID = ?",
      [id],
    );

    if (employeeCheck.length === 0) {
      console.error("❌ Employee not found:", id);
      return res.status(404).json({
        success: false,
        error: "Employee not found",
        message: `Employee with ID ${id} does not exist in the system`,
      });
    }

    console.log("✅ Employee found:", employeeCheck[0].Empl_ID);

    // Build the NOK data with the correct Empl_ID
    const nokData = {
      ...req.body,
      Empl_ID: id, // Use the converted ID, not the URL param
    };

    // Validate required fields
    const requiredFields = [
      "FirstName",
      "LastName",
      "RShipcode",
      "MobileNumber",
    ];
    const missingFields = requiredFields.filter((field) => !nokData[field]);

    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        error: "Missing required fields",
        message: `Please provide: ${missingFields.join(", ")}`,
      });
    }

    const fields = Object.keys(nokData);
    const values = Object.values(nokData);
    const placeholders = fields.map(() => "?").join(", ");

    const query = `INSERT INTO nextofkin (${fields.join(", ")}) VALUES (${placeholders})`;

    console.log("🔄 Executing query with Empl_ID:", id);

    const [result] = await pool.query(query, values);

    console.log("✅ NOK created successfully, ID:", result.insertId);

    res.status(201).json({
      success: true,
      message: "Next of kin record created successfully",
      nokId: result.insertId,
      employeeId: id,
    });
  } catch (error) {
    console.error("❌ NOK creation failed:", error.message);

    // Handle specific database errors
    if (error.code === "ER_NO_REFERENCED_ROW_2") {
      return res.status(400).json({
        success: false,
        error: "Foreign key constraint failed",
        message: "The specified employee does not exist",
      });
    }

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        error: "Duplicate entry",
        message: "This next of kin record already exists",
      });
    }

    res.status(500).json({
      success: false,
      error: error.message,
      code: error.code,
    });
  }
});

// PUT update next of kin
router.put("/nextofkin/:nokId", verifyToken, async (req, res) => {
  try {
    const fields = Object.keys(req.body);
    const values = Object.values(req.body);
    const setClause = fields.map((field) => `${field} = ?`).join(", ");

    const query = `UPDATE nextofkin SET ${setClause} WHERE nok_id = ?`;
    const [result] = await pool.query(query, [...values, req.params.nokId]);

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Next of kin record not found" });
    }

    res.json({
      success: true,
      message: "Next of kin record updated successfully",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE next of kin (soft delete by setting IsActive = 0)
router.delete("/nextofkin/:nokId", verifyToken, async (req, res) => {
  try {
    const [result] = await pool.query(
      "UPDATE nextofkin SET IsActive = 0 WHERE nok_id = ?",
      [req.params.nokId],
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Next of kin record not found" });
    }

    res.json({
      success: true,
      message: "Next of kin record deleted successfully",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// =============================================================================
// SPOUSE CRUD OPERATIONS
// =============================================================================

// GET all spouse records for an employee
router.get("/employees/:id/spouse", verifyToken, async (req, res) => {
  try {
    const id = req.params.id.replace(/_SLASH_/g, "/");
    const [rows] = await pool.query(
      "SELECT * FROM spouse WHERE Empl_ID = ? AND spactive = 1 ORDER BY marrieddate DESC",
      [id],
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST create new spouse record
router.post("/employees/:id/spouse", verifyToken, async (req, res) => {
  try {
    // Convert URL-safe format back to actual employee ID
    const id = req.params.id.replace(/_SLASH_/g, "/");

    console.log("📝 Creating spouse for employee:", id);

    // Verify employee exists
    const [employeeCheck] = await pool.query(
      "SELECT Empl_ID FROM hr_employees WHERE Empl_ID = ?",
      [id],
    );

    if (employeeCheck.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Employee not found",
        message: `Employee with ID ${id} does not exist in the system`,
      });
    }

    const spouseData = {
      ...req.body,
      Empl_ID: id, // Use the converted ID
    };

    const fields = Object.keys(spouseData);
    const values = Object.values(spouseData);
    const placeholders = fields.map(() => "?").join(", ");

    const query = `INSERT INTO spouse (${fields.join(", ")}) VALUES (${placeholders})`;
    const [result] = await pool.query(query, values);

    console.log("✅ spouse created successfully, ID:", result.insertId);

    res.status(201).json({
      success: true,
      message: "spouse record created successfully",
      spouseId: result.insertId,
      employeeId: id,
    });
  } catch (error) {
    console.error("❌ spouse creation failed:", error.message);

    if (error.code === "ER_NO_REFERENCED_ROW_2") {
      return res.status(400).json({
        success: false,
        error: "Foreign key constraint failed",
        message: "The specified employee does not exist",
      });
    }

    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// PUT update spouse
router.put("/spouse/:spouseId", verifyToken, async (req, res) => {
  try {
    const fields = Object.keys(req.body);
    const values = Object.values(req.body);
    const setClause = fields.map((field) => `${field} = ?`).join(", ");

    const query = `UPDATE spouse SET ${setClause} WHERE spouse_id = ?`;
    const [result] = await pool.query(query, [...values, req.params.spouseId]);

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "spouse record not found" });
    }

    res.json({ success: true, message: "spouse record updated successfully" });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE spouse (soft delete by setting spactive = 0)
router.delete("/spouse/:spouseId", verifyToken, async (req, res) => {
  try {
    const [result] = await pool.query(
      "UPDATE spouse SET spactive = 0 WHERE spouse_id = ?",
      [req.params.spouseId],
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "spouse record not found" });
    }

    res.json({ success: true, message: "spouse record deleted successfully" });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// =============================================================================
// BULK OPERATIONS
// =============================================================================

// GET complete family profile (employee + all related records)
router.get("/employees/:id/profile", verifyToken, async (req, res) => {
  try {
    const [employee] = await pool.query(
      "SELECT * FROM hr_employees WHERE Empl_ID = ?",
      [req.params.id],
    );

    if (employee.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }

    const [children] = await pool.query(
      `SELECT *, YEAR(CURDATE()) - YEAR(dateofbirth) as age 
       FROM children WHERE Empl_ID = ? AND chactive = 1 
       ORDER BY dateofbirth`,
      [req.params.id],
    );

    const [nextOfKin] = await pool.query(
      `SELECT * FROM nextofkin WHERE Empl_ID = ? AND IsActive = 1 
       ORDER BY NextofkinType DESC, FirstName`,
      [req.params.id],
    );

    const [spouse] = await pool.query(
      `SELECT * FROM spouse WHERE Empl_ID = ? AND spactive = 1 
       ORDER BY marrieddate DESC`,
      [req.params.id],
    );

    res.json({
      success: true,
      data: {
        employee: employee[0],
        family: {
          children: children,
          nextOfKin: nextOfKin,
          spouse: spouse,
          summary: {
            totalchildren: children.length,
            totalNOK: nextOfKin.length,
            totalspouse: spouse.length,
          },
        },
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE all family records for an employee (soft delete)
router.delete("/employees/:id/family", verifyToken, async (req, res) => {
  try {
    await pool.query("UPDATE children SET chactive = 0 WHERE Empl_ID = ?", [
      req.params.id,
    ]);
    await pool.query("UPDATE nextofkin SET IsActive = 0 WHERE Empl_ID = ?", [
      req.params.id,
    ]);
    await pool.query("UPDATE spouse SET spactive = 0 WHERE Empl_ID = ?", [
      req.params.id,
    ]);

    res.json({
      success: true,
      message: "All family records deleted successfully",
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
