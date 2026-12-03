/* ==========================================================
   DEADLINE EMAIL REMINDERS (Gmail)

   Checks every minute for open tasks that are due today or
   within the next 24 hours, and emails the owner (the email
   saved on that user's row in the `users` table).

   Each task is emailed once per deadline. If the deadline is
   changed, the new deadline can be emailed again.

   Gmail API protection:
   - OAuth access tokens are cached and refreshed as needed
   - if Gmail rejects authorization, ALL sending pauses for 30 minutes
   - if one address fails, that user is skipped for 15 minutes
   - placeholder / invalid addresses (e.g. your_inbox@gmail.com)
     are skipped instead of being sent and bounced

   Needs in .env:
     MAIL_USER=the Gmail account authorized for sending
     GMAIL_OAUTH_CLIENT_ID=Google OAuth client ID
     GMAIL_OAUTH_CLIENT_SECRET=Google OAuth client secret
     GMAIL_OAUTH_REFRESH_TOKEN=refresh token with gmail.send scope
   Optional:
     MAIL_FROM_NAME=SmartWork Planner
     MAIL_CRON=* * * * *          (default: every minute)
     MAIL_WINDOW_HOURS=24         (how far ahead counts as "about to be due")
     MAIL_RUN_ON_START=true       (default true: also checks once at server start;
                                   set to false to turn that off)

   Needs these columns (run once in MySQL):
     ALTER TABLE tasks ADD COLUMN reminder_sent_at DATETIME NULL;
     ALTER TABLE tasks ADD COLUMN reminded_deadline DATETIME NULL;
========================================================== */

const crypto = require("crypto");
const cron = require("node-cron");
const { Query } = require("../database/db-helper");

// ---------- adjust these to your schema if your column names differ ----------
const TASK_ID = "id";            // tasks primary key column
const USER_EMAIL = "email";      // users column that holds the email address
// -----------------------------------------------------------------------------

const WINDOW_HOURS = Math.max(1, Number(process.env.MAIL_WINDOW_HOURS) || 24);
const LOGIN_PAUSE_MS = 30 * 60 * 1000;   // pause after a Gmail API authorization error
const USER_RETRY_MS = 15 * 60 * 1000;    // wait before retrying a failed address

let mailer = null;
let running = false;            // stops two checks from overlapping
let pausedUntil = 0;            // no sending before this time
let lastLoggedError = "";       // stops the same error from printing every minute
let lastNoTasksLoggedAt = 0;
const retryAfter = new Map();   // uid -> time when this user may be tried again
const warnedBadEmail = new Set(); // uids already warned about a bad address
let accessToken = null;
let accessTokenExpiresAt = 0;
let accessTokenRequest = null;
let reminderColumnsReady = null;

async function ensureReminderColumns() {
    const rows = await Query(`
        SELECT COLUMN_NAME AS column_name
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'tasks'
          AND COLUMN_NAME IN ('reminder_sent_at', 'reminded_deadline')
    `);
    const existing = new Set(rows.map(row => row.column_name));

    if (!existing.has("reminder_sent_at")) {
        await Query("ALTER TABLE tasks ADD COLUMN reminder_sent_at DATETIME NULL");
    }
    if (!existing.has("reminded_deadline")) {
        await Query("ALTER TABLE tasks ADD COLUMN reminded_deadline DATETIME NULL");
    }
}

function getMailer() {
    if (mailer) return mailer;

    if (
        process.env.MAIL_USER &&
        process.env.GMAIL_OAUTH_CLIENT_ID &&
        process.env.GMAIL_OAUTH_CLIENT_SECRET &&
        process.env.GMAIL_OAUTH_REFRESH_TOKEN
    ) {
        mailer = {
            verify: verifyGmailApi,
            sendMail: sendGmailApiMessage,
        };
        return mailer;
    }

    if (process.env.MAIL_USER && process.env.MAIL_APP_PASSWORD) {
        const nodemailer = require("nodemailer");
        const smtpPassword = String(process.env.MAIL_APP_PASSWORD).replace(/\s+/g, "");
        const transporter = nodemailer.createTransport({
            service: "gmail",
            pool: true,
            maxConnections: 1,
            maxMessages: 50,
            auth: {
                user: String(process.env.MAIL_USER).trim(),
                pass: smtpPassword,
            },
        });
        mailer = {
            verify: () => transporter.verify(),
            sendMail: (message) => transporter.sendMail({
                from: `"${process.env.MAIL_FROM_NAME || "SmartWork Planner"}" <${process.env.MAIL_USER}>`,
                ...message,
            }),
        };
        return mailer;
    }

    return mailer;
}

async function requestJson(url, options, serviceName) {
    const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(15000),
    });
    const responseText = await response.text();
    let payload = {};

    if (responseText) {
        try {
            payload = JSON.parse(responseText);
        } catch (error) {
            throw new Error(`${serviceName} returned an invalid response.`);
        }
    }

    if (!response.ok) {
        const apiError = payload.error;
        const message = typeof apiError === "object"
            ? apiError.message
            : payload.error_description || apiError;
        const error = new Error(message || `${serviceName} request failed (${response.status}).`);
        error.code = typeof apiError === "string" ? apiError : `HTTP_${response.status}`;
        error.responseCode = response.status;
        throw error;
    }

    return payload;
}

async function getAccessToken() {
    if (accessToken && accessTokenExpiresAt > Date.now() + 60000) {
        return accessToken;
    }
    if (accessTokenRequest) return accessTokenRequest;

    accessTokenRequest = requestJson(
        "https://oauth2.googleapis.com/token",
        {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: process.env.GMAIL_OAUTH_CLIENT_ID,
                client_secret: process.env.GMAIL_OAUTH_CLIENT_SECRET,
                refresh_token: process.env.GMAIL_OAUTH_REFRESH_TOKEN,
                grant_type: "refresh_token",
            }),
        },
        "Google OAuth"
    ).then((result) => {
        if (!result.access_token) {
            throw new Error("Google OAuth did not return an access token.");
        }
        accessToken = result.access_token;
        accessTokenExpiresAt = Date.now() + (Number(result.expires_in) || 3600) * 1000;
        return accessToken;
    }).finally(() => {
        accessTokenRequest = null;
    });

    return accessTokenRequest;
}

async function verifyGmailApi() {
    await getAccessToken();
    return true;
}

function encodedHeader(value) {
    return `=?UTF-8?B?${Buffer.from(String(value), "utf8").toString("base64")}?=`;
}

function encodedMimeBody(value) {
    return Buffer.from(String(value ?? ""), "utf8")
        .toString("base64")
        .match(/.{1,76}/g)
        ?.join("\r\n") || "";
}

function buildRawMessage({ to, subject, text, html }) {
    const recipient = String(to || "").trim();
    const sender = String(process.env.MAIL_USER || "").trim();
    const senderName = String(process.env.MAIL_FROM_NAME || "SmartWork Planner")
        .replace(/[\r\n]/g, " ")
        .trim();

    if (!isValidEmail(recipient)) {
        throw new Error("The reminder recipient has an invalid email address.");
    }
    if (!isValidEmail(sender)) {
        throw new Error("MAIL_USER must be a valid email address.");
    }

    const boundary = `smartwork_${crypto.randomBytes(16).toString("hex")}`;
    const mime = [
        `To: ${recipient}`,
        `From: ${encodedHeader(senderName)} <${sender}>`,
        `Subject: ${encodedHeader(String(subject || "SmartWork notification").replace(/[\r\n]/g, " "))}`,
        "MIME-Version: 1.0",
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        encodedMimeBody(text),
        `--${boundary}`,
        "Content-Type: text/html; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        encodedMimeBody(html),
        `--${boundary}--`,
        "",
    ].join("\r\n");

    return Buffer.from(mime, "utf8").toString("base64url");
}

async function sendGmailApiMessage(message) {
    const raw = buildRawMessage(message);
    const recipient = String(message.to).trim();

    for (let attempt = 0; attempt < 2; attempt++) {
        const token = await getAccessToken();
        try {
            const result = await requestJson(
                "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${token}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ raw }),
                },
                "Gmail API"
            );
            if (!result.id) {
                throw new Error("Gmail API accepted no message ID.");
            }
            return { accepted: [recipient], messageId: result.id };
        } catch (error) {
            if (error.responseCode !== 401 || attempt > 0) throw error;
            accessToken = null;
            accessTokenExpiresAt = 0;
        }
    }

    throw new Error("Gmail API authorization failed after refreshing the access token.");
}

function isLoginError(e) {
    return (
        e?.code === "EAUTH" ||
        e?.code === "invalid_grant" ||
        e?.code === "invalid_client" ||
        e?.code === "unauthorized_client" ||
        e?.responseCode === 401 ||
        e?.responseCode === 403 ||
        e?.responseCode === 454 ||
        e?.responseCode === 535 ||
        /invalid login|username and password|too many login/i.test(e?.message || "")
    );
}

// Rejects empty, malformed, and obvious placeholder addresses
function isValidEmail(value) {
    const email = String(value ?? "").trim();
    if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i.test(email)) return false;
    if (/^your[_-]?inbox@|^example@|@example\.(com|org|net)$|^test@test\./i.test(email)) return false;
    return true;
}

// Task titles come from users, so never put them into HTML unescaped
function esc(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function timePart(d) {
    // Tasks saved without a time sit at midnight: don't print "12:00 AM" for them
    if (d.getHours() === 0 && d.getMinutes() === 0) return "";
    return " at " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function whenText(deadline) {
    const d = new Date(deadline);
    if (isNaN(d)) return "due soon";

    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);

    if (d.toDateString() === now.toDateString()) return "due today" + timePart(d);
    if (d.toDateString() === tomorrow.toDateString()) return "due tomorrow" + timePart(d);

    return "due " + d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) + timePart(d);
}

function buildEmail(name, tasks) {
    const items = tasks
        .map(t => `<li><strong>${esc(t.title)}</strong> &ndash; ${esc(whenText(t.deadline))}</li>`)
        .join("");

    const text =
        `Hi ${name || "there"},\n\nThese tasks are almost due:\n\n` +
        tasks.map(t => `- ${t.title} (${whenText(t.deadline)})`).join("\n") +
        `\n\nOpen SmartWork to plan your day.`;

    const html = `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#1f2d26">
            <h2 style="color:#2d5a3d;margin-bottom:4px">Tasks almost due</h2>
            <p>Hi ${esc(name || "there")}, these tasks need your attention:</p>
            <ul style="line-height:1.7">${items}</ul>
            <p style="color:#6b7a72;font-size:13px">Open SmartWork to plan your day.</p>
        </div>`;

    return { text, html };
}

/* ----------------------------------------------------------
   Test email: sends to the email saved for the given user.
   Use this in your test route instead of a hardcoded address.
---------------------------------------------------------- */
async function sendTestEmail(uid) {
    const mail = getMailer();
    if (!mail) {
        throw new Error(
            "Mail is not configured. Set MAIL_USER and the three GMAIL_OAUTH_* values in the service environment."
        );
    }

    const rows = await Query(
        `SELECT name, ${USER_EMAIL} AS email FROM users WHERE uid = ?`,
        [uid]
    );
    const user = rows[0];

    if (!user || !isValidEmail(user.email)) {
        throw new Error("This user has no valid email on file.");
    }

    await mail.sendMail({
        to: user.email.trim(),
        subject: "SmartWork test email",
        text: `Hi ${user.name || "there"}, your SmartWork email setup works.`
    });

    return user.email.trim();
}

async function sendTaskAssignedEmail(uid, task) {
    const mail = getMailer();
    if (!mail) return { sent: false, reason: "mail-not-configured" };

    const rows = await Query(
        `SELECT name, ${USER_EMAIL} AS email FROM users WHERE uid = ? LIMIT 1`,
        [uid]
    );
    const user = rows[0];

    if (!user || !isValidEmail(user.email)) {
        return { sent: false, reason: "invalid-recipient" };
    }

    const deadline = task.deadline
        ? `Deadline: ${whenText(task.deadline)}`
        : "No deadline was set.";
    const subjectName = task.subject ? ` (${task.subject})` : "";
    const subject = `New task assigned: ${task.title}`;
    const text =
        `Hi ${user.name || "there"},\n\n` +
        `A new task has been assigned to you: ${task.title}${subjectName}\n` +
        `${deadline}\n\nOpen SmartWork to view and update the task.`;
    const html = `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#1f2d26">
            <h2 style="color:#2d5a3d">New task assigned</h2>
            <p>Hi ${esc(user.name || "there")}, a new task has been assigned to you:</p>
            <p><strong>${esc(task.title)}</strong>${esc(subjectName)}</p>
            <p>${esc(deadline)}</p>
            <p style="color:#6b7a72;font-size:13px">Open SmartWork to view and update the task.</p>
        </div>`;

    const info = await mail.sendMail({ to: user.email.trim(), subject, text, html });
    if (info.accepted && info.accepted.length === 0) {
        return { sent: false, reason: "recipient-not-accepted" };
    }
    return { sent: true, email: user.email.trim() };
}

async function sendDeadlineReminders() {
    const mail = getMailer();
    if (!mail) return { sent: 0, skipped: true };

    // Gmail rejected authorization recently: wait before trying again.
    if (Date.now() < pausedUntil) return { sent: 0, paused: true };

    if (running) return { sent: 0, busy: true };
    running = true;

    try {
        if (!reminderColumnsReady) {
            reminderColumnsReady = ensureReminderColumns().catch((error) => {
                reminderColumnsReady = null;
                throw error;
            });
        }
        await reminderColumnsReady;

        // Open tasks due today or within the next WINDOW_HOURS hours
        // that have not been emailed for their current deadline
        const rows = await Query(`
            SELECT t.${TASK_ID} AS task_id, t.title, t.deadline,
                   u.uid, u.name, u.${USER_EMAIL} AS email
            FROM tasks t
            JOIN users u ON u.uid = t.uid
            WHERE COALESCE(t.status, '') <> 'completed'
              AND t.deadline IS NOT NULL
              AND (t.reminded_deadline IS NULL OR t.reminded_deadline <> t.deadline)
              AND u.${USER_EMAIL} IS NOT NULL AND u.${USER_EMAIL} <> ''
              AND DATE(t.deadline) >= CURDATE()
              AND t.deadline <= DATE_ADD(NOW(), INTERVAL ? HOUR)
            ORDER BY t.deadline ASC
        `, [WINDOW_HOURS]);

        if (rows.length === 0 && Date.now() - lastNoTasksLoggedAt >= 60 * 60 * 1000) {
            lastNoTasksLoggedAt = Date.now();
            console.log(
                `Deadline mailer: no eligible tasks found; reminders require an open task due within ${WINDOW_HOURS} hours that has not already been emailed.`
            );
        }

        // One email per user, listing all of their tasks
        const byUser = new Map();
        for (const r of rows) {
            if (!byUser.has(r.uid)) byUser.set(r.uid, { uid: r.uid, name: r.name, email: r.email, tasks: [] });
            byUser.get(r.uid).tasks.push(r);
        }

        let sent = 0;
        const now = Date.now();

        for (const [, u] of byUser) {
            if ((retryAfter.get(u.uid) || 0) > now) continue;   // failed recently, wait

            // Skip placeholder / malformed addresses (they only bounce later)
            if (!isValidEmail(u.email)) {
                if (!warnedBadEmail.has(u.uid)) {
                    warnedBadEmail.add(u.uid);
                    console.error(`Deadline mailer: user ${u.uid} has an invalid email ("${u.email}"). Fix it in the users table. Skipping.`);
                }
                continue;
            }

            let emailWentOut = false;

            try {
                const { text, html } = buildEmail(u.name, u.tasks);

                const info = await mail.sendMail({
                    to: String(u.email).trim(),
                    subject: u.tasks.length === 1
                        ? `Reminder: "${u.tasks[0].title}" is almost due`
                        : `Reminder: ${u.tasks.length} tasks are almost due`,
                    text,
                    html
                });

                if (!info.accepted || info.accepted.length === 0) {
                    throw new Error("Gmail did not accept the recipient address");
                }
                emailWentOut = true;

                // Mark as sent only after the email went out
                for (const t of u.tasks) {
                    await Query(
                        `UPDATE tasks SET reminder_sent_at = NOW(), reminded_deadline = deadline WHERE ${TASK_ID} = ?`,
                        [t.task_id]
                    );
                }
                retryAfter.delete(u.uid);
                sent++;

            } catch (e) {
                if (!emailWentOut && isLoginError(e)) {
                    // Wrong/blocked login affects everyone: stop now and pause
                    pausedUntil = Date.now() + LOGIN_PAUSE_MS;
                    console.error(
                        "Deadline mailer: Gmail API rejected authorization. Sending is paused for 30 minutes.\n" +
                        "  Reason: " + String(e.message).split("\n")[0] + "\n" +
                        "  Check Gmail OAuth credentials, the gmail.send scope, and MAIL_USER in the service environment."
                    );
                    break;
                }

                // If the email was sent but saving "sent" failed, back off so the
                // same email is not re-sent every minute
                retryAfter.set(u.uid, Date.now() + USER_RETRY_MS);

                if (emailWentOut) {
                    console.error(`Deadline mailer: email to ${u.email} was sent, but marking tasks as sent failed:`, e.message);
                } else {
                    console.error(`Deadline mailer: could not email ${u.email} (will retry in 15 min):`, e.message);
                }
            }
        }

        if (sent) console.log(`Deadline mailer: ${sent} email(s) sent.`);
        lastLoggedError = "";
        return { sent };

    } finally {
        running = false;
    }
}

function runCheck() {
    sendDeadlineReminders().catch(e => {
        // Print a repeating error only once, not every minute
        if (e.message !== lastLoggedError) {
            console.error("Deadline mailer error:", e.message);
            lastLoggedError = e.message;
        }
    });
}

function startDeadlineMailer() {
    const mail = getMailer();
    if (!mail) {
        console.log(
            "Deadline mailer: off (set MAIL_USER plus MAIL_APP_PASSWORD, or Gmail OAuth credentials, in the service environment)."
        );
        return;
    }

    mail.verify().then(() => {
        console.log("Deadline mailer: Gmail sending credentials verified.");
    }).catch((error) => {
        if (isLoginError(error)) {
            pausedUntil = Date.now() + LOGIN_PAUSE_MS;
            console.error(
                "Deadline mailer: Gmail API authorization failed. Check the OAuth credentials, gmail.send scope, and that MAIL_USER matches the authorized Gmail account."
            );
            return;
        }

        console.error(
            "Deadline mailer: Gmail API OAuth verification failed:",
            error.code || error.message
        );
    });

    const schedule = process.env.MAIL_CRON || "* * * * *";

    if (!cron.validate(schedule)) {
        console.error(`Deadline mailer: MAIL_CRON "${schedule}" is not a valid cron expression. Mailer not started.`);
        return;
    }

    cron.schedule(schedule, runCheck);

    console.log(`Deadline mailer: on (schedule "${schedule}", window ${WINDOW_HOURS}h).`);

    if (String(process.env.MAIL_RUN_ON_START).toLowerCase() !== "false") runCheck();
}

module.exports = {
    startDeadlineMailer,
    sendDeadlineReminders,
    sendTestEmail,
    sendTaskAssignedEmail,
    verifyGmailApi,
    sendGmailApiMessage,
};