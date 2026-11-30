/* Gmail API test. Pass an email address to send one test message. */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });

const {
    verifyGmailApi,
    sendGmailApiMessage,
} = require("./services/deadline-mailer");

const requiredVariables = [
    "MAIL_USER",
    "GMAIL_OAUTH_CLIENT_ID",
    "GMAIL_OAUTH_CLIENT_SECRET",
    "GMAIL_OAUTH_REFRESH_TOKEN",
];
const missingVariables = requiredVariables.filter((name) => !process.env[name]);

if (missingVariables.length) {
    console.error("Missing required environment variables:", missingVariables.join(", "));
    process.exit(1);
}

(async () => {
    try {
        await verifyGmailApi();
        console.log("Gmail API OAuth token refresh succeeded.");

        const to = process.argv[2];
        if (to) {
            await sendGmailApiMessage({
                to,
                subject: "SmartWork test email",
                text: "If you can read this, your SmartWork Gmail API setup works.",
                html: "<p>If you can read this, your SmartWork Gmail API setup works.</p>",
            });
            console.log("Gmail API accepted the test email.");
        }
    } catch (error) {
        console.error("Gmail API test failed:", error.code || error.message);
        process.exitCode = 1;
    }
})();
