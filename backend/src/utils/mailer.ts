import nodemailer, { type Transporter } from 'nodemailer';
import dotenv from 'dotenv';

dotenv.config();

interface SMTPAccount {
  email: string;
  transporter: Transporter;
  isBlocked: boolean;
  blockedAt: number | null;
}

export interface RegistrationEmailSession {
  title: string;
  date?: string;
  time?: string;
  venue?: string;
  location?: string;
}

export interface RegistrationEmailDetails {
  eventName?: string;
  roleCategory?: string;
  sessions?: RegistrationEmailSession[];
}

const sharedPassword = process.env.SMTP_PASS || '';
const allowSharedPassword = String(process.env.SMTP_SHARED_PASSWORD || '').trim().toLowerCase() === 'true';
const normalizePassword = (value: string | undefined) => String(value || '').replace(/\s+/g, '');
const accountsConfig = [
  { email: process.env.SMTP_USER || 'qcuzaproll@gmail.com', pass: normalizePassword(process.env.SMTP_PASS) },
  { email: process.env.SMTP_USER_BACKUP_1 || 'qcuzaproll1@gmail.com', pass: normalizePassword(process.env.SMTP_PASS_BACKUP_1 || (allowSharedPassword ? sharedPassword : '')) },
  { email: process.env.SMTP_USER_BACKUP_2 || 'qcuzaproll2@gmail.com', pass: normalizePassword(process.env.SMTP_PASS_BACKUP_2 || (allowSharedPassword ? sharedPassword : '')) },
  { email: process.env.SMTP_USER_BACKUP_3 || 'qcuzaproll3@gmail.com', pass: normalizePassword(process.env.SMTP_PASS_BACKUP_3 || (allowSharedPassword ? sharedPassword : '')) },
];

const smtpPool: SMTPAccount[] = accountsConfig
  .filter(account => account.email && account.pass)
  .map(account => {
    const port = Number.parseInt(process.env.SMTP_PORT || '587', 10);
    return {
      email: account.email,
      transporter: nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port,
        secure: port === 465,
        connectionTimeout: 8_000,
        greetingTimeout: 8_000,
        socketTimeout: 15_000,
        auth: { user: account.email, pass: account.pass },
      }),
      isBlocked: false,
      blockedAt: null,
    };
  });

let nextSenderIndex = 0;
const ACCOUNT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function isAccountAuthOrLimitError(error: any) {
  const message = String(error?.message || error || '').toLowerCase();
  const code = String(error?.code || '').toUpperCase();
  const responseCode = String(error?.responseCode || '').toUpperCase();
  return ['EAUTH', '535', '534', '454', '421'].includes(code)
    || ['535', '534', '454', '421'].includes(responseCode)
    || /daily.{0,20}(limit|quota)|sending.{0,20}(limit|quota)|quota|rate.?limit|too many messages|account.{0,20}(blocked|suspended)|authentication failed|invalid credentials/.test(message);
}

async function sendMailWithRotation(options: {
  to: string;
  subject: string;
  html: string;
  text?: string;
}) {
  if (!smtpPool.length) throw new Error('No SMTP accounts are configured.');

  const now = Date.now();
  for (const account of smtpPool) {
    if (account.isBlocked && account.blockedAt && now - account.blockedAt >= ACCOUNT_COOLDOWN_MS) {
      account.isBlocked = false;
      account.blockedAt = null;
    }
  }

  let lastError: any;
  for (let attempt = 0; attempt < smtpPool.length; attempt += 1) {
    const index = (nextSenderIndex + attempt) % smtpPool.length;
    const account = smtpPool[index];
    if (account.isBlocked) continue;

    try {
      const info = await account.transporter.sendMail({
        from: `"CCS Summit Registration" <${account.email}>`,
        to: options.to,
        subject: options.subject,
        html: options.html,
        ...(options.text ? { text: options.text } : {}),
        replyTo: smtpPool[0].email,
      });
      nextSenderIndex = (index + 1) % smtpPool.length;
      return info;
    } catch (error: any) {
      lastError = error;
      console.warn('[Mailer] Sender failed; trying the next configured account.', {
        code: String(error?.code || ''),
        responseCode: Number(error?.responseCode || 0) || undefined,
        diagnostic: Number(error?.responseCode) === 534
          ? 'Gmail requires an app-specific password or browser sign-in for this account.'
          : Number(error?.responseCode) === 535
            ? 'Gmail rejected the username/password for this account.'
            : undefined,
      });
      if (isAccountAuthOrLimitError(error)) {
        account.isBlocked = true;
        account.blockedAt = Date.now();
      }
    }
  }

  throw Object.assign(
    new Error(`All configured SMTP accounts failed (${String(lastError?.code || 'SMTP_ERROR')}).`),
    { code: lastError?.code || 'SMTP_ERROR', responseCode: lastError?.responseCode },
  );
}

const escapeHtml = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character] as string));
const cleanHeaderValue = (value: unknown) => String(value ?? '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Sends a short-lived ownership code through the rotating SMTP pool. */
export const sendEmailVerificationCode = async (email: string, code: string) => {
  await sendMailWithRotation({
    to: email,
    subject: 'Your CCS Summit registration verification code',
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px"><h2>Verify your email</h2><p>Use this code to verify the email address for your registration:</p><p style="font-size:32px;font-weight:bold;letter-spacing:8px">${escapeHtml(code)}</p><p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p></div>`,
    text: `Your registration verification code is ${code}. It expires in 10 minutes.`,
  });
};

/** Sends a database-driven registration confirmation; mail failures never undo registration. */
export const sendRegistrationEmail = async (
  email: string,
  name: string,
  detailsOrLegacyRole?: RegistrationEmailDetails | string | string[],
) => {
  const details: RegistrationEmailDetails = detailsOrLegacyRole && typeof detailsOrLegacyRole === 'object' && !Array.isArray(detailsOrLegacyRole)
    ? detailsOrLegacyRole as RegistrationEmailDetails
    : { roleCategory: Array.isArray(detailsOrLegacyRole) ? detailsOrLegacyRole.join(', ') : detailsOrLegacyRole };
  const eventName = details.eventName?.trim() || 'the event';
  const sessions = details.sessions || [];
  const htmlSessions = sessions.length
    ? sessions.map((session, index) => `<tr><td style="padding:16px 0;${index < sessions.length - 1 ? 'border-bottom:1px solid #e5e7eb;' : ''}"><div style="font-size:15px;line-height:22px;font-weight:600;color:#202938">${escapeHtml(session.title)}</div>${session.date || session.time ? `<div style="padding-top:4px;font-size:13px;line-height:20px;color:#667085">${session.date ? escapeHtml(session.date) : ''}${session.date && session.time ? ' &nbsp;·&nbsp; ' : ''}${session.time ? escapeHtml(session.time) : ''}</div>` : ''}${session.venue || session.location ? `<div style="padding-top:4px;font-size:13px;line-height:20px;color:#667085">${session.venue ? `Venue: ${escapeHtml(session.venue)}` : ''}${session.venue && session.location ? ' &nbsp;·&nbsp; ' : ''}${session.location ? escapeHtml(session.location) : ''}</div>` : ''}</td></tr>`).join('')
    : '<tr><td style="padding:12px 0;font-size:14px;line-height:21px;color:#667085">Schedule and venue details will be shared by the event organizers.</td></tr>';
  const textSessions = sessions.length
    ? sessions.map(session => [
      `• ${session.title}`,
      session.date,
      session.time,
      session.venue ? `Venue: ${session.venue}` : undefined,
      session.location,
    ].filter(Boolean).join('\n')).join('\n\n')
    : 'Schedule and venue details will be shared by the event organizers.';
  const roleLine = details.roleCategory ? `<tr><td style="padding:14px 0 20px;border-bottom:1px solid #e5e7eb"><span style="font-size:13px;color:#667085">Category</span><span style="padding-left:12px;font-size:14px;font-weight:600;color:#202938">${escapeHtml(details.roleCategory)}</span></td></tr>` : '';
  const textRoleLine = details.roleCategory ? `Category: ${details.roleCategory}\n` : '';
  const safeName = escapeHtml(name);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${escapeHtml(eventName)} — Registration Confirmed</title></head><body style="margin:0;padding:0;background-color:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#202938;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;background-color:#f4f5f7"><tr><td align="center" style="padding:32px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background-color:#ffffff"><tr><td style="padding:32px 28px 30px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:0 0 14px;border-bottom:1px solid #e5e7eb;font-size:22px;line-height:29px;font-weight:600;color:#202938">Registration Confirmed</td></tr><tr><td style="padding:22px 0 5px;font-size:15px;line-height:23px;color:#202938">Hello ${safeName},</td></tr><tr><td style="padding:0 0 18px;font-size:14px;line-height:22px;color:#475467">Your registration for <strong style="font-weight:600;color:#202938">${escapeHtml(eventName)}</strong> is confirmed.</td></tr>${roleLine}<tr><td style="padding:22px 0 4px;font-size:15px;line-height:22px;font-weight:600;color:#202938">Schedule and venue</td></tr>${htmlSessions}<tr><td style="padding:8px 0 20px;font-size:14px;line-height:22px;color:#475467">We look forward to seeing you.</td></tr><tr><td style="padding:14px 0 0;border-top:1px solid #e5e7eb;font-size:12px;line-height:18px;color:#667085">Please keep this confirmation for event check-in.</td></tr></table></td></tr></table></td></tr></table></body></html>`;
  const text = `Registration confirmed\n\nHello ${name},\nYour registration for ${eventName} is confirmed.\n${textRoleLine}\nSchedule and venue\n${textSessions}\n\nWe look forward to seeing you.`;

  try {
    await sendMailWithRotation({ to: email, subject: `${cleanHeaderValue(eventName)} — Registration Confirmed`, html, text });
    return true;
  } catch (error: any) {
    console.warn('[Mailer] Registration confirmation could not be sent.', {
      code: String(error?.code || 'SMTP_ERROR'),
      responseCode: Number(error?.responseCode || 0) || undefined,
      diagnostic: Number(error?.responseCode) === 534
        ? 'Gmail requires an app-specific password or browser sign-in for the configured sender.'
        : Number(error?.responseCode) === 535
          ? 'Gmail rejected the username/password for the configured sender.'
          : undefined,
    });
    return false;
  }
};

/** Sends an attendance confirmation with a unique verification ID. */
export const sendAttendanceEmail = async (email: string, name: string, sessionType: string, verificationId: string) => {
  const sessionLabel = sessionType.toUpperCase().includes('PM') ? 'Afternoon (PM)' : 'Morning (AM)';
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px"><h2>Attendance verified</h2><p>Hello <strong>${escapeHtml(name)}</strong>,</p><p>Your attendance for the <strong>${escapeHtml(sessionLabel)}</strong> session has been recorded.</p><p>Verification code: <strong>${escapeHtml(verificationId)}</strong></p></div>`;
  await sendMailWithRotation({
    to: email,
    subject: `Attendance Verified - ${sessionLabel}`,
    html,
    text: `Attendance verified. Your attendance for the ${sessionLabel} session has been recorded. Verification code: ${verificationId}`,
  });
};
