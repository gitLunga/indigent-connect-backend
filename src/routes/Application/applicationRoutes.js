const express               = require('express');
const router                = express.Router();
const applicationController = require('../../controllers/Application/applicationController');
const authenticate          = require('../../middleware/authenticate');
const requireRoles          = require('../../middleware/authorize');

// All application routes require a valid token
router.use(authenticate);

// Middleware to prevent applicants accessing another user's resources (IDOR guard)
function ownApplicantOnly(req, res, next) {
    const paramId = parseInt(req.params.applicantId);
    if (req.user.userType !== 'Applicant' || req.user.userId !== paramId) {
        return res.status(403).json({
            success: false,
            message: 'You can only access your own resources.',
            data: null,
        });
    }
    next();
}

// ── Applicant routes ──────────────────────────────────────────────────────────
router.get(
    '/users/:applicantId/applications/summary',
    requireRoles('Applicant'),
    ownApplicantOnly,
    applicationController.getApplicationSummary
);

router.post(
    '/applications',
    requireRoles('Applicant'),
    applicationController.submitApplication
);

router.get(
    '/users/:applicantId/applications',
    requireRoles('Applicant'),
    ownApplicantOnly,
    applicationController.getUserApplications
);

router.get(
    '/users/:applicantId/applications/:applicationId',
    requireRoles('Applicant'),
    ownApplicantOnly,
    applicationController.getApplicationDetails
);

router.put(
    '/users/:applicantId/applications/:applicationId/cancel',
    requireRoles('Applicant'),
    ownApplicantOnly,
    applicationController.cancelApplication
);

router.post(
    '/users/:applicantId/applications/:applicationId/resubmit',
    requireRoles('Applicant'),
    ownApplicantOnly,
    applicationController.resubmitApplication
);

router.get(
    '/users/:applicantId/eligibility',
    requireRoles('Applicant'),
    ownApplicantOnly,
    applicationController.checkEligibility
);

// ── Admin / operational routes ────────────────────────────────────────────────
router.get(
    '/admin/applications/stats',
    requireRoles('Admin', 'Intake_Clerk', 'Assessment_Officer'),
    applicationController.getApplicationStatistics
);

router.get(
    '/admin/applications',
    requireRoles('Admin', 'Intake_Clerk', 'Assessment_Officer'),
    applicationController.getAllApplications
);

router.get(
    '/admin/applications/:applicationId',
    requireRoles('Admin', 'Intake_Clerk', 'Assessment_Officer'),
    applicationController.getAdminApplicationDetails
);

router.put(
    '/admin/applications/:applicationId/status',
    requireRoles('Admin'),
    applicationController.updateApplicationStatus
);

module.exports = router;
