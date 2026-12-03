/* Gmail API test. Pass an email address to send one test message. */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });

const {
    verifyGmailApi,
    sendGmailApiMessage,
} = require("./services/deadline-mailer");

const mailUser = String(process.env.MAIL_USER || "").trim();
const hasOAuth = Boolean(
    process.env.GMAIL_OAUTH_CLIENT_ID &&
    process.env.GMAIL_OAUTH_CLIENT_SECRET &&
    process.env.GMAIL_OAUTH_REFRESH_TOKEN
);
const hasAppPassword = Boolean(process.env.MAIL_APP_PASSWORD);

if (!mailUser || (!hasOAuth && !hasAppPassword)) {
    console.error(
        "Missing mail configuration. Set MAIL_USER plus either MAIL_APP_PASSWORD or all three GMAIL_OAUTH_* variables."
    );
    process.exit(1);
}

(async () => {
    let smtpTransporter = null;
    try {
        if (hasOAuth) {
            await verifyGmailApi();
            console.log("Gmail API OAuth token refresh succeeded.");
        } else {
            const nodemailer = require("nodemailer");
            smtpTransporter = nodemailer.createTransport({
                service: "gmail",
                auth: {
                    user: mailUser,
                    pass: String(process.env.MAIL_APP_PASSWORD).replace(/\s+/g, ""),
                },
            });
            await smtpTransporter.verify();
            console.log("Gmail SMTP login succeeded.");
        }

        const to = process.argv[2];
        if (to) {
            if (hasOAuth) {
                await sendGmailApiMessage({
                    to,
                    subject: "SmartWork test email",
                    text: "If you can read this, your SmartWork Gmail API setup works.",
                    html: "<p>If you can read this, your SmartWork Gmail API setup works.</p>",
                });
                console.log("Gmail API accepted the test email.");
            } else {
                await smtpTransporter.sendMail({
                    from: `"${process.env.MAIL_FROM_NAME || "SmartWork Planner"}" <${mailUser}>`,
                    to,
                    subject: "SmartWork test email",
                    text: "If you can read this, your SmartWork Gmail SMTP setup works.",
                    html: "<p>If you can read this, your SmartWork Gmail SMTP setup works.</p>",
                });
                console.log("Gmail SMTP accepted the test email.");
            }
        }
    } catch (error) {
        console.error("Gmail test failed:", error.code || error.message);
        process.exitCode = 1;
    } finally {
        if (smtpTransporter) smtpTransporter.close();
    }
})();
