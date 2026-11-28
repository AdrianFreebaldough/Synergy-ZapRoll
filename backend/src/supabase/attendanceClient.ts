import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

dotenv.config();

const url = process.env.SUPABASE_URL || '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';

if (!url || !key) {
  throw new Error('Attendance database access is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
}

// This client is used only by the backend attendance template resolver.
// Never expose the service role key to the frontend.
export const attendanceSupabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});
