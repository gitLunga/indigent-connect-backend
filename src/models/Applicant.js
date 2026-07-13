class Applicant {
    constructor(data = {}) {
        this.applicant_id = data.applicant_id || null;
        this.title = data.title || null;
        this.first_name = data.first_name || '';
        this.last_name = data.last_name || '';
        this.email = data.email || '';
        this.phone_number = data.phone_number || '';
        this.id_number = data.id_number || '';
        this.region = data.region || '';
        this.department_id = data.department_id || '';
        this.password_hash = data.password_hash || '';
        this.cognito_id = data.cognito_id || '';
        this.registration_status = data.registration_status || 'Pending';
        this.verification_notes = data.verification_notes || null;

        this.created_at = data.created_at || null;
        this.updated_at = data.updated_at || null;
    }

    // Add method to check if profile is complete
    get isProfileComplete() {
        return this.registration_status === 'Profile_Completed' ||
            this.registration_status === 'Verified';
    }
}

module.exports = Applicant;
