const express            = require('express');
const router             = express.Router();
const budgetController   = require('../controllers/budgetController');
const authenticate       = require('../middleware/authenticate');
const requireRoles       = require('../middleware/authorize');

router.use(authenticate);

// Budget management — Admin and Assessment_Officer only
router.get ('/',       requireRoles('Admin', 'Assessment_Officer'),            (req, res) => budgetController.list(req, res));
router.post('/',       requireRoles('Admin', 'Assessment_Officer'),            (req, res) => budgetController.upsert(req, res));
router.delete('/:id',  requireRoles('Admin', 'Assessment_Officer'),            (req, res) => budgetController.remove(req, res));

module.exports = router;
