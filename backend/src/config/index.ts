import dotenv from 'dotenv';
dotenv.config();

export const config = {
  port: process.env.PORT || 5000,
  supabase: {
    url: process.env.SUPABASE_URL || '',
    key: process.env.SUPABASE_ANON_KEY || '',
  },
  zaproll: {
    apiBaseUrl: process.env.ZAPROLL_API_BASE_URL || '',
    formsApiKey: process.env.ZAPROLL_FORMS_API_KEY || '',
    privacyNoticeVersion: process.env.PRIVACY_NOTICE_VERSION || '',
  },
};
