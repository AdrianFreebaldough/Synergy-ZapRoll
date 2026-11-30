import dotenv from 'dotenv';
dotenv.config();
const firstConfigured = (...values) => values
    .map(value => String(value || '').trim())
    .find(Boolean) || '';
export const config = {
    port: process.env.PORT || 5000,
    supabase: {
        url: process.env.SUPABASE_URL || '',
        key: process.env.SUPABASE_ANON_KEY || '',
    },
    zaproll: {
        apiBaseUrl: firstConfigured(process.env.ZAPROLL_API_URL, process.env.ZAPROLL_API_BASE_URL).replace(/\/+$/, ''),
        formsApiKey: firstConfigured(process.env.ZAPROLL_FORMS_API_KEY),
        privacyNoticeVersion: firstConfigured(process.env.PRIVACY_NOTICE_VERSION),
    },
    participantRegistration: {
        // This is database provenance, not a participant answer. Override if the DB
        // source check uses a different permitted value.
        source: firstConfigured(process.env.EVENT_PARTICIPANT_SOURCE, 'pre-reg'),
    },
};
