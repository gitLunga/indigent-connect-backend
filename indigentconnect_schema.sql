-- =============================================================================
-- IndigentConnect — Full Database Schema (canonical, fresh-install version)
-- =============================================================================
-- Second pass: domain redesign on top of the first DOJCD-shaped consolidation.
--
-- Renamed (same shape, new labels — DOJ concept maps 1:1 onto an Indigent one):
--   client_user               -> applicant        (dropped DOJ-only columns,
--                                                    added id_number)
--   operational_user.user_role -> Admin / Intake_Clerk / Assessment_Officer /
--                                  Supervisor (was Admin/MTN_Staff/Approver/
--                                  Manager/Finance)
--   approval.approval_stage    -> intake / assessment / supervisor
--   application.application_status -> Pending_Assessment replaces
--                                      Pending_Finance (same 3-stage shape)
--   'Client' actor/user_type labels -> 'Applicant'
--   document.document_type    -> Proof_of_Income replaces Payslip, added
--                                 Affidavit
--
-- Replaced (no DOJ equivalent — these modelled buying/shipping a phone, which
-- has no counterpart in registering a household for a subsidy):
--   device_catalog, order, contract, delivery, device_return  -> DROPPED
--   household_member    (NEW — dependents counted in the means test)
--   income_declaration  (NEW — income source/amount per household member)
--   service_enrollment  (NEW — water/electricity/sanitation/refuse
--                        registration against a municipal account, replacing
--                        the entire order -> contract -> delivery pipeline
--                        with a single enrollment status)
--
-- Run this ONCE against a brand-new, empty indigentconnect_db.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. APPLICANT  (was client_user)
-- -----------------------------------------------------------------------------
CREATE TABLE applicant (
    applicant_id             SERIAL PRIMARY KEY,
    title                    VARCHAR(50),
    first_name               VARCHAR(255) NOT NULL,
    last_name                VARCHAR(255) NOT NULL,
    email                    VARCHAR(255) UNIQUE NOT NULL,
    phone_number             VARCHAR(50),
    id_number                VARCHAR(13) UNIQUE,
    region                   VARCHAR(100),
    department_id            VARCHAR(50),
    password_hash            VARCHAR(255) NOT NULL,
    cognito_id               VARCHAR(255) UNIQUE,
    registration_status      VARCHAR(50) NOT NULL DEFAULT 'Pending'
        CHECK (registration_status IN (
            'Pending', 'Profile_Completed', 'Verified', 'Rejected', 'Deactivated'
        )),
    verification_notes       TEXT,
    created_at                TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at                TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- -----------------------------------------------------------------------------
-- 2. OPERATIONAL_USER
-- -----------------------------------------------------------------------------
CREATE TABLE operational_user (
    op_user_id            SERIAL PRIMARY KEY,
    title                 VARCHAR(20),
    first_name            VARCHAR(255) NOT NULL,
    last_name             VARCHAR(255) NOT NULL,
    email                 VARCHAR(255) UNIQUE NOT NULL,
    user_role             VARCHAR(50) NOT NULL
        CHECK (user_role IN ('Admin', 'Intake_Clerk', 'Assessment_Officer', 'Supervisor')),
    department_id         VARCHAR(50),
    password_hash         VARCHAR(255) NOT NULL,
    cognito_id            VARCHAR(255) UNIQUE,
    must_change_password  BOOLEAN NOT NULL DEFAULT true,
    is_super_admin        BOOLEAN NOT NULL DEFAULT false,
    has_global_access     BOOLEAN NOT NULL DEFAULT false,
    is_deleted             BOOLEAN NOT NULL DEFAULT false,
    deleted_at             TIMESTAMP WITH TIME ZONE,
    created_at             TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at             TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_operational_user_active
    ON operational_user (is_deleted)
    WHERE is_deleted = false;

CREATE INDEX idx_operational_user_department
    ON operational_user (department_id)
    WHERE department_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. APPLICATION
--    (device_id dropped — an application is no longer "for" a product;
--    what's assessed now lives in household_member / income_declaration)
-- -----------------------------------------------------------------------------
CREATE TABLE application (
    application_id         SERIAL PRIMARY KEY,
    applicant_id           INTEGER NOT NULL,
    application_status     VARCHAR(50) NOT NULL
        CHECK (application_status IN (
            'Pending', 'Pending_Assessment', 'Approved', 'Rejected', 'Cancelled'
        )),
    submission_date         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_updated             TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    rejection_reason         TEXT,
    parent_application_id    INTEGER,

    CONSTRAINT fk_application_applicant
        FOREIGN KEY (applicant_id) REFERENCES applicant (applicant_id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_application_parent
        FOREIGN KEY (parent_application_id) REFERENCES application (application_id)
        ON DELETE SET NULL
);

CREATE INDEX idx_application_parent
    ON application (parent_application_id)
    WHERE parent_application_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4. HOUSEHOLD_MEMBER  (NEW — dependents counted in the means test)
-- -----------------------------------------------------------------------------
CREATE TABLE household_member (
    member_id        SERIAL PRIMARY KEY,
    application_id    INTEGER NOT NULL,
    full_name         VARCHAR(255) NOT NULL,
    id_number         VARCHAR(13),
    date_of_birth     DATE,
    relationship      VARCHAR(50) NOT NULL
        CHECK (relationship IN ('Spouse', 'Child', 'Parent', 'Sibling', 'Other_Dependant')),
    monthly_income    NUMERIC(10, 2) NOT NULL DEFAULT 0,
    created_at         TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_household_member_application
        FOREIGN KEY (application_id) REFERENCES application (application_id)
        ON DELETE CASCADE
);

CREATE INDEX idx_household_member_application
    ON household_member (application_id);

-- -----------------------------------------------------------------------------
-- 5. INCOME_DECLARATION  (NEW — the actual means-test input)
-- -----------------------------------------------------------------------------
CREATE TABLE income_declaration (
    declaration_id       SERIAL PRIMARY KEY,
    application_id        INTEGER NOT NULL,
    declarant_name        VARCHAR(255) NOT NULL,
    income_source         VARCHAR(50) NOT NULL
        CHECK (income_source IN (
            'Employment', 'Self_Employment', 'Grant', 'Pension',
            'Unemployment_None', 'Informal_Trading', 'Other'
        )),
    monthly_amount         NUMERIC(10, 2) NOT NULL DEFAULT 0,
    employer_name          VARCHAR(255),
    grant_type              VARCHAR(100),
    is_verified             BOOLEAN NOT NULL DEFAULT false,
    verification_notes     TEXT,
    created_at              TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_income_declaration_application
        FOREIGN KEY (application_id) REFERENCES application (application_id)
        ON DELETE CASCADE
);

CREATE INDEX idx_income_declaration_application
    ON income_declaration (application_id);

-- -----------------------------------------------------------------------------
-- 6. NOTIFICATION
-- -----------------------------------------------------------------------------
CREATE TABLE notification (
    notification_id SERIAL PRIMARY KEY,
    user_id          INTEGER     NOT NULL,
    user_type        VARCHAR(20) NOT NULL CHECK (user_type IN ('Applicant', 'Operational')),
    title            VARCHAR(255) NOT NULL,
    message          TEXT NOT NULL,
    is_read           BOOLEAN NOT NULL DEFAULT false,
    created_at        TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- -----------------------------------------------------------------------------
-- 7. DOCUMENT
-- -----------------------------------------------------------------------------
CREATE TABLE document (
    document_id         SERIAL PRIMARY KEY,
    application_id       INTEGER,
    applicant_id         INTEGER NOT NULL,
    document_type       VARCHAR(50) NOT NULL
        CHECK (document_type IN ('ID', 'Proof_of_Residence', 'Proof_of_Income', 'Affidavit', 'Other')),
    file_path             VARCHAR(255) NOT NULL,
    upload_date           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    document_status     VARCHAR(20) NOT NULL DEFAULT 'Pending'
        CHECK (document_status IN ('Pending', 'Approved', 'Rejected', 'Verified')),
    verification_notes   TEXT,
    verification_date    TIMESTAMP WITH TIME ZONE,

    CONSTRAINT fk_document_application
        FOREIGN KEY (application_id) REFERENCES application (application_id)
        ON DELETE CASCADE,

    CONSTRAINT fk_document_applicant
        FOREIGN KEY (applicant_id) REFERENCES applicant (applicant_id)
        ON DELETE RESTRICT
);

-- -----------------------------------------------------------------------------
-- 8. APPROVAL
-- -----------------------------------------------------------------------------
CREATE TABLE approval (
    approval_id          SERIAL PRIMARY KEY,
    application_id       INTEGER     NOT NULL,
    approver_op_user_id  INTEGER     NOT NULL,
    approval_stage       VARCHAR(20)
        CHECK (approval_stage IN ('intake', 'assessment', 'supervisor')),
    approval_status      VARCHAR(50) NOT NULL
        CHECK (approval_status IN ('Approved', 'Rejected')),
    approval_date         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    notes                 TEXT,

    CONSTRAINT fk_approval_application
        FOREIGN KEY (application_id) REFERENCES application (application_id)
        ON DELETE CASCADE,

    CONSTRAINT fk_approval_approver
        FOREIGN KEY (approver_op_user_id) REFERENCES operational_user (op_user_id)
        ON DELETE RESTRICT
);

CREATE INDEX idx_approval_application_stage
    ON approval (application_id, approval_stage);

-- -----------------------------------------------------------------------------
-- 9. SERVICE_ENROLLMENT  (NEW — replaces order/contract/delivery/device_return)
--    Approval no longer leads to a shipped device; it leads to the household
--    being enrolled onto the subsidised tariff for a basic municipal service.
-- -----------------------------------------------------------------------------
CREATE TABLE service_enrollment (
    enrollment_id             SERIAL PRIMARY KEY,
    application_id             INTEGER NOT NULL,
    service_type               VARCHAR(50) NOT NULL
        CHECK (service_type IN ('Water', 'Electricity', 'Sanitation', 'Refuse')),
    municipal_account_number   VARCHAR(100) NOT NULL,
    subsidy_band                VARCHAR(50),
    enrollment_status           VARCHAR(50) NOT NULL DEFAULT 'Pending'
        CHECK (enrollment_status IN ('Pending', 'Active', 'Suspended', 'Terminated')),
    effective_date               DATE,
    review_date                  DATE,
    processed_by_op_user_id     INTEGER,
    created_at                    TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at                    TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_service_enrollment_application
        FOREIGN KEY (application_id) REFERENCES application (application_id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_service_enrollment_processed_by
        FOREIGN KEY (processed_by_op_user_id) REFERENCES operational_user (op_user_id)
        ON DELETE SET NULL,

    CONSTRAINT uq_application_service UNIQUE (application_id, service_type)
);

-- -----------------------------------------------------------------------------
-- 10. REPORT
-- -----------------------------------------------------------------------------
CREATE TABLE report (
    report_id         SERIAL PRIMARY KEY,
    report_name       VARCHAR(255) NOT NULL,
    generated_date     TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    file_path           VARCHAR(255) NOT NULL,
    admin_op_user_id   INTEGER NOT NULL,

    CONSTRAINT fk_report_admin
        FOREIGN KEY (admin_op_user_id) REFERENCES operational_user (op_user_id)
        ON DELETE RESTRICT
);

-- -----------------------------------------------------------------------------
-- 11. AUDIT_LOG  (append-only, never updated or deleted)
-- -----------------------------------------------------------------------------
CREATE TABLE audit_log (
    log_id       BIGSERIAL PRIMARY KEY,
    actor_id      INTEGER      NOT NULL,
    actor_type   VARCHAR(20)  NOT NULL
        CHECK (actor_type IN ('Applicant', 'Operational', 'System')),
    action        VARCHAR(100) NOT NULL,
    entity_type   VARCHAR(50),
    entity_id     INTEGER,
    old_value     JSONB,
    new_value     JSONB,
    ip_address    INET,
    user_agent    TEXT,
    created_at    TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_entity  ON audit_log (entity_type, entity_id);
CREATE INDEX idx_audit_actor   ON audit_log (actor_id, actor_type, created_at DESC);
CREATE INDEX idx_audit_created ON audit_log (created_at DESC);

-- -----------------------------------------------------------------------------
-- 12. REFRESH_TOKEN
-- -----------------------------------------------------------------------------
CREATE TABLE refresh_token (
    token_id    SERIAL PRIMARY KEY,
    user_id      INTEGER     NOT NULL,
    user_type   VARCHAR(20) NOT NULL
        CHECK (user_type IN ('Applicant', 'Operational')),
    token_hash  VARCHAR(255) UNIQUE NOT NULL,
    expires_at   TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked_at   TIMESTAMP WITH TIME ZONE,
    created_at   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_refresh_token_user ON refresh_token (user_id, user_type);
CREATE INDEX idx_refresh_token_hash ON refresh_token (token_hash);

-- -----------------------------------------------------------------------------
-- 13. PASSWORD_RESET_TOKEN
-- -----------------------------------------------------------------------------
CREATE TABLE password_reset_token (
    token_id    SERIAL PRIMARY KEY,
    email        VARCHAR(255) NOT NULL,
    user_type   VARCHAR(20)  NOT NULL
        CHECK (user_type IN ('Applicant', 'Operational')),
    token_hash  VARCHAR(255) UNIQUE NOT NULL,
    expires_at   TIMESTAMP WITH TIME ZONE NOT NULL,
    used_at      TIMESTAMP WITH TIME ZONE,
    created_at   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_prt_email ON password_reset_token (email, created_at DESC);
CREATE INDEX idx_prt_hash  ON password_reset_token (token_hash);

-- -----------------------------------------------------------------------------
-- 14. LOGIN_ATTEMPT
-- -----------------------------------------------------------------------------
CREATE TABLE login_attempt (
    attempt_id  BIGSERIAL PRIMARY KEY,
    email        VARCHAR(255) NOT NULL,
    ip_address   INET,
    success      BOOLEAN      NOT NULL,
    created_at   TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_login_attempt_email ON login_attempt (email, created_at DESC);
CREATE INDEX idx_login_attempt_ip    ON login_attempt (ip_address, created_at DESC);

-- -----------------------------------------------------------------------------
-- 15. DEPARTMENT  (municipal office / ward lookup)
--     NOTE: applicant.department_id and operational_user.department_id are
--     VARCHAR, not an integer FK to department.id, matching the existing
--     pattern where department_id stores a name/code string. Left as-is
--     for this pass; worth revisiting once real ward/office data is defined.
-- -----------------------------------------------------------------------------
CREATE TABLE department (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(255) NOT NULL UNIQUE,
    code        VARCHAR(50),
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- No seed rows here on purpose — seed real municipal ward/office data once defined.

-- -----------------------------------------------------------------------------
-- 16. DEPARTMENT_BUDGET  (subsidy allocation ceiling per ward/office per year)
-- -----------------------------------------------------------------------------
CREATE TABLE department_budget (
    budget_id         SERIAL PRIMARY KEY,
    department_id     VARCHAR(50) NOT NULL,
    fiscal_year        INTEGER     NOT NULL,
    monthly_ceiling    NUMERIC(10,2) NOT NULL CHECK (monthly_ceiling > 0),
    notes              TEXT,
    created_by         INTEGER NOT NULL REFERENCES operational_user(op_user_id) ON DELETE RESTRICT,
    created_at         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_dept_year UNIQUE (department_id, fiscal_year)
);

COMMIT;

-- =============================================================================
-- END OF SCHEMA — indigentconnect_db
-- =============================================================================
