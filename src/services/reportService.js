const db      = require('../config/db');
const storage = require('../config/localStorage');
const { toCSV } = require('../utils/csvExport');

// ── Shared data queries ───────────────────────────────────────────────────────

async function fetchApplicationsData(filters = {}) {
    const conditions = ['1=1'];
    const params     = [];
    let   idx        = 1;

    if (filters.status)      { conditions.push(`a.application_status = $${idx++}`); params.push(filters.status); }
    if (filters.region)      { conditions.push(`ap.region = $${idx++}`);             params.push(filters.region); }
    if (filters.date_from)   { conditions.push(`a.submission_date >= $${idx++}`);   params.push(filters.date_from); }
    if (filters.date_to)     { conditions.push(`a.submission_date <= $${idx++}`);   params.push(filters.date_to); }
    if (filters.department_id) { conditions.push(`ap.department_id = $${idx++}`);   params.push(filters.department_id); }

    const result = await db.query(`
        SELECT
            a.application_id,
            a.application_status,
            a.submission_date,
            a.last_updated,
            a.rejection_reason,
            ap.first_name        AS applicant_first_name,
            ap.last_name         AS applicant_last_name,
            ap.email             AS applicant_email,
            ap.id_number,
            ap.department_id,
            ap.region,
            intake_ap.approval_date AS intake_approval_date,
            CONCAT(intake.first_name,' ',intake.last_name) AS intake_name,
            assess_ap.approval_date AS assessment_approval_date,
            CONCAT(assess.first_name,' ',assess.last_name) AS assessment_name
        FROM application a
        JOIN applicant      ap  ON a.applicant_id = ap.applicant_id
        LEFT JOIN approval  intake_ap ON intake_ap.application_id = a.application_id AND intake_ap.approval_stage = 'intake'
        LEFT JOIN operational_user intake ON intake_ap.approver_op_user_id = intake.op_user_id
        LEFT JOIN approval  assess_ap ON assess_ap.application_id = a.application_id AND assess_ap.approval_stage = 'assessment'
        LEFT JOIN operational_user assess ON assess_ap.approver_op_user_id = assess.op_user_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY a.submission_date DESC
    `, params);

    return result.rows;
}

async function fetchUsersData(filters = {}) {
    const conditions = ['1=1'];
    const params     = [];
    let   idx        = 1;

    if (filters.registration_status) { conditions.push(`registration_status = $${idx++}`); params.push(filters.registration_status); }
    if (filters.region)              { conditions.push(`region = $${idx++}`);              params.push(filters.region); }

    const result = await db.query(`
        SELECT
            applicant_id,
            CONCAT(first_name,' ',last_name) AS full_name,
            email,
            phone_number,
            region,
            department_id,
            id_number,
            registration_status,
            created_at
        FROM applicant
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC
    `, params);

    return result.rows;
}

async function fetchSlaData() {
    const SLA = require('../config/slaConfig');
    const result = await db.query(`
        WITH stage_times AS (
            SELECT a.application_id, a.application_status, a.submission_date,
                ap.first_name, ap.last_name, ap.email, ap.region, ap.department_id,
                CASE
                    WHEN a.application_status = 'Pending'            THEN a.submission_date
                    WHEN a.application_status = 'Pending_Assessment' THEN
                        (SELECT apr.approval_date FROM approval apr WHERE apr.application_id = a.application_id AND apr.approval_stage = 'intake' LIMIT 1)
                END AS stage_entry_date,
                CASE
                    WHEN a.application_status = 'Pending'            THEN $1::integer
                    WHEN a.application_status = 'Pending_Assessment' THEN $2::integer
                END AS sla_days
            FROM application a
            JOIN applicant ap ON a.applicant_id = ap.applicant_id
            WHERE a.application_status IN ('Pending','Pending_Assessment')
        )
        SELECT *,
            ROUND(EXTRACT(EPOCH FROM (NOW()-stage_entry_date))/86400,1) AS days_in_stage,
            CASE
                WHEN EXTRACT(EPOCH FROM (NOW()-stage_entry_date))/86400 > sla_days THEN 'breached'
                WHEN EXTRACT(EPOCH FROM (NOW()-stage_entry_date))/86400 > sla_days*0.8 THEN 'approaching'
                ELSE 'within'
            END AS sla_status
        FROM stage_times
        WHERE stage_entry_date IS NOT NULL
        ORDER BY days_in_stage DESC
    `, [SLA.Pending.sla_days, SLA.Pending_Assessment.sla_days]);
    return result.rows;
}

// ── Report record helpers ─────────────────────────────────────────────────────

async function saveReportRecord(client, { reportName, csvContent, adminUserId }) {
    const savedPath = await storage.uploadFile(
        Buffer.from(csvContent, 'utf8'),
        'text/csv',
        'reports',
        reportName.toLowerCase().replace(/\s+/g, '_'),
        adminUserId
    );

    const result = await client.query(
        `INSERT INTO report (report_name, file_path, admin_op_user_id)
         VALUES ($1, $2, $3) RETURNING report_id, generated_date`,
        [reportName, savedPath, adminUserId]
    );

    return { ...result.rows[0], file_path: savedPath };
}

// ── Public API ────────────────────────────────────────────────────────────────

async function generateApplicationsReport(filters, adminUserId) {
    const rows = await fetchApplicationsData(filters);
    const columns = [
        { key: 'application_id',           label: 'Application ID' },
        { key: 'application_status',       label: 'Status' },
        { key: 'applicant_first_name',     label: 'First Name' },
        { key: 'applicant_last_name',      label: 'Last Name' },
        { key: 'applicant_email',          label: 'Email' },
        { key: 'id_number',                label: 'ID Number' },
        { key: 'department_id',            label: 'Department' },
        { key: 'region',                   label: 'Region' },
        { key: 'submission_date',          label: 'Submitted' },
        { key: 'intake_approval_date',     label: 'Intake Approved' },
        { key: 'intake_name',              label: 'Intake Clerk' },
        { key: 'assessment_approval_date', label: 'Assessment Approved' },
        { key: 'assessment_name',          label: 'Assessment Officer' },
        { key: 'rejection_reason',         label: 'Rejection Reason' },
    ];

    const csv = toCSV(rows, columns);

    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const meta = await saveReportRecord(client, { reportName: 'Applications Report', csvContent: csv, adminUserId });
        await client.query('COMMIT');
        return { rows, csv, meta, columns };
    } catch (err) {
        await client.query('ROLLBACK');
        return { rows, csv, meta: null, columns }; // non-fatal if save fails
    } finally {
        client.release();
    }
}

async function generateUsersReport(filters, adminUserId) {
    const rows = await fetchUsersData(filters);
    const columns = [
        { key: 'applicant_id',            label: 'User ID' },
        { key: 'full_name',               label: 'Full Name' },
        { key: 'email',                   label: 'Email' },
        { key: 'phone_number',            label: 'Phone' },
        { key: 'region',                  label: 'Region' },
        { key: 'department_id',           label: 'Department' },
        { key: 'id_number',               label: 'ID Number' },
        { key: 'registration_status',     label: 'Registration Status' },
        { key: 'created_at',              label: 'Registered On' },
    ];

    const csv = toCSV(rows, columns);

    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const meta = await saveReportRecord(client, { reportName: 'Users Report', csvContent: csv, adminUserId });
        await client.query('COMMIT');
        return { rows, csv, meta, columns };
    } catch (err) {
        await client.query('ROLLBACK');
        return { rows, csv, meta: null, columns };
    } finally {
        client.release();
    }
}

async function generateSlaReport(adminUserId) {
    const rows = await fetchSlaData();
    const columns = [
        { key: 'application_id',     label: 'Application ID' },
        { key: 'application_status', label: 'Stage' },
        { key: 'first_name',         label: 'First Name' },
        { key: 'last_name',          label: 'Last Name' },
        { key: 'email',              label: 'Email' },
        { key: 'region',             label: 'Region' },
        { key: 'department_id',      label: 'Department' },
        { key: 'submission_date',    label: 'Submitted' },
        { key: 'stage_entry_date',   label: 'Stage Started' },
        { key: 'sla_days',           label: 'SLA (days)' },
        { key: 'days_in_stage',      label: 'Days in Stage' },
        { key: 'sla_status',         label: 'SLA Status' },
    ];

    const csv = toCSV(rows, columns);

    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const meta = await saveReportRecord(client, { reportName: 'SLA Compliance Report', csvContent: csv, adminUserId });
        await client.query('COMMIT');
        return { rows, csv, meta, columns };
    } catch (err) {
        await client.query('ROLLBACK');
        return { rows, csv, meta: null, columns };
    } finally {
        client.release();
    }
}

async function getReportHistory(filters = {}) {
    const limit  = Math.min(parseInt(filters.limit  || 50), 200);
    const offset = parseInt(filters.offset || 0);

    const result = await db.query(`
        SELECT r.report_id, r.report_name, r.generated_date, r.file_path,
               ou.first_name || ' ' || ou.last_name AS generated_by,
               ou.email AS generated_by_email
        FROM report r
        JOIN operational_user ou ON r.admin_op_user_id = ou.op_user_id
        ORDER BY r.generated_date DESC
        LIMIT $1 OFFSET $2
    `, [limit, offset]);

    const count = await db.query(`SELECT COUNT(*) FROM report`);

    return { reports: result.rows, total: parseInt(count.rows[0].count), limit, offset };
}

module.exports = {
    generateApplicationsReport,
    generateUsersReport,
    generateSlaReport,
    getReportHistory,
};
