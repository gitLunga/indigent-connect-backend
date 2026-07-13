const express            = require('express');
const router             = express.Router();
const approverController = require('../controllers/approverController');
const adminController    = require('../controllers/adminController');
const authenticate               = require('../middleware/authenticate');
const requireRoles               = require('../middleware/authorize');
const requireApproverOrDelegate  = require('../middleware/requireApproverOrDelegate');

// All approver routes require a valid token
router.use(authenticate);

// ── Document read access for Intake Clerk / Assessment Officer / Admin ───────
// Admin routes lock down /api/admin/* to Admin only, so expose read-only
// document endpoints here so approvers can fetch applicant docs for review.
const canViewDocs = requireRoles('Intake_Clerk', 'Assessment_Officer', 'Supervisor', 'Admin');
router.get('/applicants/:id/documents', canViewDocs, (req, res) => adminController.getAllUserDocuments(req, res));
router.get('/documents/:id/view',         canViewDocs, (req, res) => adminController.viewDocument(req, res));
router.get('/documents/:id/download',     canViewDocs, (req, res) => adminController.downloadDocument(req, res));

// ── My department's applicants ─────────────────────────────────────────────────
router.get(
    '/my-applicants',
    requireRoles('Intake_Clerk', 'Assessment_Officer', 'Supervisor', 'Admin'),
    (req, res) => approverController.getMyApplicants(req, res)
);

// ── Shared (Intake Clerk + Assessment Officer + Supervisor + Admin) ──────────
router.get(
    '/applications/:id',
    requireRoles('Intake_Clerk', 'Assessment_Officer', 'Supervisor', 'Admin'),
    (req, res) => approverController.getApplicationDetail(req, res)
);

router.get(
    '/applications/:id/history',
    requireRoles('Intake_Clerk', 'Assessment_Officer', 'Supervisor', 'Admin'),
    (req, res) => approverController.getApplicationHistory(req, res)
);

// ── Intake Clerk (Approver 1) ─────────────────────────────────────────────────
router.get(
    '/intake/queue',
    requireRoles('Intake_Clerk', 'Supervisor', 'Admin'),
    (req, res) => approverController.getIntakeQueue(req, res)
);

router.get(
    '/intake/stats',
    requireRoles('Intake_Clerk', 'Supervisor', 'Admin'),
    (req, res) => approverController.getIntakeStats(req, res)
);

router.post(
    '/intake/applications/:id/approve',
    requireApproverOrDelegate,
    (req, res) => approverController.intakeApprove(req, res)
);

router.post(
    '/intake/applications/:id/reject',
    requireApproverOrDelegate,
    (req, res) => approverController.intakeReject(req, res)
);

// ── Intake bulk actions ───────────────────────────────────────────────────────
router.post('/intake/bulk-approve', requireApproverOrDelegate, (req, res) => approverController.bulkIntakeApprove(req, res));
router.post('/intake/bulk-reject',  requireApproverOrDelegate, (req, res) => approverController.bulkIntakeReject(req, res));

// ── Assessment Officer (Approver 2) ───────────────────────────────────────────
router.get(
    '/assessment/queue',
    requireRoles('Assessment_Officer', 'Admin'),
    (req, res) => approverController.getAssessmentQueue(req, res)
);

router.get(
    '/assessment/stats',
    requireRoles('Assessment_Officer', 'Admin'),
    (req, res) => approverController.getAssessmentStats(req, res)
);

router.post(
    '/assessment/applications/:id/approve',
    requireRoles('Assessment_Officer'),
    (req, res) => approverController.assessmentApprove(req, res)
);

router.post(
    '/assessment/applications/:id/reject',
    requireRoles('Assessment_Officer'),
    (req, res) => approverController.assessmentReject(req, res)
);

// ── Assessment bulk actions ───────────────────────────────────────────────────
router.post('/assessment/bulk-approve', requireRoles('Assessment_Officer'), (req, res) => approverController.bulkAssessmentApprove(req, res));
router.post('/assessment/bulk-reject',  requireRoles('Assessment_Officer'), (req, res) => approverController.bulkAssessmentReject(req, res));

module.exports = router;
