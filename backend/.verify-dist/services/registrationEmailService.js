import { attendanceSupabase } from '../supabase/attendanceClient.js';
import { sendRegistrationEmail } from '../utils/mailer.js';
function selectedSessionIds(metadata) {
    const selections = metadata.session_selections && typeof metadata.session_selections === 'object' && !Array.isArray(metadata.session_selections)
        ? Object.values(metadata.session_selections).flatMap(value => Array.isArray(value) ? value : [value])
        : [];
    const values = [
        ...(Array.isArray(metadata.session_ids) ? metadata.session_ids : []),
        ...selections,
        metadata.day_1_session_id,
        metadata.day_2_session_id,
        metadata.day_3_session_id,
        ...(Array.isArray(metadata.day_1_opening_sessions) ? metadata.day_1_opening_sessions : []),
    ];
    return [...new Set(values.map(value => String(value ?? '').trim()).filter(value => /^[0-9a-f-]{36}$/i.test(value)))];
}
function formatDate(value, timeZone) {
    if (!value)
        return undefined;
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime()))
        return undefined;
    try {
        return new Intl.DateTimeFormat('en-PH', { dateStyle: 'full', timeZone }).format(date);
    }
    catch {
        return new Intl.DateTimeFormat('en-PH', { dateStyle: 'full' }).format(date);
    }
}
function formatTime(value, timeZone) {
    if (!value)
        return undefined;
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime()))
        return undefined;
    try {
        return new Intl.DateTimeFormat('en-PH', { hour: 'numeric', minute: '2-digit', timeZone }).format(date);
    }
    catch {
        return new Intl.DateTimeFormat('en-PH', { hour: 'numeric', minute: '2-digit' }).format(date);
    }
}
/** Loads live event/session/venue details and sends confirmation without affecting registration success. */
export async function sendParticipantRegistrationConfirmation(input) {
    try {
        const { data: event, error: eventError } = await attendanceSupabase.from('events')
            .select('id,name,timezone').eq('id', input.eventId).maybeSingle();
        if (eventError)
            console.warn('[RegistrationEmail] Event details unavailable.', { code: String(eventError.code || 'DB_ERROR') });
        const chosenIds = selectedSessionIds(input.metadata);
        let sessionQuery = attendanceSupabase.from('event_schedule')
            .select('id,title,venue_id,starts_at,ends_at').eq('event_id', input.eventId).order('starts_at');
        if (chosenIds.length)
            sessionQuery = sessionQuery.in('id', chosenIds);
        let { data: schedules, error: scheduleError } = await sessionQuery;
        if (scheduleError) {
            console.warn('[RegistrationEmail] Selected schedule details unavailable.', { code: String(scheduleError.code || 'DB_ERROR') });
            schedules = null;
        }
        if (!schedules?.length && chosenIds.length) {
            const fallback = await attendanceSupabase.from('event_schedule')
                .select('id,title,venue_id,starts_at,ends_at').eq('event_id', input.eventId).order('starts_at');
            if (fallback.error)
                console.warn('[RegistrationEmail] Event schedule fallback unavailable.', { code: String(fallback.error.code || 'DB_ERROR') });
            else
                schedules = fallback.data;
        }
        const venueIds = [...new Set((schedules || []).map((schedule) => String(schedule.venue_id || '')).filter(Boolean))];
        const venuesById = new Map();
        if (venueIds.length) {
            const { data: venues, error: venueError } = await attendanceSupabase.from('event_venues')
                .select('id,name,location,address,address_line,building,room').in('id', venueIds);
            if (venueError)
                console.warn('[RegistrationEmail] Venue details unavailable.', { code: String(venueError.code || 'DB_ERROR') });
            for (const venue of venues || [])
                venuesById.set(String(venue.id), venue);
        }
        const timeZone = String(event?.timezone || 'Asia/Manila');
        const sessions = (schedules || []).map((schedule) => {
            const venue = venuesById.get(String(schedule.venue_id || ''));
            const location = venue && [venue.location, venue.address, venue.address_line, venue.building, venue.room]
                .map(value => String(value || '').trim()).filter(Boolean).filter((value, index, all) => all.indexOf(value) === index).join(', ');
            const startDate = formatDate(schedule.starts_at, timeZone);
            const endDate = formatDate(schedule.ends_at, timeZone);
            const startTime = formatTime(schedule.starts_at, timeZone);
            const endTime = formatTime(schedule.ends_at, timeZone);
            const time = startTime && endTime ? `${startTime}–${endTime}` : startTime || endTime;
            return {
                title: String(schedule.title || 'Scheduled session'),
                date: startDate && endDate && startDate !== endDate ? `${startDate}–${endDate}` : startDate,
                time,
                venue: venue?.name ? String(venue.name) : undefined,
                location: location || undefined,
            };
        });
        return await sendRegistrationEmail(input.email, input.fullName, {
            eventName: String(event?.name || input.fallbackEventName || 'Event'),
            roleCategory: input.roleCategory,
            sessions,
        });
    }
    catch (error) {
        console.warn('[RegistrationEmail] Could not load details or send confirmation.', {
            code: String(error?.code || 'EMAIL_PREPARATION_ERROR'),
            operation: String(error?.operation || 'registration confirmation'),
        });
        return false;
    }
}
