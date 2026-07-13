const db           = require('../config/db');
const auditService = require('./auditService');

// ── Budget CRUD ───────────────────────────────────────────────────────────────

async function listBudgets(filters = {}) {
    const conditions = ['1=1'];
    const params     = [];
    let idx = 1;

    if (filters.department_id) { conditions.push(`db.department_id = $${idx++}`); params.push(filters.department_id); }
    if (filters.fiscal_year)   { conditions.push(`db.fiscal_year   = $${idx++}`); params.push(parseInt(filters.fiscal_year)); }

    const result = await db.query(
        `SELECT
             db.budget_id, db.department_id, db.fiscal_year,
             db.monthly_ceiling, db.monthly_ceiling * 12 AS annual_ceiling,
             db.notes, db.created_at, db.updated_at,
             ou.first_name AS created_by_first, ou.last_name AS created_by_last
         FROM department_budget db
         JOIN operational_user ou ON db.created_by = ou.op_user_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY db.fiscal_year DESC, db.department_id`,
        params
    );
    return result.rows;
}

async function upsertBudget({ departmentId, fiscalYear, monthlyCeiling, notes, createdBy }) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');

        const result = await client.query(
            `INSERT INTO department_budget (department_id, fiscal_year, monthly_ceiling, notes, created_by)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (department_id, fiscal_year)
             DO UPDATE SET
                 monthly_ceiling = EXCLUDED.monthly_ceiling,
                 notes           = EXCLUDED.notes,
                 updated_at      = NOW()
             RETURNING *`,
            [departmentId, fiscalYear, monthlyCeiling, notes || null, createdBy]
        );

        await auditService.log(client, {
            actorId:    createdBy,
            actorType:  'Operational',
            action:     'BUDGET_UPSERTED',
            entityType: 'department_budget',
            entityId:   result.rows[0].budget_id,
            newValue:   { department_id: departmentId, fiscal_year: fiscalYear, monthly_ceiling: monthlyCeiling },
        });

        await client.query('COMMIT');
        return result.rows[0];
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function deleteBudget(budgetId, actorId) {
    const existing = await db.query('SELECT * FROM department_budget WHERE budget_id = $1', [budgetId]);
    if (!existing.rows.length) throw new Error('Budget record not found.');

    const client = await db.connect();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM department_budget WHERE budget_id = $1', [budgetId]);
        await auditService.log(client, {
            actorId,
            actorType:  'Operational',
            action:     'BUDGET_DELETED',
            entityType: 'department_budget',
            entityId:   budgetId,
            oldValue:   existing.rows[0],
        });
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

module.exports = { listBudgets, upsertBudget, deleteBudget };
