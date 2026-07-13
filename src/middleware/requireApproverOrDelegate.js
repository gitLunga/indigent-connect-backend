const delegationService = require('../services/delegationService');

// Grants access if the user has an approval-chain role OR has an active
// delegation from an approver for today's date. Attaches
// req.user.actingForDelegatorId if delegated.
module.exports = async function requireApproverOrDelegate(req, res, next) {
    const { role } = req.user;

    if (['Intake_Clerk', 'Assessment_Officer', 'Supervisor', 'Admin'].includes(role)) {
        return next();
    }

    try {
        const delegation = await delegationService.getActiveDelegation(req.user.userId);
        if (delegation) {
            req.user.actingForDelegatorId = delegation.delegator_id;
            return next();
        }
    } catch (_) { /* fall through to 403 */ }

    return res.status(403).json({
        success: false,
        message: 'Access denied. Approver role or active delegation required.',
        data:    null,
    });
};
