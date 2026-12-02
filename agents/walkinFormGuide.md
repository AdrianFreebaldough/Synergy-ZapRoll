# Walk-in Form Update Guide (Day 2 Auto-Detection + Overlapping Sessions)

## Context

Day 2 has overlapping sessions across different venues, and walk-ins using the single Walk-in QR (`/forms/{eventId}?type=walk-in`) need to explicitly choose which open session they are attending. The form should also automatically detect the current event day (e.g., **Day 2**) and ignore any leftover Day 1 sessions.

The database RPC `submit_scheduled_walkin` has already been updated in Supabase to reject past-day sessions (`PT410`), so **no database changes are needed** on the webform side.

---

## 1. Update the server-side Supabase loader for `/forms/{eventId}?type=walk-in`

Replace the `openSessions` mapping in your walk-in page / route handler with this:

```ts
const timezone = event.timezone || 'Asia/Manila';

const localDateKey = (value: string | Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value instanceof Date ? value : new Date(value));

const venueNames = new Map((venues ?? []).map(v => [v.id, v.name]));
const now = Date.now();
const todayKey = localDateKey(new Date(now));

// Auto-detect current event day (Day 1, Day 2, Day 3, ...) in event timezone
const scheduledDays = [
  ...new Set((sessions ?? []).map(s => localDateKey(s.starts_at))),
].sort();
const dayNumberByDate = new Map(scheduledDays.map((date, idx) => [date, idx + 1]));
const todayDayNumber = dayNumberByDate.get(todayKey) ?? null;
const currentDay = todayDayNumber
  ? { number: todayDayNumber, date: todayKey, label: `Day ${todayDayNumber}` }
  : null;

// Keep only currently open sessions AND exclude past event days (even if override was left on)
const openSessions = (sessions ?? [])
  .filter(s => {
    const isOpen =
      s.attendance_open_override ??
      (now >= Date.parse(s.checkin_opens_at) && now < Date.parse(s.ends_at));
    if (!isOpen) return false;
    const sessionEndDay = localDateKey(s.ends_at || s.starts_at);
    return !(sessionEndDay < todayKey);
  })
  .map(s => {
    const checkedIn = s.checkins?.[0]?.count ?? 0;
    const remainingSeats = Math.max(0, (s.capacity ?? 0) - checkedIn);
    const sessionDate = localDateKey(s.starts_at);
    const dayNumber = dayNumberByDate.get(sessionDate) ?? null;
    return {
      id: s.id,
      title: s.title,
      venue: venueNames.get(s.venue_id) ?? null,
      startsAt: s.starts_at,
      endsAt: s.ends_at,
      date: sessionDate,
      dayNumber,
      dayLabel: dayNumber ? `Day ${dayNumber}` : null,
      capacity: s.capacity,
      checkedIn,
      remainingSeats,
      full: s.capacity > 0 && remainingSeats === 0,
    };
  });

const requireSessionSelection = openSessions.length > 1;
```

> Make sure this route runs dynamically with `Cache-Control: no-store` / `export const dynamic = 'force-dynamic'` so organizer open/close toggles in ZapRoll take effect immediately.

---

## 2. Update the Walk-in Form UI

1. **Show the active day badge:** If `currentDay` is non-null, display `currentDay.label` (e.g., **Day 2**) in the header/subtitle.
2. **Never auto-select when `requireSessionSelection === true` (`openSessions.length > 1`):**
   - Initialize `selectedSessionId` to:
     ```ts
     const initialSessionId =
       openSessions.length === 1 && !openSessions[0].full ? openSessions[0].id : '';
     ```
   - Require `selectedSessionId` to be selected before enabling the Submit button.
3. **Render each session option clearly** (radio cards or selectable list items) showing:
   - **Session Title** (`session.title`)
   - **Venue / Room** (`session.venue`)
   - **Time** (`startsAt` – `endsAt` formatted in `Asia/Manila`)
   - **Remaining seats** (`${session.remainingSeats} seats left`, or disabled with a `"Full"` badge when `session.full === true`)
4. **Empty state:** If `openSessions.length === 0`, show *"No sessions are currently open for walk-in check-in."* with a Refresh button.
5. **Receipt screen:** After `submit_scheduled_walkin` succeeds, prominently display the confirmed **Session Title** and **Venue** so room ushers can verify the attendee is entering the right room.

---

## 3. Submission & Error Handling (Unchanged RPC)

Keep calling `public.submit_scheduled_walkin` from your server handler:

```ts
const { data, error } = await supabaseAdmin.rpc('submit_scheduled_walkin', {
  p_event: eventId,
  p_session: selectedSessionId,
  p_data: {
    email: email.trim(),
    full_name: fullName.trim(),
    role_id: resolvedRoleId,
    metadata,
    // answers (optional)
  },
});
```

- If `error.code === 'PT410'`, display `error.message` directly (for example, if someone submits a stale tab from Day 1, Postgres returns `"This session is from a previous event day and is closed for walk-ins."`).
- If `error.code === 'PT409'`, display `error.message` (duplicate check-in, full capacity, or student number conflict).

---

## 4. Quick Test Checklist Before Day 2

- [ ] Turn **Walk-in Check-in** ON and manually open 2 overlapping Day 2 sessions in ZapRoll → refresh the walk-in page → both sessions appear with venue + remaining seats, and **neither is pre-selected**.
- [ ] Leave a Day 1 session switch ON in ZapRoll on Day 2 → confirm it does **not** appear in the Day 2 walk-in list.
- [ ] Submit a test walk-in for the second overlapping session → confirm the receipt shows that exact session + venue, and the check-in appears under that session's roster in ZapRoll.