// SLA thresholds per workflow stage (calendar days).
// Override via environment variables — no redeploy needed to adjust SLAs.
const SLA = {
    Pending: {
        stage_name:        'Intake Review',
        sla_days:          parseInt(process.env.SLA_INTAKE_DAYS     || '3'),
        warning_threshold: parseFloat(process.env.SLA_WARNING_PCT  || '0.8'),
    },
    Pending_Assessment: {
        stage_name:        'Assessment Review',
        sla_days:          parseInt(process.env.SLA_ASSESSMENT_DAYS || '5'),
        warning_threshold: parseFloat(process.env.SLA_WARNING_PCT  || '0.8'),
    },
};

module.exports = SLA;
