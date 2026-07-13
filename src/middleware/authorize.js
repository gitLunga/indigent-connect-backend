// requireRoles('Admin', 'Intake_Clerk') — returns 403 if the authenticated user's
// effective role is not in the allowed list.
//
// Applicants get the synthetic role 'Applicant' so you can write:
//   requireRoles('Applicant')
// for applicant-only endpoints.
//
// Must be used AFTER authenticate middleware.

module.exports = function requireRoles(...roles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required.',
                data: null,
            });
        }

        const effectiveRole = req.user.userType === 'Applicant' ? 'Applicant' : req.user.role;

        if (!roles.includes(effectiveRole)) {
            return res.status(403).json({
                success: false,
                message: 'You do not have permission to perform this action.',
                data: null,
            });
        }

        next();
    };
};
