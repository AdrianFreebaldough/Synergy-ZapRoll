import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
dotenv.config();
const url = process.env.SUPABASE_URL || '';
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!url || !key) {
    throw new Error('Attendance database access is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
}
// Server-only client for fresh attendance reads and atomic submission RPCs.
// Never expose the service role key to the frontend.
export const attendanceSupabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
});
