// src/services/approverService.js
const db = require('../config/db');
const notificationService = require('./notificationService');
const auditService        = require('./auditService');
const emailService        = require('./emailService');
const SLA                 = require('../config/slaConfig');

function friendlyError(error, context = 'operation') {
    const msg = error.message || '';
    if (msg.includes('not found')) return msg;
    if (msg.includes('already been')) return msg;
    if (msg.includes('not authorised')) return msg;
    if (msg.includes('cannot')) return msg;
    console.error(`❌ ApproverService [${context}]:`, error);
    return `We could not complete this ${context}. Please try again.`;
}

// Fetch full application detail — uses the provided client (for transactions)
async function getApplicationDetail(client, applicationId) {
    const result = await client.query(`
        SELECT a.application_id,
               a.application_status,
               a.submission_date,
               a.last_updated,
               a.rejection_reason,
               ap.applicant_id,
               ap.title                                                      AS applicant_title,
               ap.first_name                                                 AS applicant_first_name,
               ap.last_name                                                  AS applicant_last_name,
               ap.email                                                      AS applicant_email,
               ap.phone_number                                               AS applicant_phone,
               ap.region                                                     AS applicant_region,
               ap.id_number,
               ap.department_id,
               ap.registration_status,
               (SELECT json_agg(ap_inner ORDER BY ap_inner.approval_date ASC)
                FROM (SELECT ap2.approval_id,
                             ap2.approval_stage,
                             ap2.approval_status,
                             ap2.approval_date,
                             ap2.notes,
                             ou.first_name AS approver_first_name,
                             ou.last_name  AS approver_last_name,
                             ou.user_role  AS approver_role
                      FROM approval ap2
                               JOIN operational_user ou ON ap2.approver_op_user_id = ou.op_user_id
                      WHERE ap2.application_id = a.application_id) ap_inner) AS approval_history
        FROM application a
                 JOIN applicant ap ON a.applicant_id = ap.applicant_id
        WHERE a.application_id = $1
    `, [applicationId]);

    return result.rows[0] || null;
}

class ApproverService {

    // ── SHARED: Get a single application ───────────────────────────────────────
    async getApplicationById(applicationId) {
        const client = await db.connect();
        try {
            const app = await getApplicationDetail(client, applicationId);
            if (!app) throw new Error(`Application #${applicationId} not found.`);
            return app;
        } finally {
            client.release();
        }
    }

    // ── SHARED: Application stats ──────────────────────────────────────────────
    async getApproverStats(approverId, approverRole) {
        const client = await db.connect();
        try {
            const ownedStatus = approverRole === 'Intake_Clerk' ? 'Pending' : 'Pending_Assessment';
            const ownedStage = approverRole === 'Intake_Clerk' ? 'intake' : 'assessment';

            // Single query using CTEs — uses exactly 1 connection instead of 4
            const result = await client.query(`
                WITH user_check AS (SELECT op_user_id, user_role
                                    FROM operational_user
                                    WHERE op_user_id = $1),
                     pending AS (SELECT COUNT(*) AS count
                FROM application
                WHERE application_status = $2
                    )
                    , decisions AS (
                SELECT
                    COUNT (*) FILTER (WHERE approval_status = 'Approved') AS approved, COUNT (*) FILTER (WHERE approval_status = 'Rejected') AS rejected, COALESCE (ROUND(AVG (
                    EXTRACT (EPOCH FROM (ap.approval_date - a.submission_date)) / 86400
                    ):: numeric, 1), 0) AS avg_days
                FROM approval ap
                    JOIN application a
                ON ap.application_id = a.application_id
                WHERE ap.approver_op_user_id = $1
                  AND ap.approval_stage = $3
                    )
                SELECT (SELECT op_user_id FROM user_check) AS verified_user_id,
                       (SELECT user_role FROM user_check)  AS user_role,
                       (SELECT count FROM pending)         AS pending_count,
                       (SELECT approved FROM decisions)    AS approved_count,
                       (SELECT rejected FROM decisions)    AS rejected_count,
                       (SELECT avg_days FROM decisions)    AS avg_days
            `, [approverId, ownedStatus, ownedStage]);

            const row = result.rows[0];

            if (!row.verified_user_id) {
                throw new Error(`User with ID ${approverId} not found in operational_user table`);
            }

            return {
                pending_in_queue: parseInt(row.pending_count || 0),
                total_approved: parseInt(row.approved_count || 0),
                total_rejected: parseInt(row.rejected_count || 0),
                avg_decision_days: parseFloat(row.avg_days || 0),
            };
        } catch (error) {
            console.error('Detailed error in getApproverStats:', error);
            throw new Error(`Database error: ${error.message}`);
        } finally {
            client.release();
        }
    }

    // ── INTAKE QUEUE ───────────────────────────────────────────────────────────
    async getIntakeQueue(filters = {}) {
        const client = await db.connect();
        try {
            const params = ['Pending'];
            const clauses = [`a.application_status = $1`];
            let idx = 2;

            if (filters.region) {
                clauses.push(`ap.region = $${idx++}`);
                params.push(filters.region);
            }
            if (filters.department_id) {
                clauses.push(`ap.department_id = $${idx++}`);
                params.push(filters.department_id);
            }
            if (filters.date_from) {
                clauses.push(`a.submission_date >= $${idx++}`);
                params.push(filters.date_from);
            }
            if (filters.date_to) {
                clauses.push(`a.submission_date <= $${idx++}`);
                params.push(filters.date_to);
            }

            const limit = Math.min(parseInt(filters.limit || 50), 200);
            const offset = parseInt(filters.offset || 0);

            const result = await client.query(`
                SELECT a.application_id,
                       a.application_status,
                       a.submission_date,
                       a.last_updated,
                       ap.title      AS applicant_title,
                       ap.first_name AS applicant_first_name,
                       ap.last_name  AS applicant_last_name,
                       ap.region     AS applicant_region,
                       ap.department_id,
                       ap.id_number,
                       ROUND(
                               EXTRACT(EPOCH FROM (NOW() - a.submission_date)) / 86400
                       )::int                                                    AS days_waiting,
                       $${idx}::int                                              AS sla_days,
                       CASE
                           WHEN EXTRACT(EPOCH FROM (NOW() - a.submission_date)) / 86400 > $${idx}
                               THEN 'breached'
                           WHEN EXTRACT(EPOCH FROM (NOW() - a.submission_date)) / 86400 > $${idx} * 0.8
                               THEN 'approaching'
                           ELSE 'within'
                       END                                                       AS sla_status,
                       LEAST(
                           ROUND(
                               EXTRACT(EPOCH FROM (NOW() - a.submission_date)) / 86400
                               / NULLIF($${idx}, 0) * 100
                           )::int,
                           999
                       )                                                         AS sla_percent_used
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE ${clauses.join(' AND ')}
                ORDER BY a.submission_date ASC LIMIT $${idx + 1}
                OFFSET $${idx + 2}
            `, [...params, SLA.Pending.sla_days, limit, offset]);
            idx += 3;

            const countResult = await client.query(`
                SELECT COUNT(*) AS total
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE ${clauses.join(' AND ')}
            `, params);

            return {
                applications: result.rows,
                total: parseInt(countResult.rows[0].total),
                limit,
                offset,
            };
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching intake queue'));
        } finally {
            client.release();
        }
    }

    // ── INTAKE APPROVE ─────────────────────────────────────────────────────────
    async intakeApprove(applicationId, intakeClerkId, notes = null) {
        let client = null;
        try {
            client = await db.connect();
            await client.query('BEGIN');

            const app = await getApplicationDetail(client, applicationId);
            if (!app) throw new Error(`Application #${applicationId} not found.`);

            if (app.application_status !== 'Pending') {
                throw new Error(
                    `This application cannot be approved at the intake stage — ` +
                    `current status is "${app.application_status}".`
                );
            }

            await client.query(`
                UPDATE application
                SET application_status = 'Pending_Assessment',
                    last_updated       = NOW()
                WHERE application_id = $1
            `, [applicationId]);

            await client.query(`
                INSERT INTO approval
                (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                VALUES ($1, $2, 'Approved', 'intake', NOW(), $3)
            `, [applicationId, intakeClerkId, notes]);

            await auditService.log(client, {
                actorId:    intakeClerkId,
                actorType:  'Operational',
                action:     'APPLICATION_APPROVED_INTAKE',
                entityType: 'application',
                entityId:   applicationId,
                oldValue:   { status: 'Pending' },
                newValue:   { status: 'Pending_Assessment', notes },
            });

            await notificationService.createNotification(
                app.applicant_id,
                'Applicant',
                'Application Approved at Intake',
                `Your application has been approved at intake and has been forwarded for means-test assessment.`
            );

            const assessmentUsers = await client.query(`
                SELECT op_user_id
                FROM operational_user
                WHERE user_role = 'Assessment_Officer'
            `);

            for (const au of assessmentUsers.rows) {
                await notificationService.createNotification(
                    au.op_user_id,
                    'Operational',
                    'New Application Awaiting Assessment',
                    `Application #${applicationId} for ${app.applicant_first_name} ${app.applicant_last_name} has been approved at intake and requires your means-test assessment.`
                );
            }

            await client.query('COMMIT');

            emailService.sendApplicationApprovedByManager(
                app.applicant_email, app.applicant_first_name, applicationId
            ).catch(() => {});

            return {
                success: true,
                message: `Application #${applicationId} has been approved and forwarded for assessment.`,
                application_id: applicationId,
                new_status: 'Pending_Assessment',
            };

        } catch (error) {
            if (client) {
                await client.query('ROLLBACK');
            }
            console.error('intakeApprove error:', error);
            return {success: false, message: friendlyError(error, 'approving application')};
        } finally {
            if (client) {
                client.release();
            }
        }
    }

    // ── INTAKE REJECT ──────────────────────────────────────────────────────────
    async intakeReject(applicationId, intakeClerkId, rejectionReason) {
        let client = null;
        try {
            client = await db.connect();
            await client.query('BEGIN');

            const app = await getApplicationDetail(client, applicationId);
            if (!app) throw new Error(`Application #${applicationId} not found.`);

            if (app.application_status !== 'Pending') {
                throw new Error(
                    `This application cannot be rejected at the intake stage — ` +
                    `current status is "${app.application_status}".`
                );
            }

            if (!rejectionReason?.trim()) {
                throw new Error('A rejection reason is required.');
            }

            await client.query(`
                UPDATE application
                SET application_status = 'Rejected',
                    rejection_reason   = $2,
                    last_updated       = NOW()
                WHERE application_id = $1
            `, [applicationId, rejectionReason.trim()]);

            await client.query(`
                INSERT INTO approval
                (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                VALUES ($1, $2, 'Rejected', 'intake', NOW(), $3)
            `, [applicationId, intakeClerkId, rejectionReason.trim()]);

            await auditService.log(client, {
                actorId:    intakeClerkId,
                actorType:  'Operational',
                action:     'APPLICATION_REJECTED_INTAKE',
                entityType: 'application',
                entityId:   applicationId,
                oldValue:   { status: 'Pending' },
                newValue:   { status: 'Rejected', rejection_reason: rejectionReason.trim() },
            });

            await notificationService.createNotification(
                app.applicant_id,
                'Applicant',
                'Application Rejected at Intake',
                `Your application has not been approved at intake. Reason: ${rejectionReason}. Please contact your local office if you have questions.`
            );

            await client.query('COMMIT');

            emailService.sendApplicationRejected(
                app.applicant_email, app.applicant_first_name, applicationId, rejectionReason
            ).catch(() => {});

            return {
                success: true,
                message: `Application #${applicationId} has been rejected.`,
                application_id: applicationId,
                new_status: 'Rejected',
            };

        } catch (error) {
            if (client) {
                await client.query('ROLLBACK');
            }
            console.error('intakeReject error:', error);
            return {success: false, message: friendlyError(error, 'rejecting application')};
        } finally {
            if (client) {
                client.release();
            }
        }
    }

    // ── ASSESSMENT QUEUE ───────────────────────────────────────────────────────
    async getAssessmentQueue(filters = {}) {
        const client = await db.connect();
        try {
            const params = ['Pending_Assessment'];
            const clauses = [`a.application_status = $1`];
            let idx = 2;

            if (filters.region) {
                clauses.push(`ap.region = $${idx++}`);
                params.push(filters.region);
            }
            if (filters.department_id) {
                clauses.push(`ap.department_id = $${idx++}`);
                params.push(filters.department_id);
            }
            if (filters.date_from) {
                clauses.push(`a.submission_date >= $${idx++}`);
                params.push(filters.date_from);
            }
            if (filters.date_to) {
                clauses.push(`a.submission_date <= $${idx++}`);
                params.push(filters.date_to);
            }

            const limit = Math.min(parseInt(filters.limit || 50), 200);
            const offset = parseInt(filters.offset || 0);

            const result = await client.query(`
                SELECT a.application_id,
                       a.application_status,
                       a.submission_date,
                       a.last_updated,
                       ap.title                                                          AS applicant_title,
                       ap.first_name                                                     AS applicant_first_name,
                       ap.last_name                                                      AS applicant_last_name,
                       ap.region                                                         AS applicant_region,
                       ap.department_id,
                       ap.id_number,
                       ap_intake.notes                                                    AS intake_notes,
                       intake.first_name                                                  AS intake_first_name,
                       intake.last_name                                                   AS intake_last_name,
                       ap_intake.approval_date                                            AS intake_approval_date,
                       -- Assessment SLA measured from when intake approved, not submission date
                       ROUND(
                           EXTRACT(EPOCH FROM (NOW() - COALESCE(ap_intake.approval_date, a.submission_date))) / 86400
                       )::int                                                             AS days_waiting,
                       $${idx}::int                                                       AS sla_days,
                       CASE
                           WHEN EXTRACT(EPOCH FROM (NOW() - COALESCE(ap_intake.approval_date, a.submission_date))) / 86400 > $${idx}
                               THEN 'breached'
                           WHEN EXTRACT(EPOCH FROM (NOW() - COALESCE(ap_intake.approval_date, a.submission_date))) / 86400 > $${idx} * 0.8
                               THEN 'approaching'
                           ELSE 'within'
                       END                                                                AS sla_status,
                       LEAST(
                           ROUND(
                               EXTRACT(EPOCH FROM (NOW() - COALESCE(ap_intake.approval_date, a.submission_date))) / 86400
                               / NULLIF($${idx}, 0) * 100
                           )::int,
                           999
                       )                                                                  AS sla_percent_used
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                         LEFT JOIN approval ap_intake ON ap_intake.application_id = a.application_id
                    AND ap_intake.approval_stage = 'intake'
                         LEFT JOIN operational_user intake ON ap_intake.approver_op_user_id = intake.op_user_id
                WHERE ${clauses.join(' AND ')}
                ORDER BY a.submission_date ASC LIMIT $${idx + 1}
                OFFSET $${idx + 2}
            `, [...params, SLA.Pending_Assessment.sla_days, limit, offset]);
            idx += 3;

            const countResult = await client.query(`
                SELECT COUNT(*) AS total
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE ${clauses.join(' AND ')}
            `, params);

            return {
                applications: result.rows,
                total: parseInt(countResult.rows[0].total),
                limit,
                offset,
            };
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching assessment queue'));
        } finally {
            client.release();
        }
    }

    // ── ASSESSMENT APPROVE ─────────────────────────────────────────────────────
    async assessmentApprove(applicationId, assessmentOfficerId, notes = null) {
        let client = null;
        try {
            client = await db.connect();
            await client.query('BEGIN');

            const app = await getApplicationDetail(client, applicationId);
            if (!app) throw new Error(`Application #${applicationId} not found.`);

            if (app.application_status !== 'Pending_Assessment') {
                throw new Error(
                    `This application cannot be approved at the assessment stage — ` +
                    `current status is "${app.application_status}".`
                );
            }

            await client.query(`
                UPDATE application
                SET application_status = 'Approved',
                    last_updated       = NOW()
                WHERE application_id = $1
            `, [applicationId]);

            await client.query(`
                INSERT INTO approval
                (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                VALUES ($1, $2, 'Approved', 'assessment', NOW(), $3)
            `, [applicationId, assessmentOfficerId, notes]);

            await auditService.log(client, {
                actorId:    assessmentOfficerId,
                actorType:  'Operational',
                action:     'APPLICATION_APPROVED_ASSESSMENT',
                entityType: 'application',
                entityId:   applicationId,
                oldValue:   { status: 'Pending_Assessment' },
                newValue:   { status: 'Approved', notes },
            });

            await notificationService.createNotification(
                app.applicant_id,
                'Applicant',
                'Application Fully Approved',
                `Great news! Your application has been fully approved. You will be notified once your service enrollment is set up.`
            );

            const admins = await client.query(`
                SELECT op_user_id
                FROM operational_user
                WHERE user_role = 'Admin'
            `);

            for (const admin of admins.rows) {
                await notificationService.createNotification(
                    admin.op_user_id,
                    'Operational',
                    'Application Ready for Enrollment',
                    `Application #${applicationId} for ${app.applicant_first_name} ${app.applicant_last_name} has been fully approved and is ready for service enrollment.`
                );
            }

            await client.query('COMMIT');

            emailService.sendApplicationFullyApproved(
                app.applicant_email, app.applicant_first_name, applicationId
            ).catch(() => {});

            return {
                success: true,
                message: `Application #${applicationId} has been fully approved.`,
                application_id: applicationId,
                new_status: 'Approved',
            };

        } catch (error) {
            if (client) {
                await client.query('ROLLBACK');
            }
            console.error('assessmentApprove error:', error);
            return {success: false, message: friendlyError(error, 'approving application')};
        } finally {
            if (client) {
                client.release();
            }
        }
    }

    // ── ASSESSMENT REJECT ──────────────────────────────────────────────────────
    async assessmentReject(applicationId, assessmentOfficerId, rejectionReason) {
        let client = null;
        try {
            client = await db.connect();
            await client.query('BEGIN');

            const app = await getApplicationDetail(client, applicationId);
            if (!app) throw new Error(`Application #${applicationId} not found.`);

            if (app.application_status !== 'Pending_Assessment') {
                throw new Error(
                    `This application cannot be rejected at the assessment stage — ` +
                    `current status is "${app.application_status}".`
                );
            }

            if (!rejectionReason?.trim()) {
                throw new Error('A rejection reason is required.');
            }

            await client.query(`
                UPDATE application
                SET application_status = 'Rejected',
                    rejection_reason   = $2,
                    last_updated       = NOW()
                WHERE application_id = $1
            `, [applicationId, rejectionReason.trim()]);

            await client.query(`
                INSERT INTO approval
                (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                VALUES ($1, $2, 'Rejected', 'assessment', NOW(), $3)
            `, [applicationId, assessmentOfficerId, rejectionReason.trim()]);

            await auditService.log(client, {
                actorId:    assessmentOfficerId,
                actorType:  'Operational',
                action:     'APPLICATION_REJECTED_ASSESSMENT',
                entityType: 'application',
                entityId:   applicationId,
                oldValue:   { status: 'Pending_Assessment' },
                newValue:   { status: 'Rejected', rejection_reason: rejectionReason.trim() },
            });

            await notificationService.createNotification(
                app.applicant_id,
                'Applicant',
                'Application Rejected at Assessment',
                `Unfortunately your application has been rejected at the assessment stage. Reason: ${rejectionReason}. Please contact your local office if you have questions.`
            );

            if (app.approval_history?.length) {
                const intakeApproval = app.approval_history.find(h => h.approval_stage === 'intake');
                if (intakeApproval) {
                    const intakeRow = await client.query(
                        `SELECT op_user_id
                         FROM approval
                         WHERE application_id = $1
                           AND approval_stage = 'intake' LIMIT 1`,
                        [applicationId]
                    );
                    if (intakeRow.rows.length) {
                        await notificationService.createNotification(
                            intakeRow.rows[0].op_user_id,
                            'Operational',
                            'Application Rejected at Assessment Stage',
                            `Application #${applicationId} that you approved has been rejected at assessment. Reason: ${rejectionReason}.`
                        );
                    }
                }
            }

            await client.query('COMMIT');

            return {
                success: true,
                message: `Application #${applicationId} has been rejected at the assessment stage.`,
                application_id: applicationId,
                new_status: 'Rejected',
            };

        } catch (error) {
            if (client) {
                await client.query('ROLLBACK');
            }
            console.error('assessmentReject error:', error);
            return {success: false, message: friendlyError(error, 'rejecting application')};
        } finally {
            if (client) {
                client.release();
            }
        }
    }

    // ── APPLICATION HISTORY ────────────────────────────────────────────────────
    async getApplicationHistory(applicationId) {
        try {
            const result = await db.query(`
                SELECT ap.approval_id,
                       ap.approval_stage,
                       ap.approval_status,
                       ap.approval_date,
                       ap.notes,
                       ou.first_name AS approver_first_name,
                       ou.last_name  AS approver_last_name,
                       ou.user_role  AS approver_role,
                       ou.email      AS approver_email
                FROM approval ap
                         JOIN operational_user ou ON ap.approver_op_user_id = ou.op_user_id
                WHERE ap.application_id = $1
                ORDER BY ap.approval_date ASC
            `, [applicationId]);

            return result.rows;
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching application history'));
        }
    }
    // ── BULK INTAKE APPROVE ────────────────────────────────────────────────────
    async bulkIntakeApprove(applicationIds, intakeClerkId, notes = null) {
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const results = [];

            for (const appId of applicationIds) {
                const app = await getApplicationDetail(client, appId);
                if (!app || app.application_status !== 'Pending') {
                    results.push({ application_id: appId, success: false,
                        message: `Skipped: status is "${app?.application_status || 'not found'}"` });
                    continue;
                }
                await client.query(
                    `UPDATE application SET application_status='Pending_Assessment', last_updated=NOW() WHERE application_id=$1`,
                    [appId]
                );
                await client.query(
                    `INSERT INTO approval (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                     VALUES ($1,$2,'Approved','intake',NOW(),$3)`,
                    [appId, intakeClerkId, notes]
                );
                await auditService.log(client, {
                    actorId: intakeClerkId, actorType: 'Operational',
                    action: 'APPLICATION_APPROVED_INTAKE_BULK', entityType: 'application', entityId: appId,
                    oldValue: { status: 'Pending' }, newValue: { status: 'Pending_Assessment' },
                });
                results.push({ application_id: appId, applicant_id: app.applicant_id, success: true, new_status: 'Pending_Assessment' });
            }

            await client.query('COMMIT');

            // Fire-and-forget notifications
            for (const r of results.filter(r => r.success)) {
                notificationService.createNotification(r.applicant_id, 'Applicant',
                    'Application Approved at Intake', 'Your application has been approved at intake and forwarded for assessment.'
                ).catch(() => {});
            }

            const succeeded = results.filter(r => r.success).length;
            return { results, total: applicationIds.length, succeeded, failed: results.length - succeeded };
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }

    // ── BULK INTAKE REJECT ─────────────────────────────────────────────────────
    async bulkIntakeReject(applicationIds, intakeClerkId, rejectionReason) {
        if (!rejectionReason?.trim()) throw new Error('A rejection reason is required for bulk rejection.');
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const results = [];

            for (const appId of applicationIds) {
                const app = await getApplicationDetail(client, appId);
                if (!app || app.application_status !== 'Pending') {
                    results.push({ application_id: appId, success: false,
                        message: `Skipped: status is "${app?.application_status || 'not found'}"` });
                    continue;
                }
                await client.query(
                    `UPDATE application SET application_status='Rejected', rejection_reason=$2, last_updated=NOW() WHERE application_id=$1`,
                    [appId, rejectionReason.trim()]
                );
                await client.query(
                    `INSERT INTO approval (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                     VALUES ($1,$2,'Rejected','intake',NOW(),$3)`,
                    [appId, intakeClerkId, rejectionReason.trim()]
                );
                await auditService.log(client, {
                    actorId: intakeClerkId, actorType: 'Operational',
                    action: 'APPLICATION_REJECTED_INTAKE_BULK', entityType: 'application', entityId: appId,
                    oldValue: { status: 'Pending' }, newValue: { status: 'Rejected', rejection_reason: rejectionReason.trim() },
                });
                results.push({ application_id: appId, success: true, new_status: 'Rejected' });
            }

            await client.query('COMMIT');

            const succeeded = results.filter(r => r.success).length;
            return { results, total: applicationIds.length, succeeded, failed: results.length - succeeded };
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }

    // ── BULK ASSESSMENT APPROVE ────────────────────────────────────────────────
    async bulkAssessmentApprove(applicationIds, assessmentOfficerId, notes = null) {
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const results = [];

            for (const appId of applicationIds) {
                const app = await getApplicationDetail(client, appId);
                if (!app || app.application_status !== 'Pending_Assessment') {
                    results.push({ application_id: appId, success: false,
                        message: `Skipped: status is "${app?.application_status || 'not found'}"` });
                    continue;
                }
                await client.query(
                    `UPDATE application SET application_status='Approved', last_updated=NOW() WHERE application_id=$1`,
                    [appId]
                );
                await client.query(
                    `INSERT INTO approval (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                     VALUES ($1,$2,'Approved','assessment',NOW(),$3)`,
                    [appId, assessmentOfficerId, notes]
                );
                await auditService.log(client, {
                    actorId: assessmentOfficerId, actorType: 'Operational',
                    action: 'APPLICATION_APPROVED_ASSESSMENT_BULK', entityType: 'application', entityId: appId,
                    oldValue: { status: 'Pending_Assessment' }, newValue: { status: 'Approved' },
                });
                results.push({ application_id: appId, success: true, new_status: 'Approved' });
            }

            await client.query('COMMIT');

            const succeeded = results.filter(r => r.success).length;
            return { results, total: applicationIds.length, succeeded, failed: results.length - succeeded };
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }

    // ── BULK ASSESSMENT REJECT ─────────────────────────────────────────────────
    async bulkAssessmentReject(applicationIds, assessmentOfficerId, rejectionReason) {
        if (!rejectionReason?.trim()) throw new Error('A rejection reason is required for bulk rejection.');
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const results = [];

            for (const appId of applicationIds) {
                const app = await getApplicationDetail(client, appId);
                if (!app || app.application_status !== 'Pending_Assessment') {
                    results.push({ application_id: appId, success: false,
                        message: `Skipped: status is "${app?.application_status || 'not found'}"` });
                    continue;
                }
                await client.query(
                    `UPDATE application SET application_status='Rejected', rejection_reason=$2, last_updated=NOW() WHERE application_id=$1`,
                    [appId, rejectionReason.trim()]
                );
                await client.query(
                    `INSERT INTO approval (application_id, approver_op_user_id, approval_status, approval_stage, approval_date, notes)
                     VALUES ($1,$2,'Rejected','assessment',NOW(),$3)`,
                    [appId, assessmentOfficerId, rejectionReason.trim()]
                );
                await auditService.log(client, {
                    actorId: assessmentOfficerId, actorType: 'Operational',
                    action: 'APPLICATION_REJECTED_ASSESSMENT_BULK', entityType: 'application', entityId: appId,
                    oldValue: { status: 'Pending_Assessment' }, newValue: { status: 'Rejected', rejection_reason: rejectionReason.trim() },
                });
                results.push({ application_id: appId, success: true, new_status: 'Rejected' });
            }

            await client.query('COMMIT');

            const succeeded = results.filter(r => r.success).length;
            return { results, total: applicationIds.length, succeeded, failed: results.length - succeeded };
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }

    // ── MY APPLICANTS — applicants in the same department as the caller ───────
    async getApplicantsByDepartment(departmentId, filters = {}) {
        const client = await db.connect();
        try {
            const params  = [departmentId];
            const clauses = [`ap.department_id = $1`];
            let idx = 2;

            if (filters.registration_status) {
                clauses.push(`ap.registration_status = $${idx++}`);
                params.push(filters.registration_status);
            }

            const limit  = Math.min(parseInt(filters.limit  || 50), 200);
            const offset = parseInt(filters.offset || 0);

            const result = await client.query(`
                SELECT
                    ap.applicant_id,
                    ap.title,
                    ap.first_name,
                    ap.last_name,
                    ap.email,
                    ap.phone_number,
                    ap.region,
                    ap.id_number,
                    ap.department_id,
                    ap.registration_status,
                    ap.created_at,
                    COUNT(a.application_id)                                            AS total_applications,
                    COUNT(a.application_id) FILTER (WHERE a.application_status = 'Pending')            AS pending,
                    COUNT(a.application_id) FILTER (WHERE a.application_status = 'Pending_Assessment')  AS pending_assessment,
                    COUNT(a.application_id) FILTER (WHERE a.application_status = 'Approved')            AS approved,
                    COUNT(a.application_id) FILTER (WHERE a.application_status = 'Rejected')            AS rejected
                FROM applicant ap
                LEFT JOIN application a ON a.applicant_id = ap.applicant_id
                WHERE ${clauses.join(' AND ')}
                GROUP BY ap.applicant_id
                ORDER BY ap.last_name ASC
                LIMIT $${idx} OFFSET $${idx + 1}
            `, [...params, limit, offset]);

            const countResult = await client.query(`
                SELECT COUNT(*) AS total
                FROM applicant ap
                WHERE ${clauses.join(' AND ')}
            `, params);

            return {
                clients:     result.rows,
                total:       parseInt(countResult.rows[0].total),
                department:  departmentId,
                limit,
                offset,
            };
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching department applicants'));
        } finally {
            client.release();
        }
    }
}

module.exports = new ApproverService();
