const db  = require('../config/db');
const SLA = require('../config/slaConfig');

// ── Core CTE: SLA thresholds are inlined as integer literals (no parameter
// type-inference ambiguity with node-postgres). Only filter/limit/offset
// values are passed as bound parameters — those start at $1.

function buildSlaCte() {
    const iDays = parseInt(SLA.Pending.sla_days);
    const aDays = parseInt(SLA.Pending_Assessment.sla_days);
    const warnPct = parseFloat(SLA.Pending.warning_threshold);   // e.g. 0.8

    return `
WITH stage_times AS (
    SELECT
        a.application_id,
        a.application_status,
        a.submission_date,
        a.last_updated,
        a.applicant_id,
        CASE
            WHEN a.application_status = 'Pending'
                THEN a.submission_date
            WHEN a.application_status = 'Pending_Assessment'
                THEN (SELECT ap.approval_date FROM approval ap
                      WHERE ap.application_id = a.application_id
                        AND ap.approval_stage = 'intake'
                      ORDER BY ap.approval_date DESC LIMIT 1)
        END                                       AS stage_entry_date,
        CASE
            WHEN a.application_status = 'Pending'            THEN ${iDays}
            WHEN a.application_status = 'Pending_Assessment' THEN ${aDays}
        END                                       AS sla_days,
        CASE
            WHEN a.application_status = 'Pending'            THEN 'Intake Review'
            WHEN a.application_status = 'Pending_Assessment' THEN 'Assessment Review'
        END                                       AS stage_name
    FROM application a
    WHERE a.application_status IN ('Pending', 'Pending_Assessment')
),
sla_calc AS (
    SELECT
        st.*,
        ROUND(
            EXTRACT(EPOCH FROM (NOW() - st.stage_entry_date)) / 86400, 1
        )::numeric                                                    AS days_in_stage,
        ROUND(
            EXTRACT(EPOCH FROM (NOW() - st.stage_entry_date)) / 86400
            / NULLIF(st.sla_days, 0) * 100
        )::int                                                        AS sla_percent_used,
        CASE
            WHEN EXTRACT(EPOCH FROM (NOW() - st.stage_entry_date)) / 86400
                 > st.sla_days
                THEN 'breached'
            WHEN EXTRACT(EPOCH FROM (NOW() - st.stage_entry_date)) / 86400
                 > st.sla_days * ${warnPct}
                THEN 'approaching'
            ELSE 'within'
        END                                                           AS sla_status
    FROM stage_times st
    WHERE st.stage_entry_date IS NOT NULL
)
`;
}

// ── Dashboard summary ─────────────────────────────────────────────────────────

async function getSlaDashboard() {
    const result = await db.query(
        buildSlaCte() + `
        SELECT
            sc.application_status,
            sc.stage_name,
            COUNT(*)                                   AS total,
            COUNT(*) FILTER (WHERE sc.sla_status = 'within')      AS within_sla,
            COUNT(*) FILTER (WHERE sc.sla_status = 'approaching')  AS approaching_sla,
            COUNT(*) FILTER (WHERE sc.sla_status = 'breached')     AS breached_sla,
            ROUND(AVG(sc.days_in_stage), 1)            AS avg_days_in_stage,
            MAX(sc.days_in_stage)                      AS max_days_in_stage,
            MIN(sc.sla_days)                           AS sla_threshold_days
        FROM sla_calc sc
        GROUP BY sc.application_status, sc.stage_name
        ORDER BY sc.application_status`
        // no bound params — all thresholds are inlined by buildSlaCte()
    );

    const stageRows = result.rows;

    const overall = stageRows.reduce(
        (acc, r) => {
            acc.total         += parseInt(r.total);
            acc.within        += parseInt(r.within_sla);
            acc.approaching   += parseInt(r.approaching_sla);
            acc.breached      += parseInt(r.breached_sla);
            return acc;
        },
        { total: 0, within: 0, approaching: 0, breached: 0 }
    );

    overall.compliance_pct = overall.total > 0
        ? Math.round((overall.within / overall.total) * 100)
        : 100;

    return { stages: stageRows, overall };
}

// ── Active applications with SLA status (filterable) ─────────────────────────

async function getSlaApplications(filters = {}) {
    const params  = [];
    const clauses = [];
    let idx = 1;   // thresholds are inlined; params start at $1

    if (filters.sla_status) {
        clauses.push(`sc.sla_status = $${idx++}`);
        params.push(filters.sla_status);
    }
    if (filters.application_status) {
        clauses.push(`sc.application_status = $${idx++}`);
        params.push(filters.application_status);
    }
    if (filters.region) {
        clauses.push(`a.region = $${idx++}`);
        params.push(filters.region);
    }
    if (filters.department_id) {
        clauses.push(`a.department_id = $${idx++}`);
        params.push(filters.department_id);
    }

    const where  = clauses.length ? `AND ${clauses.join(' AND ')}` : '';
    const limit  = Math.min(parseInt(filters.limit  || 50), 200);
    const offset = parseInt(filters.offset || 0);
    const cte    = buildSlaCte();

    const [dataResult, countResult] = await Promise.all([
        db.query(
            cte + `
            SELECT
                sc.application_id,
                sc.application_status,
                sc.stage_name,
                sc.submission_date,
                sc.stage_entry_date,
                sc.sla_days,
                sc.days_in_stage,
                sc.sla_percent_used,
                sc.sla_status,
                a.first_name         AS applicant_first_name,
                a.last_name          AS applicant_last_name,
                a.email              AS applicant_email,
                a.region             AS applicant_region,
                a.department_id,
                a.id_number
            FROM sla_calc sc
            JOIN applicant a ON sc.applicant_id = a.applicant_id
            WHERE 1=1 ${where}
            ORDER BY sc.sla_percent_used DESC, sc.days_in_stage DESC
            LIMIT $${idx} OFFSET $${idx + 1}`,
            [...params, limit, offset]
        ),
        db.query(
            cte + `
            SELECT COUNT(*) AS total
            FROM sla_calc sc
            JOIN applicant a ON sc.applicant_id = a.applicant_id
            WHERE 1=1 ${where}`,
            params
        ),
    ]);

    return {
        applications: dataResult.rows,
        total:        parseInt(countResult.rows[0].total),
        limit,
        offset,
        sla_config:   {
            intake_days:     SLA.Pending.sla_days,
            assessment_days: SLA.Pending_Assessment.sla_days,
            warning_at:      `${SLA.Pending.warning_threshold * 100}%`,
        },
    };
}

// ── Single application SLA detail ─────────────────────────────────────────────

async function getApplicationSlaDetail(applicationId) {
    // Full approval history with stage-by-stage SLA analysis
    const appResult = await db.query(
        `SELECT
             a.application_id,
             a.application_status,
             a.submission_date,
             a.last_updated,
             a.rejection_reason,
             ap.first_name, ap.last_name, ap.email,
             ap.region, ap.department_id, ap.id_number
         FROM application a
         JOIN applicant ap ON a.applicant_id = ap.applicant_id
         WHERE a.application_id = $1`,
        [applicationId]
    );

    if (appResult.rows.length === 0) throw new Error(`Application #${applicationId} not found.`);

    const app = appResult.rows[0];

    // All approval events for this application
    const historyResult = await db.query(
        `SELECT
             ap.approval_stage,
             ap.approval_status,
             ap.approval_date,
             ap.notes,
             ou.first_name AS approver_first_name,
             ou.last_name  AS approver_last_name,
             ou.user_role  AS approver_role
         FROM approval ap
         JOIN operational_user ou ON ap.approver_op_user_id = ou.op_user_id
         WHERE ap.application_id = $1
         ORDER BY ap.approval_date ASC`,
        [applicationId]
    );

    const history      = historyResult.rows;
    const intakeEvent      = history.find(h => h.approval_stage === 'intake');
    const assessmentEvent  = history.find(h => h.approval_stage === 'assessment');

    // Build stage-by-stage SLA breakdown
    const stages = [];

    // Stage 1: Intake Review
    const intakeStart = app.submission_date;
    const intakeEnd   = intakeEvent?.approval_date || null;
    const intakeDays  = intakeEnd
        ? parseFloat(((new Date(intakeEnd) - new Date(intakeStart)) / 86400000).toFixed(1))
        : parseFloat(((Date.now() - new Date(intakeStart)) / 86400000).toFixed(1));

    stages.push({
        stage:        'Intake Review',
        status:       intakeEvent ? intakeEvent.approval_status : 'Pending',
        started_at:   intakeStart,
        completed_at: intakeEnd,
        days_taken:   intakeDays,
        sla_days:     SLA.Pending.sla_days,
        sla_status:   slaStatus(intakeDays, SLA.Pending.sla_days, SLA.Pending.warning_threshold, !!intakeEnd),
        approver:     intakeEvent ? `${intakeEvent.approver_first_name} ${intakeEvent.approver_last_name}` : null,
        notes:        intakeEvent?.notes || null,
    });

    // Stage 2: Assessment Review (only if it reached this stage)
    if (intakeEvent?.approval_status === 'Approved') {
        const assessmentStart = intakeEvent.approval_date;
        const assessmentEnd   = assessmentEvent?.approval_date || null;
        const assessmentDays  = assessmentEnd
            ? parseFloat(((new Date(assessmentEnd) - new Date(assessmentStart)) / 86400000).toFixed(1))
            : parseFloat(((Date.now() - new Date(assessmentStart)) / 86400000).toFixed(1));

        stages.push({
            stage:        'Assessment Review',
            status:       assessmentEvent ? assessmentEvent.approval_status : 'Pending',
            started_at:   assessmentStart,
            completed_at: assessmentEnd,
            days_taken:   assessmentDays,
            sla_days:     SLA.Pending_Assessment.sla_days,
            sla_status:   slaStatus(assessmentDays, SLA.Pending_Assessment.sla_days, SLA.Pending_Assessment.warning_threshold, !!assessmentEnd),
            approver:     assessmentEvent ? `${assessmentEvent.approver_first_name} ${assessmentEvent.approver_last_name}` : null,
            notes:        assessmentEvent?.notes || null,
        });
    }

    const totalDays = parseFloat(
        ((Date.now() - new Date(app.submission_date)) / 86400000).toFixed(1)
    );

    return { application: app, stages, total_days: totalDays };
}

function slaStatus(days, sla_days, warning_threshold, isCompleted) {
    if (isCompleted) {
        return days > sla_days ? 'breached' : 'met';
    }
    if (days > sla_days)             return 'breached';
    if (days > sla_days * warning_threshold) return 'approaching';
    return 'within';
}

module.exports = { getSlaDashboard, getSlaApplications, getApplicationSlaDetail, buildSlaCte };
