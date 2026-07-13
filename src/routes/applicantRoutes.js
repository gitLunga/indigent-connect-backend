const express      = require('express');
const router       = express.Router();
const authenticate = require('../middleware/authenticate');
const db           = require('../config/db');

function requireApplicant(req, res, next) {
    if (req.user.userType !== 'Applicant') {
        return res.status(403).json({ success: false, message: 'Applicant access only.', data: null });
    }
    next();
}

router.use(authenticate);
router.use(requireApplicant);

router.get('/me', async (req, res) => {
    try {
        const result = await db.query(
            `SELECT applicant_id, title, first_name, last_name, email, phone_number,
                    region, id_number, department_id, registration_status,
                    created_at, updated_at
             FROM applicant
             WHERE applicant_id = $1`,
            [req.user.userId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Profile not found.', data: null });
        }
        return res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('GET /applicant/me error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch profile.', data: null });
    }
});

router.patch('/me', async (req, res) => {
    try {
        const { title, first_name, last_name, phone_number } = req.body;

        if (!first_name?.trim() || !last_name?.trim()) {
            return res.status(400).json({ success: false, message: 'first_name and last_name are required.', data: null });
        }

        const result = await db.query(
            `UPDATE applicant
             SET title        = COALESCE($1, title),
                 first_name   = $2,
                 last_name    = $3,
                 phone_number = $4,
                 updated_at   = CURRENT_TIMESTAMP
             WHERE applicant_id = $5
             RETURNING applicant_id, title, first_name, last_name, email, phone_number,
                       region, id_number, department_id, registration_status,
                       created_at, updated_at`,
            [title || null, first_name.trim(), last_name.trim(), phone_number || null, req.user.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Profile not found.', data: null });
        }

        return res.json({ success: true, message: 'Profile updated successfully.', data: result.rows[0] });
    } catch (err) {
        console.error('PATCH /applicant/me error:', err);
        return res.status(500).json({ success: false, message: 'Failed to update profile.', data: null });
    }
});

module.exports = router;
