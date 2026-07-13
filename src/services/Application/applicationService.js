// services/applicationService.js
const db = require('../../config/db');
const NotificationService = require('../notificationService');
const auditService        = require('../auditService');
const emailService        = require('../emailService');

// ─── Utility: map raw errors to friendly messages ─────────────────────────────
function friendlyError(error, context = 'operation') {
    const msg = error.message || '';

    if (msg.includes('duplicate key')) {
        return 'A duplicate record was detected. Please check and try again.';
    }
    if (msg.includes('connect') || msg.includes('ECONNREFUSED')) {
        return 'We are having trouble reaching the server. Please try again shortly.';
    }
    if (msg.includes('not found') || msg.includes('not found')) {
        return msg;
    }

    console.error(`❌ ApplicationService error [${context}]:`, error);
    return `We could not complete this ${context}. Please try again.`;
}

class ApplicationService {

    // ─── ELIGIBILITY ──────────────────────────────────────────────────────────

    async checkUserEligibility(applicantId) {
        try {
            const result = await db.query(
                `SELECT registration_status FROM applicant WHERE applicant_id = $1`,
                [applicantId]
            );

            if (result.rows.length === 0) {
                return { eligible: false, reason: 'Your account could not be found. Please log in again.' };
            }

            const { registration_status } = result.rows[0];

            if (registration_status !== 'Verified') {
                const statusMessages = {
                    Pending: 'Your account is still pending review. You will be able to apply once your account has been verified.',
                    Profile_Completed: 'Your profile is under review. You will be notified once verification is complete.',
                    Rejected: 'Unfortunately your account verification was not successful. Please contact support for assistance.'
                };
                return {
                    eligible: false,
                    reason: statusMessages[registration_status] ||
                        `Your account status is "${registration_status}". Only verified accounts can submit applications.`
                };
            }

            return { eligible: true };
        } catch (error) {
            console.error('Error checking eligibility:', error);
            throw new Error(friendlyError(error, 'eligibility check'));
        }
    }

    // ─── SUBMIT APPLICATION ───────────────────────────────────────────────────

    async submitApplication(applicantId) {
        const client = await db.connect();

        try {
            await client.query('BEGIN');

            // 1. Check user eligibility
            const eligibility = await this.checkUserEligibility(applicantId);
            if (!eligibility.eligible) {
                throw new Error(eligibility.reason);
            }

            // 2. Check for an existing pending application
            const existingApp = await client.query(`
                SELECT application_id FROM application
                WHERE applicant_id = $1 AND application_status = 'Pending'
            `, [applicantId]);

            if (existingApp.rows.length > 0) {
                throw new Error(`You already have a pending application. Please wait for it to be reviewed before applying again.`);
            }

            // 3. Get applicant email for notification
            const applicantRow = await client.query(
                `SELECT email, first_name FROM applicant WHERE applicant_id = $1`, [applicantId]
            );
            const applicantEmail     = applicantRow.rows[0]?.email;
            const applicantFirstName = applicantRow.rows[0]?.first_name;

            // 4. Insert application
            const result = await client.query(`
                INSERT INTO application (
                    applicant_id, application_status,
                    submission_date, last_updated
                ) VALUES ($1, 'Pending', NOW(), NOW())
                    RETURNING *
            `, [applicantId]);

            const application = result.rows[0];
            const applicationId = application.application_id;

            // 5. Audit
            await auditService.log(client, {
                actorId:    applicantId,
                actorType:  'Applicant',
                action:     'APPLICATION_SUBMITTED',
                entityType: 'application',
                entityId:   applicationId,
                newValue:   { status: 'Pending' },
            });

            // 6. Notify the applicant
            await NotificationService.createNotification(
                applicantId,
                'Applicant',
                'Application Submitted',
                `Your indigent registration application has been submitted successfully. We will review it and get back to you soon.`
            );

            // 7. Notify Intake Clerks (Approver 1) — they review first
            const intakeUsersResult = await client.query(`
                SELECT op_user_id FROM operational_user
                WHERE user_role IN ('Intake_Clerk', 'Admin')
            `);

            for (const iu of intakeUsersResult.rows) {
                await NotificationService.createNotification(
                    iu.op_user_id,
                    'Operational',
                    'New Application Awaiting Intake Review',
                    `Application #${applicationId} has been submitted and is awaiting intake review.`
                );
            }

            await client.query('COMMIT');

            emailService.sendApplicationSubmitted(applicantEmail, applicantFirstName, applicationId).catch(() => {});

            return {
                success: true,
                application,
                message: `Your application has been submitted successfully! We will review it and notify you of the outcome.`
            };

        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Error submitting application:', error);
            return {
                success: false,
                message: error.message.includes('Please') || error.message.includes('already have') || error.message.includes('no longer')
                    ? error.message
                    : friendlyError(error, 'submitting your application')
            };
        } finally {
            client.release();
        }
    }

    // ─── GET USER APPLICATIONS ────────────────────────────────────────────────

    async getUserApplications(applicantId) {
        try {
            const result = await db.query(`
                SELECT
                    a.application_id, a.application_status,
                    a.submission_date, a.last_updated, a.rejection_reason
                FROM application a
                WHERE a.applicant_id = $1
                ORDER BY a.submission_date DESC
            `, [applicantId]);

            return result.rows;
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching your applications'));
        }
    }

    // ─── CANCEL APPLICATION ───────────────────────────────────────────────────

    async cancelApplication(applicationId, applicantId) {
        const client = await db.connect();

        try {
            await client.query('BEGIN');

            const checkResult = await client.query(`
                SELECT application_status FROM application
                WHERE application_id = $1 AND applicant_id = $2
            `, [applicationId, applicantId]);

            if (checkResult.rows.length === 0) {
                throw new Error('Application not found or you do not have permission to cancel it.');
            }

            const currentStatus = checkResult.rows[0].application_status;

            if (currentStatus !== 'Pending') {
                const statusMessages = {
                    Approved: 'This application has already been approved and cannot be cancelled.',
                    Rejected: 'This application has already been rejected.',
                    Cancelled: 'This application has already been cancelled.'
                };
                throw new Error(statusMessages[currentStatus] || `Applications with status "${currentStatus}" cannot be cancelled.`);
            }

            const updateResult = await client.query(`
                UPDATE application
                SET application_status = 'Cancelled', last_updated = NOW()
                WHERE application_id = $1
                    RETURNING *
            `, [applicationId]);

            await auditService.log(client, {
                actorId:    applicantId,
                actorType:  'Applicant',
                action:     'APPLICATION_CANCELLED',
                entityType: 'application',
                entityId:   applicationId,
                oldValue:   { status: 'Pending' },
                newValue:   { status: 'Cancelled' },
            });

            await NotificationService.createNotification(
                applicantId,
                'Applicant',
                'Application Cancelled',
                `Your application #${applicationId} has been cancelled successfully.`
            );

            const staffResult = await client.query(`
                SELECT op_user_id FROM operational_user
                WHERE user_role IN ('Intake_Clerk', 'Admin')
            `);

            for (const staff of staffResult.rows) {
                await NotificationService.createNotification(
                    staff.op_user_id,
                    'Operational',
                    'Application Cancelled by User',
                    `Application #${applicationId} has been cancelled by the applicant.`
                );
            }

            await client.query('COMMIT');

            return {
                success: true,
                application: updateResult.rows[0],
                message: 'Your application has been cancelled successfully.'
            };

        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Error cancelling application:', error);
            return {
                success: false,
                message: error.message.includes('already') || error.message.includes('permission') || error.message.includes('cannot')
                    ? error.message
                    : friendlyError(error, 'cancelling your application')
            };
        } finally {
            client.release();
        }
    }

    // ─── GET APPLICATION DETAILS ──────────────────────────────────────────────

    async getApplicationDetails(applicationId, applicantId) {
        try {
            const result = await db.query(`
                SELECT
                    a.*, ap.first_name, ap.last_name,
                    ap.email, ap.phone_number, ap.region, ap.id_number
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE a.application_id = $1 AND a.applicant_id = $2
            `, [applicationId, applicantId]);

            if (result.rows.length === 0) {
                throw new Error('Application not found.');
            }

            return result.rows[0];
        } catch (error) {
            if (error.message.includes('not found')) throw error;
            throw new Error(friendlyError(error, 'fetching application details'));
        }
    }

    // ─── APPLICATION SUMMARY ──────────────────────────────────────────────────

    async getApplicationSummary(applicantId) {
        try {
            const result = await db.query(`
                SELECT
                    COALESCE(COUNT(*), 0) as total_applications,
                    COALESCE(SUM(CASE WHEN application_status = 'Pending' THEN 1 ELSE 0 END), 0) as pending,
                    COALESCE(SUM(CASE WHEN application_status = 'Approved' THEN 1 ELSE 0 END), 0) as approved,
                    COALESCE(SUM(CASE WHEN application_status = 'Rejected' THEN 1 ELSE 0 END), 0) as rejected,
                    COALESCE(SUM(CASE WHEN application_status = 'Cancelled' THEN 1 ELSE 0 END), 0) as cancelled
                FROM application
                WHERE applicant_id = $1
            `, [applicantId]);

            return result.rows[0] || {
                total_applications: 0, pending: 0,
                approved: 0, rejected: 0, cancelled: 0
            };
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching your application summary'));
        }
    }

    // ─── ADMIN: GET ALL APPLICATIONS ──────────────────────────────────────────

    async getAllApplications(filters = {}) {
        try {
            let query = `
                SELECT
                    a.application_id, a.applicant_id,
                    a.application_status, a.submission_date, a.last_updated,
                    a.rejection_reason,
                    ap.first_name, ap.last_name, ap.email, ap.phone_number,
                    ap.region, ap.id_number, ap.registration_status,
                    ap.department_id
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE 1=1
            `;

            const params = [];
            let paramCount = 0;

            if (filters.status) {
                paramCount++;
                query += ` AND a.application_status = $${paramCount}`;
                params.push(filters.status);
            }
            if (filters.user_id) {
                paramCount++;
                query += ` AND a.applicant_id = $${paramCount}`;
                params.push(parseInt(filters.user_id));
            }
            if (filters.region) {
                paramCount++;
                query += ` AND ap.region = $${paramCount}`;
                params.push(filters.region);
            }
            if (filters.start_date) {
                paramCount++;
                query += ` AND a.submission_date >= $${paramCount}`;
                params.push(filters.start_date);
            }
            if (filters.end_date) {
                paramCount++;
                query += ` AND a.submission_date <= $${paramCount}`;
                params.push(filters.end_date);
            }

            query += ` ORDER BY a.submission_date DESC`;

            if (filters.limit) {
                paramCount++;
                query += ` LIMIT $${paramCount}`;
                params.push(parseInt(filters.limit));
            }
            if (filters.offset) {
                paramCount++;
                query += ` OFFSET $${paramCount}`;
                params.push(parseInt(filters.offset));
            }

            const result = await db.query(query, params);
            return { success: true, data: result.rows, count: result.rows.length };
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching applications'));
        }
    }

    // ─── ADMIN: UPDATE APPLICATION STATUS ────────────────────────────────────

    async updateApplicationStatus(applicationId, statusData, approverId = null) {
        const client = await db.connect();

        try {
            await client.query('BEGIN');

            const checkResult = await client.query(`
                SELECT application_status, applicant_id
                FROM application WHERE application_id = $1
            `, [applicationId]);

            if (checkResult.rows.length === 0) {
                throw new Error('Application not found.');
            }

            const application = checkResult.rows[0];
            const currentStatus = application.application_status;
            const applicantId = application.applicant_id;

            // ✅ Lock: already-finalised applications cannot be re-processed
            if ((currentStatus === 'Approved' || currentStatus === 'Rejected' || currentStatus === 'Cancelled') &&
                statusData.status !== currentStatus) {
                const label = currentStatus.toLowerCase();
                throw new Error(`This application has already been ${label} and cannot be changed again.`);
            }

            const validStatuses = ['Pending', 'Pending_Assessment', 'Approved', 'Rejected', 'Cancelled'];
            if (!validStatuses.includes(statusData.status)) {
                throw new Error(`"${statusData.status}" is not a valid status.`);
            }

            if (statusData.status === 'Approved') {
                // ── Admin cannot directly approve ────────────────────────────
                // Final approval must go through: Intake Clerk → Assessment Officer → Approved.
                // Admin role here is oversight only. Use the approver dashboards.
                throw new Error(
                    'Applications must be approved through the approval workflow: ' +
                    'intake review first, then assessment approval. ' +
                    'Direct admin approval is not permitted.'
                );

            } else if (statusData.status === 'Pending_Assessment') {
                // ── Admin can manually forward to assessment if needed ────────
                await client.query(`
                    UPDATE application
                    SET application_status = 'Pending_Assessment', last_updated = NOW()
                    WHERE application_id = $1
                `, [applicationId]);

                const assessmentUsers = await client.query(`
                    SELECT op_user_id FROM operational_user WHERE user_role = 'Assessment_Officer'
                `);
                for (const au of assessmentUsers.rows) {
                    await NotificationService.createNotification(
                        au.op_user_id, 'Operational', 'Application Forwarded to Assessment',
                        `Application #${applicationId} has been forwarded for means-test assessment by an administrator.`
                    );
                }

            } else if (statusData.status === 'Rejected') {
                if (!statusData.rejection_reason) {
                    throw new Error('Please provide a reason for rejecting this application.');
                }

                await client.query(`
                    UPDATE application
                    SET application_status = 'Rejected', rejection_reason = $2, last_updated = NOW()
                    WHERE application_id = $1
                `, [applicationId, statusData.rejection_reason]);

                if (approverId) {
                    await client.query(`
                        INSERT INTO approval (application_id, approver_op_user_id, approval_status, approval_date, notes)
                        VALUES ($1, $2, 'Rejected', NOW(), $3)
                    `, [applicationId, approverId, statusData.rejection_reason]);
                }

                await NotificationService.createNotification(
                    applicantId, 'Applicant', 'Application Update',
                    `We regret to inform you that your application was not successful. Reason: ${statusData.rejection_reason}. Please contact support if you have questions.`
                );

            } else if (statusData.status === 'Cancelled') {
                if (currentStatus !== 'Pending' && !statusData.is_admin) {
                    throw new Error('Only an admin can cancel an application that is not pending.');
                }

                await client.query(`
                    UPDATE application
                    SET application_status = 'Cancelled', last_updated = NOW()
                    WHERE application_id = $1
                `, [applicationId]);

            } else {
                await client.query(`
                    UPDATE application
                    SET application_status = $2, last_updated = NOW()
                    WHERE application_id = $1
                `, [applicationId, statusData.status]);
            }

            const updatedAppResult = await client.query(`
                SELECT a.*, ap.first_name, ap.last_name, ap.email
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE a.application_id = $1
            `, [applicationId]);

            await auditService.log(client, {
                actorId:    approverId || 0,
                actorType:  'Operational',
                action:     'APPLICATION_STATUS_UPDATED',
                entityType: 'application',
                entityId:   applicationId,
                oldValue:   { status: currentStatus },
                newValue:   { status: statusData.status, rejection_reason: statusData.rejection_reason || null },
            });

            await client.query('COMMIT');

            const successMessages = {
                Approved: `Application #${applicationId} has been approved successfully.`,
                Rejected: `Application #${applicationId} has been rejected.`,
                Cancelled: `Application #${applicationId} has been cancelled.`,
            };

            return {
                success: true,
                application: updatedAppResult.rows[0],
                message: successMessages[statusData.status] || `Application status updated to ${statusData.status}.`
            };

        } catch (error) {
            await client.query('ROLLBACK');
            console.error('Error updating application status:', error);
            return {
                success: false,
                message: error.message.includes('already been') || error.message.includes('Please') || error.message.includes('not found')
                    ? error.message
                    : friendlyError(error, 'updating application status')
            };
        } finally {
            client.release();
        }
    }

    // ─── ADMIN: STATISTICS ────────────────────────────────────────────────────

    async getApplicationStatistics(filters = {}) {
        try {
            let query = `
                SELECT
                    COUNT(*) as total_applications,
                    COALESCE(SUM(CASE WHEN application_status = 'Pending' THEN 1 ELSE 0 END), 0) as pending,
                    COALESCE(SUM(CASE WHEN application_status = 'Approved' THEN 1 ELSE 0 END), 0) as approved,
                    COALESCE(SUM(CASE WHEN application_status = 'Rejected' THEN 1 ELSE 0 END), 0) as rejected,
                    COALESCE(SUM(CASE WHEN application_status = 'Cancelled' THEN 1 ELSE 0 END), 0) as cancelled,
                    COUNT(DISTINCT applicant_id) as unique_users,
                    COALESCE(AVG(
                                     CASE WHEN application_status = 'Approved'
                                              THEN EXTRACT(EPOCH FROM (last_updated - submission_date))/86400
                                          ELSE NULL END
                             ), 0) as avg_processing_days
                FROM application WHERE 1=1
            `;

            const params = [];
            let paramCount = 0;

            if (filters.start_date) {
                paramCount++;
                query += ` AND submission_date >= $${paramCount}`;
                params.push(filters.start_date);
            }
            if (filters.end_date) {
                paramCount++;
                query += ` AND submission_date <= $${paramCount}`;
                params.push(filters.end_date);
            }
            if (filters.region) {
                paramCount++;
                query += ` AND applicant_id IN (SELECT applicant_id FROM applicant WHERE region = $${paramCount})`;
                params.push(filters.region);
            }

            const [result, trendStats] = await Promise.all([
                db.query(query, params),
                db.query(`
                    SELECT DATE(submission_date) as date, COUNT(*) as applications,
                        COALESCE(SUM(CASE WHEN application_status = 'Approved' THEN 1 ELSE 0 END), 0) as approved,
                        COALESCE(SUM(CASE WHEN application_status = 'Rejected' THEN 1 ELSE 0 END), 0) as rejected
                    FROM application
                    WHERE submission_date >= CURRENT_DATE - INTERVAL '30 days'
                    GROUP BY DATE(submission_date) ORDER BY date
                `)
            ]);

            return {
                success: true,
                data: {
                    summary: result.rows[0],
                    trend: trendStats.rows
                }
            };
        } catch (error) {
            throw new Error(friendlyError(error, 'fetching application statistics'));
        }
    }

    // ─── ADMIN: APPLICATION DETAILS ───────────────────────────────────────────

    async getAdminApplicationDetails(applicationId) {
        try {
            const result = await db.query(`
                SELECT
                    a.application_id, a.application_status, a.submission_date,
                    a.last_updated, a.rejection_reason,
                    ap.applicant_id, ap.title as user_title, ap.first_name, ap.last_name,
                    ap.email, ap.phone_number, ap.region, ap.id_number,
                    ap.department_id, ap.registration_status,
                    (SELECT COUNT(*) FROM document doc WHERE doc.application_id = a.application_id) as document_count
                FROM application a
                         JOIN applicant ap ON a.applicant_id = ap.applicant_id
                WHERE a.application_id = $1
            `, [applicationId]);

            if (result.rows.length === 0) {
                throw new Error('Application not found.');
            }

            const [documents, approvals] = await Promise.all([
                db.query(`
                    SELECT document_id, document_type, upload_date
                    FROM document WHERE application_id = $1
                    ORDER BY upload_date DESC
                `, [applicationId]),
                db.query(`
                    SELECT
                        ap.approval_id, ap.approval_stage, ap.approval_status,
                        ap.approval_date, ap.notes,
                        ou.first_name as approver_first_name,
                        ou.last_name  as approver_last_name,
                        ou.user_role  as approver_role
                    FROM approval ap
                    JOIN operational_user ou ON ap.approver_op_user_id = ou.op_user_id
                    WHERE ap.application_id = $1
                    ORDER BY ap.approval_date ASC
                `, [applicationId]),
            ]);

            const application = result.rows[0];
            application.documents       = documents.rows;
            application.approval_history = approvals.rows;

            return application;
        } catch (error) {
            if (error.message.includes('not found')) throw error;
            throw new Error(friendlyError(error, 'fetching application details'));
        }
    }

    // ─── RE-SUBMIT APPLICATION ────────────────────────────────────────────────

    async resubmitApplication(originalApplicationId, applicantId) {
        const client = await db.connect();
        try {
            await client.query('BEGIN');

            // Verify the original application belongs to this applicant and is in a resubmittable state
            const origResult = await client.query(`
                SELECT a.*
                FROM application a
                WHERE a.application_id = $1 AND a.applicant_id = $2
            `, [originalApplicationId, applicantId]);

            if (origResult.rows.length === 0) {
                throw new Error('Application not found or you do not have permission to resubmit it.');
            }

            const orig = origResult.rows[0];

            if (!['Rejected', 'Cancelled'].includes(orig.application_status)) {
                throw new Error(`Only Rejected or Cancelled applications can be resubmitted. Current status: ${orig.application_status}.`);
            }

            // Verify eligibility
            const eligibility = await this.checkUserEligibility(applicantId);
            if (!eligibility.eligible) throw new Error(eligibility.reason);

            // Prevent duplicate pending resubmission
            const dupCheck = await client.query(`
                SELECT application_id FROM application
                WHERE applicant_id = $1 AND application_status = 'Pending'
            `, [applicantId]);

            if (dupCheck.rows.length > 0) {
                throw new Error('You already have a pending application.');
            }

            // Create the new application referencing the original
            const newResult = await client.query(`
                INSERT INTO application
                    (applicant_id, application_status,
                     submission_date, last_updated, parent_application_id)
                VALUES ($1, 'Pending', NOW(), NOW(), $2)
                RETURNING *
            `, [applicantId, originalApplicationId]);

            const newApp = newResult.rows[0];

            await auditService.log(client, {
                actorId:    applicantId,
                actorType:  'Applicant',
                action:     'APPLICATION_RESUBMITTED',
                entityType: 'application',
                entityId:   newApp.application_id,
                newValue:   { parent_application_id: originalApplicationId },
            });

            await client.query('COMMIT');

            // Notify intake clerks
            const intakeUsers = await db.query(`SELECT op_user_id FROM operational_user WHERE user_role IN ('Intake_Clerk','Admin')`);
            for (const iu of intakeUsers.rows) {
                await NotificationService.createNotification(iu.op_user_id, 'Operational',
                    'Re-submitted Application Awaiting Review',
                    `Application #${newApp.application_id} (re-submission of #${originalApplicationId}) is awaiting intake review.`
                ).catch(() => {});
            }

            return {
                success: true,
                application: newApp,
                message: `Your application has been resubmitted successfully (Reference #${newApp.application_id}).`,
            };

        } catch (error) {
            await client.query('ROLLBACK');
            return { success: false, message: error.message };
        } finally {
            client.release();
        }
    }

}

module.exports = new ApplicationService();
