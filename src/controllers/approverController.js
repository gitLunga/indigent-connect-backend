// src/controllers/approverController.js
// ─────────────────────────────────────────────────────────────────────────────
// Handles all approver-facing HTTP requests.
// Routes are protected by authenticate middleware.
// Role guards ensure Intake Clerks only touch Pending apps,
// Assessment Officers only touch Pending_Assessment apps.
// ─────────────────────────────────────────────────────────────────────────────

const approverService = require('../services/approverService');

function ok(res, message, data = null, status = 200) {
    return res.status(status).json({
        success: true,
        message,
        data,
        timestamp: new Date().toISOString(),
    });
}

function fail(res, message, status = 400) {
    return res.status(status).json({
        success: false,
        message,
        data: null,
        timestamp: new Date().toISOString(),
    });
}

class ApproverController {

    // ── INTAKE CLERK (Approver 1) ─────────────────────────────────────────────

    /**
     * GET /api/approver/intake/queue
     * Returns all Pending applications waiting for intake review.
     * Query params: region, department_id, date_from, date_to, limit, offset
     */
    async getIntakeQueue(req, res) {
        try {
            const filters = {
                region:        req.query.region,
                department_id: req.query.department_id,
                date_from:     req.query.date_from,
                date_to:       req.query.date_to,
                limit:         req.query.limit,
                offset:        req.query.offset,
            };

            // Scope to the Intake Clerk's own department unless they have global access
            if (req.user.role === 'Intake_Clerk' && req.user.departmentId && !req.user.hasGlobalAccess) {
                filters.department_id = req.user.departmentId;
            }

            const result = await approverService.getIntakeQueue(filters);

            const message = result.total === 0
                ? 'No applications are currently waiting for your review.'
                : `${result.total} application(s) waiting for intake review.`;

            return ok(res, message, result);
        } catch (error) {
            console.error('getIntakeQueue error:', error);
            return fail(res, error.message, 500);
        }
    }

    /**
     * GET /api/approver/intake/stats
     * Dashboard stats for the Intake Clerk: queue count, approved/rejected totals, avg days.
     */
    async getIntakeStats(req, res) {
        try {
            // req.user is set by authenticate middleware.
            // If auth is disabled/stashed, fall back to a query param for testing.
            const userId = req.user?.userId || parseInt(req.query.user_id);
            if (!userId) return fail(res, 'User ID could not be determined. Ensure you are logged in.', 401);
            const stats = await approverService.getApproverStats(userId, 'Intake_Clerk');
            return ok(res, 'Intake statistics retrieved.', {stats});
        } catch (error) {
            return fail(res, error.message, 500);
        }
    }

    /**
     * GET /api/approver/applications/:id
     * Full application detail — used by both Intake Clerk and Assessment Officer.
     */
    async getApplicationDetail(req, res) {
        try {
            const app = await approverService.getApplicationById(parseInt(req.params.id));
            return ok(res, 'Application details retrieved.', {application: app});
        } catch (error) {
            return fail(res, error.message, error.message.includes('not found') ? 404 : 500);
        }
    }

    /**
     * GET /api/approver/applications/:id/history
     * Approval trail for a specific application.
     */
    async getApplicationHistory(req, res) {
        try {
            const history = await approverService.getApplicationHistory(parseInt(req.params.id));
            return ok(res, `${history.length} approval event(s) found.`, {history});
        } catch (error) {
            return fail(res, error.message, 500);
        }
    }

    /**
     * POST /api/approver/intake/applications/:id/approve
     * Intake Clerk approves → Pending_Assessment
     * Body: { notes: "optional notes" }
     */
    async intakeApprove(req, res) {
        try {
            const applicationId = parseInt(req.params.id);
            const intakeClerkId = req.user?.userId || parseInt(req.query.user_id);
            const {notes} = req.body;

            if (!applicationId) return fail(res, 'Application ID is required.');

            const result = await approverService.intakeApprove(applicationId, intakeClerkId, notes);

            if (result.success) return ok(res, result.message, {
                application_id: result.application_id,
                new_status: result.new_status,
            });

            // Business rule failure
            const isConflict = result.message.includes('cannot be approved') || result.message.includes('status is');
            return fail(res, result.message, isConflict ? 409 : 422);

        } catch (error) {
            console.error('intakeApprove controller error:', error);
            return fail(res, 'Something went wrong. Please try again.', 500);
        }
    }

    /**
     * POST /api/approver/intake/applications/:id/reject
     * Intake Clerk rejects → Rejected
     * Body: { rejection_reason: "reason" }  ← REQUIRED
     */
    async intakeReject(req, res) {
        try {
            const applicationId = parseInt(req.params.id);
            const intakeClerkId = req.user?.userId || parseInt(req.query.user_id);
            const {rejection_reason} = req.body;

            if (!applicationId) return fail(res, 'Application ID is required.');
            if (!rejection_reason?.trim()) return fail(res, 'A rejection reason is required.');

            const result = await approverService.intakeReject(applicationId, intakeClerkId, rejection_reason);

            if (result.success) return ok(res, result.message, {
                application_id: result.application_id,
                new_status: result.new_status,
            });

            const isConflict = result.message.includes('cannot be rejected') || result.message.includes('status is');
            return fail(res, result.message, isConflict ? 409 : 422);

        } catch (error) {
            console.error('intakeReject controller error:', error);
            return fail(res, 'Something went wrong. Please try again.', 500);
        }
    }

    // ── ASSESSMENT OFFICER (Approver 2) ───────────────────────────────────────

    /**
     * GET /api/approver/assessment/queue
     * Returns all Pending_Assessment applications waiting for assessment review.
     */
    async getAssessmentQueue(req, res) {
        try {
            const filters = {
                region:        req.query.region,
                department_id: req.query.department_id,
                date_from:     req.query.date_from,
                date_to:       req.query.date_to,
                limit:         req.query.limit,
                offset:        req.query.offset,
            };

            // Scope to the Assessment Officer's own department unless they have global access
            if (req.user.role === 'Assessment_Officer' && req.user.departmentId && !req.user.hasGlobalAccess) {
                filters.department_id = req.user.departmentId;
            }

            const result = await approverService.getAssessmentQueue(filters);

            const message = result.total === 0
                ? 'No applications are currently awaiting assessment review.'
                : `${result.total} application(s) awaiting assessment review.`;

            return ok(res, message, result);
        } catch (error) {
            console.error('getAssessmentQueue error:', error);
            return fail(res, error.message, 500);
        }
    }

    /**
     * GET /api/approver/assessment/stats
     * Dashboard stats for Assessment Officer.
     */
    async getAssessmentStats(req, res) {
        try {
            const userId = req.user?.userId || parseInt(req.query.user_id);
            if (!userId) return fail(res, 'User ID could not be determined. Ensure you are logged in.', 401);
            const stats = await approverService.getApproverStats(userId, 'Assessment_Officer');
            return ok(res, 'Assessment statistics retrieved.', {stats});
        } catch (error) {
            return fail(res, error.message, 500);
        }
    }

    /**
     * POST /api/approver/assessment/applications/:id/approve
     * Assessment Officer approves → Approved (fully approved, Admin notified)
     * Body: { notes: "means-test notes" }
     */
    async assessmentApprove(req, res) {
        try {
            const applicationId = parseInt(req.params.id);
            const assessmentOfficerId = req.user?.userId || parseInt(req.query.user_id);
            const {notes} = req.body;

            if (!applicationId) return fail(res, 'Application ID is required.');

            const result = await approverService.assessmentApprove(applicationId, assessmentOfficerId, notes);

            if (result.success) return ok(res, result.message, {
                application_id: result.application_id,
                new_status: result.new_status,
            });

            const isConflict = result.message.includes('cannot be approved') || result.message.includes('status is');
            return fail(res, result.message, isConflict ? 409 : 422);

        } catch (error) {
            console.error('assessmentApprove controller error:', error);
            return fail(res, 'Something went wrong. Please try again.', 500);
        }
    }

    /**
     * POST /api/approver/assessment/applications/:id/reject
     * Assessment Officer rejects → Rejected
     * Body: { rejection_reason: "reason" }  ← REQUIRED
     */
    async assessmentReject(req, res) {
        try {
            const applicationId = parseInt(req.params.id);
            const assessmentOfficerId = req.user?.userId || parseInt(req.query.user_id);
            const {rejection_reason} = req.body;

            if (!applicationId) return fail(res, 'Application ID is required.');
            if (!rejection_reason?.trim()) return fail(res, 'A rejection reason is required.');

            const result = await approverService.assessmentReject(applicationId, assessmentOfficerId, rejection_reason);

            if (result.success) return ok(res, result.message, {
                application_id: result.application_id,
                new_status: result.new_status,
            });

            const isConflict = result.message.includes('cannot be rejected') || result.message.includes('status is');
            return fail(res, result.message, isConflict ? 409 : 422);

        } catch (error) {
            console.error('assessmentReject controller error:', error);
            return fail(res, 'Something went wrong. Please try again.', 500);
        }
    }
    // ── BULK ACTIONS ──────────────────────────────────────────────────────────

    async bulkIntakeApprove(req, res) {
        try {
            const intakeClerkId  = req.user?.userId;
            const { application_ids, notes } = req.body;
            if (!Array.isArray(application_ids) || application_ids.length === 0)
                return fail(res, 'application_ids must be a non-empty array.');
            if (application_ids.length > 100)
                return fail(res, 'Maximum 100 applications per bulk action.');
            const result = await approverService.bulkIntakeApprove(application_ids.map(Number), intakeClerkId, notes);
            return ok(res, `Bulk approve complete: ${result.succeeded}/${result.total} succeeded.`, result);
        } catch (err) { return fail(res, err.message, 500); }
    }

    async bulkIntakeReject(req, res) {
        try {
            const intakeClerkId  = req.user?.userId;
            const { application_ids, rejection_reason } = req.body;
            if (!Array.isArray(application_ids) || application_ids.length === 0)
                return fail(res, 'application_ids must be a non-empty array.');
            if (!rejection_reason?.trim()) return fail(res, 'rejection_reason is required.');
            if (application_ids.length > 100)
                return fail(res, 'Maximum 100 applications per bulk action.');
            const result = await approverService.bulkIntakeReject(application_ids.map(Number), intakeClerkId, rejection_reason);
            return ok(res, `Bulk reject complete: ${result.succeeded}/${result.total} succeeded.`, result);
        } catch (err) { return fail(res, err.message, 500); }
    }

    async bulkAssessmentApprove(req, res) {
        try {
            const assessmentOfficerId  = req.user?.userId;
            const { application_ids, notes } = req.body;
            if (!Array.isArray(application_ids) || application_ids.length === 0)
                return fail(res, 'application_ids must be a non-empty array.');
            if (application_ids.length > 100)
                return fail(res, 'Maximum 100 applications per bulk action.');
            const result = await approverService.bulkAssessmentApprove(application_ids.map(Number), assessmentOfficerId, notes);
            return ok(res, `Bulk approve complete: ${result.succeeded}/${result.total} succeeded.`, result);
        } catch (err) { return fail(res, err.message, 500); }
    }

    async bulkAssessmentReject(req, res) {
        try {
            const assessmentOfficerId  = req.user?.userId;
            const { application_ids, rejection_reason } = req.body;
            if (!Array.isArray(application_ids) || application_ids.length === 0)
                return fail(res, 'application_ids must be a non-empty array.');
            if (!rejection_reason?.trim()) return fail(res, 'rejection_reason is required.');
            if (application_ids.length > 100)
                return fail(res, 'Maximum 100 applications per bulk action.');
            const result = await approverService.bulkAssessmentReject(application_ids.map(Number), assessmentOfficerId, rejection_reason);
            return ok(res, `Bulk reject complete: ${result.succeeded}/${result.total} succeeded.`, result);
        } catch (err) { return fail(res, err.message, 500); }
    }

    /**
     * GET /api/approver/my-applicants
     * All applicants in the caller's department.
     * Used by Intake Clerk and Assessment Officer to see who they are responsible for.
     */
    async getMyApplicants(req, res) {
        try {
            const { departmentId } = req.user;
            if (!departmentId) {
                return fail(res, 'Your account has no department assigned. Contact an Admin.', 403);
            }
            const result = await approverService.getApplicantsByDepartment(departmentId, {
                registration_status: req.query.registration_status,
                limit:  req.query.limit,
                offset: req.query.offset,
            });
            return ok(res, `${result.total} applicant(s) found in your department.`, result);
        } catch (error) {
            return fail(res, error.message, 500);
        }
    }
}

module.exports = new ApproverController();
