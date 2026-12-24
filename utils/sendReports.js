import dotenv from "dotenv";
dotenv.config();

import nodemailer from "nodemailer";
import fs from "fs";
import path from "path";
import axios from "axios";

const WEBHOOK_URL = process.env.SLACK_WEBHOOK;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SLACK_CHANNEL_ID = process.env.SLACK_CHANNEL_ID;
const { REPORT_EMAIL_USER, REPORT_EMAIL_PASS, REPORT_EMAIL_TO } = process.env;

// Usage: node utils/sendReports.js [results.json] [--dry-run] [--to someone@x] [--email-only]
const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const EMAIL_ONLY = args.includes("--email-only");
const TO = args.includes("--to") ? args[args.indexOf("--to") + 1] : REPORT_EMAIL_TO;
const RESULTS = args.find((a) => a.endsWith(".json")) ?? "test-results/results.json";
// Gmail refuses messages over 25 MB, and attachments grow by a third in transit.
const MAX_ATTACHMENT = 17 * 1024 * 1024;

// Strip ANSI escape codes from Playwright error messages
function stripAnsi(str) {
  return str.replace(/\x1B\[[0-9;]*[mGKHF]/g, "").replace(/\x1B\[\d+m/g, "");
}

function cleanError(message) {
  if (!message) return "Unknown error";
  const lines = stripAnsi(message)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[0] || "Unknown error").substring(0, 300);
}

async function uploadScreenshotToSlack(screenshotPath, testName, errorMsg, testNumber) {
  if (!SLACK_BOT_TOKEN || !SLACK_CHANNEL_ID) return false;
  if (!fs.existsSync(screenshotPath)) return false;

  const fileBuffer = fs.readFileSync(screenshotPath);
  const filename = `${testName.replace(/[^a-z0-9]/gi, "_")}.png`;
  const authHeader = { Authorization: `Bearer ${SLACK_BOT_TOKEN}` };

  // Step 1: get an upload URL
  const urlRes = await axios.get("https://slack.com/api/files.getUploadURLExternal", {
    headers: authHeader,
    params: { filename, length: fileBuffer.length },
  });
  if (!urlRes.data.ok) {
    console.error(`❌ Could not get upload URL for "${testName}":`, urlRes.data.error);
    return false;
  }
  const { upload_url, file_id } = urlRes.data;

  // Step 2: upload the file binary
  await axios.post(upload_url, fileBuffer, {
    headers: { "Content-Type": "application/octet-stream" },
  });

  // Step 3: complete the upload and post to channel
  const completeRes = await axios.post(
    "https://slack.com/api/files.completeUploadExternal",
    {
      files: [{ id: file_id, title: `❌ Test Case ${testNumber}: ${testName}` }],
      channel_id: SLACK_CHANNEL_ID,
      initial_comment: `📸 *Test Case ${testNumber}* — ${testName}\n🔍 *Error:* ${errorMsg}`,
    },
    { headers: { ...authHeader, "Content-Type": "application/json" } }
  );

  if (!completeRes.data.ok) {
    console.error(`❌ Screenshot upload failed for "${testName}":`, completeRes.data.error);
    return false;
  }
  return true;
}

export async function sendReport() {
  console.log("📧 sendReport function started...");

  try {
    const resultsPath = path.resolve(RESULTS);
    const rawData = fs.readFileSync(resultsPath, "utf-8");
    const report = JSON.parse(rawData);

    let total = 0;
    let passed = 0;
    let failed = 0;
    let flaky = 0;
    let skipped = 0;
    let failedTests = [];
    let flakyTests = [];

    function parseSuites(suites) {
      suites.forEach((suite) => {
        if (suite.specs) {
          suite.specs.forEach((spec) => {
            spec.tests.forEach((test) => {
              const result = test.results[test.results.length - 1];
              total++;

              // test.status is Playwright's verdict across ALL attempts:
              //   expected   - passed (first try)
              //   flaky      - failed, then passed on retry
              //   skipped    - test.skip(...) - NOT a failure
              //   unexpected - failed on every attempt
              if (test.status === "expected") {
                passed++;
              } else if (test.status === "flaky") {
                flaky++;
                flakyTests.push(spec.title);
              } else if (test.status === "skipped") {
                skipped++;
              } else {
                failed++;
                const screenshot = result.attachments?.find(
                  (a) => a.name === "screenshot" && a.contentType === "image/png"
                );
                failedTests.push({
                  title: spec.title,
                  error: cleanError(result.error?.message),
                  screenshotPath: screenshot?.path || null,
                  testNumber: failed,
                });
              }
            });
          });
        }

        if (suite.suites) parseSuites(suite.suites);
      });
    }

    parseSuites(report.suites);

    const summary = `Total: ${total} | Passed: ${passed} | Flaky: ${flaky} | Failed: ${failed} | Skipped: ${skipped}`;
    const date = new Date(report.stats?.startTime ?? Date.now()).toLocaleString();
    const hours = ((report.stats?.duration ?? 0) / 3600000).toFixed(1);
    const list = (title, rows) => (rows.length ? `\n\n${title}\n${rows.map((r) => `- ${r}`).join("\n")}` : "");
    const emailText = `Automation execution completed.\n\nStarted: ${date}\nDuration: ${hours} h\n${summary}`
      + list("Failed:", failedTests.map((t) => `${t.title}\n    ${t.error}`))
      + list("Flaky (passed on retry):", flakyTests);

    // Slack treats & < > as markup, and cuts very long messages, so cap the lists.
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const slackList = (title, rows) => (rows.length
      ? `\n\n${title}\n${rows.slice(0, 30).map((r) => `• ${r}`).join("\n")}${rows.length > 30 ? `\n…and ${rows.length - 30} more (see the email report)` : ""}`
      : "");
    const slackMessage = {
      text: `🚀 *Playwright Automation Report*

📅 *Started:* ${date}  |  ⏱ ${hours} h

📊 *Summary:*
• Total: ${total}
• Passed: ${passed} ✅
• Flaky (passed on retry): ${flaky} ⚠️
• Failed: ${failed} ❌
• Skipped: ${skipped} ⏭`
        + slackList("❌ *Failed:*", failedTests.map((t) => `${esc(t.title)}\n    _${esc(t.error.slice(0, 150))}_`))
        + slackList("⚠️ *Flaky:*", flakyTests.map(esc)),
    };

    if (DRY_RUN) {
      console.log(`[dry run] nothing sent. Email to ${TO}:\n\n${emailText}\n\n[dry run] Slack:\n\n${slackMessage.text}`);
      return;
    }

    // Each channel is tried on its own: one failing must not stop the other.
    // ================= EMAIL =================
    try {
      if (!REPORT_EMAIL_USER || !REPORT_EMAIL_PASS || !TO) {
        throw new Error("REPORT_EMAIL_USER / REPORT_EMAIL_PASS / REPORT_EMAIL_TO missing in .env");
      }
      const reportPath = path.resolve("playwright-report/index.html");
      const size = fs.existsSync(reportPath) ? fs.statSync(reportPath).size : 0;
      const attach = size > 0 && size <= MAX_ATTACHMENT;
      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: { user: REPORT_EMAIL_USER, pass: REPORT_EMAIL_PASS },
      });
      const info = await transporter.sendMail({
        from: REPORT_EMAIL_USER,
        to: TO,
        subject: `Playwright Test Report: ${passed} passed, ${flaky} flaky, ${failed} failed`,
        text: emailText + (attach ? "" : "\n\n(The HTML report is missing or too large to attach.)"),
        attachments: attach ? [{ filename: "PlaywrightReport.html", path: reportPath }] : [],
      });
      console.log(`✅ Email accepted for ${info.accepted.join(", ")}`);
    } catch (error) {
      process.exitCode = 1;
      console.error("❌ Email not sent:", error.message);
    }

    if (EMAIL_ONLY) return;

    // ================= SLACK SUMMARY MESSAGE =================
    try {
      if (!WEBHOOK_URL) throw new Error("SLACK_WEBHOOK missing in .env");
      await axios.post(WEBHOOK_URL, slackMessage);
      console.log("✅ Slack message sent");
    } catch (error) {
      // "no_service" = the webhook was removed in Slack; a new one is needed.
      process.exitCode = 1;
      console.error("❌ Slack message not sent:", error.response?.data ?? error.message);
      return;
    }

    // ================= SCREENSHOT UPLOADS =================
    const screenshotsToUpload = failedTests.filter((t) => t.screenshotPath);

    if (screenshotsToUpload.length > 0) {
      if (SLACK_BOT_TOKEN && SLACK_CHANNEL_ID) {
        console.log(`📸 Uploading ${screenshotsToUpload.length} screenshot(s) to Slack...`);
        for (let i = 0; i < screenshotsToUpload.length; i++) {
          const test = screenshotsToUpload[i];
          const ok = await uploadScreenshotToSlack(test.screenshotPath, test.title, test.error, test.testNumber);
          if (ok) console.log(`✅ Screenshot uploaded: ${test.title}`);
        }
      } else {
        console.log(
          "ℹ️  Screenshots available but SLACK_BOT_TOKEN / SLACK_CHANNEL_ID not set in .env — skipping upload"
        );
      }
    }
  } catch (error) {
    process.exitCode = 1;
    console.error("❌ Error:", error.message);
  }
}

sendReport();
