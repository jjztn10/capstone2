const express = require("express");
const crypto = require("crypto");
const multer = require("multer");
const { Query } = require("../database/db-helper");
const {
  awardTaskCompletion,
  completeTaskInTransaction,
  isCompletedStatus,
  withTransaction,
} = require("../services/activity-rewards");
const { refreshDailyMetrics } = require("../services/predictive-metrics");
const { sendTaskAssignedEmail } = require("../services/deadline-mailer");
const { extractTaskDrafts } = require("../services/task-extractor");

const router = express.Router();
router.use(express.json()); // harmless if already applied upstream

const h = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------
   PRIORITY: priority_score is numeric, so High/Medium/Low are derived.
   ADJUST to match the scale your app uses.
------------------------------------------ */
const HIGH_MIN = 7;
const MEDIUM_MIN = 4;
const SCORE_FOR = { High: 8, Medium: 5, Low: 2 };
const COURSES = [
  { value: "BSTM", label: "BSTM (Bachelor of Science in Tourism Management)" },
  { value: "BSE", label: "BSE (Bachelor of Secondary Education)" },
  { value: "BSIS", label: "BSIS (Bachelor of Science in Information Systems)" },
];
const COURSE_CODES = new Set(COURSES.map((course) => course.value));
const SECTIONS = [1, 2, 3];
const MAX_SOURCE_TEXT = 20000;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const ACCEPTED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const labelFor = (score) => {
  const s = Number(score) || 0;
  return s >= HIGH_MIN ? "High" : s >= MEDIUM_MIN ? "Medium" : "Low";
};

const httpError = (msg, status = 400) => {
  const err = new Error(msg);
  err.status = status;
  return err;
};

/* ------------------------------------------
   HELPERS
------------------------------------------ */
let statusCache = null;
async function getStatuses() {
  if (statusCache && statusCache.length) return statusCache;
  const rows = await Query(
    `SELECT COLUMN_TYPE AS column_type
       FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'tasks'
        AND COLUMN_NAME = 'status'`
  );
  const type = String((rows[0] && rows[0].column_type) || "");
  statusCache = [...type.matchAll(/'((?:[^']|'')*)'/g)].map((m) =>
    m[1].replace(/''/g, "'")
  );
  return statusCache;
}

// Columns this route fills on INSERT
const FILLED = new Set([
  "id", "uid", "title", "description", "subject", "deadline",
  "estimated_hours", "weight", "priority_score", "status",
  "created_at", "updated_at",
]);

// Find NOT NULL columns without a default that the INSERT does not fill,
// so a schema mismatch gives a clear message instead of a vague DB error.
let missingCache = null;
async function assertInsertable() {
  if (missingCache === null) {
    const rows = await Query(
      `SELECT COLUMN_NAME AS col
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'tasks'
          AND IS_NULLABLE = 'NO'
          AND COLUMN_DEFAULT IS NULL
          AND EXTRA NOT LIKE '%auto_increment%'
          AND EXTRA NOT LIKE '%GENERATED%'`
    );
    missingCache = rows.map((r) => r.col).filter((c) => !FILLED.has(c));
  }
  if (missingCache.length) {
    throw httpError(
      "The tasks table has required column(s) this form does not fill: " +
        missingCache.join(", ") +
        ". Add them to the INSERT in routes/admintasks.js or give them a default in MySQL.",
      500
    );
  }
}

// "2026-11-20T14:30" -> "2026-11-20 14:30:00"; empty -> null
function parseDeadline(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) throw httpError("Invalid deadline.");
  const [, year, month, day, hour = "00", minute = "00", second = "00"] = m;
  const validDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    Number(month) < 1 ||
    Number(month) > 12 ||
    validDate.getUTCFullYear() !== Number(year) ||
    validDate.getUTCMonth() !== Number(month) - 1 ||
    validDate.getUTCDate() !== Number(day) ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59
  ) {
    throw httpError("Invalid deadline.");
  }
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

function parseNumber(v, label, fallback) {
  if (v === undefined || v === null || String(v).trim() === "") {
    if (fallback !== undefined) return fallback;
    throw httpError(label + " is required.");
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 999) {
    throw httpError(label + " must be a number between 0 and 999.");
  }
  return n;
}

async function assertUserExists(uid) {
  const rows = await Query("SELECT uid FROM users WHERE uid = ? LIMIT 1", [uid]);
  if (!rows.length) throw httpError("The selected user does not exist.");
}

const uploadTaskMaterial = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 2, fieldSize: MAX_SOURCE_TEXT },
  fileFilter(req, file, callback) {
    if (!ACCEPTED_MIME_TYPES.has(file.mimetype)) {
      const error = new Error("Upload a PDF, JPEG, PNG, or WebP file.");
      error.status = 415;
      return callback(error);
    }
    callback(null, true);
  },
}).single("material");

function handleTaskUpload(req, res, next) {
  uploadTaskMaterial(req, res, (error) => {
    if (!error) return next();
    const status = error.code === "LIMIT_FILE_SIZE" ? 413 : error.status || 400;
    res.status(status).json({
      error: error.code === "LIMIT_FILE_SIZE"
        ? "The file must be 8 MB or smaller."
        : error.message,
    });
  });
}

const extractionRequests = new Map();
function extractionRateLimited(adminId) {
  const now = Date.now();
  const recent = (extractionRequests.get(adminId) || []).filter((time) => now - time < 60000);
  recent.push(now);
  extractionRequests.set(adminId, recent);
  return recent.length > 5;
}

/* ------------------------------------------
   GET /meta
------------------------------------------ */
router.get(
  "/meta",
  h(async (req, res) => {
    const [statuses, users] = await Promise.all([
      getStatuses(),
      Query(
        "SELECT uid, name, email, course, section FROM users ORDER BY name IS NULL, name, email LIMIT 1000"
      ),
    ]);
    res.json({ statuses, users, courses: COURSES, sections: SECTIONS });
  })
);

/* ------------------------------------------
   GET /
------------------------------------------ */
router.get(
  "/",
  h(async (req, res) => {
    const rows = await Query(`
      SELECT t.id, t.uid, t.title, t.description, t.subject,
             DATE_FORMAT(t.deadline, '%Y-%m-%dT%H:%i') AS deadline,
             t.estimated_hours, t.weight, t.priority_score,
             CASE WHEN t.priority_score >= ${HIGH_MIN} THEN 'High'
                  WHEN t.priority_score >= ${MEDIUM_MIN} THEN 'Medium'
                  ELSE 'Low' END AS priority,
             t.status,
             u.name AS user_name, u.email AS user_email
      FROM tasks t
      LEFT JOIN users u ON u.uid = t.uid
      ORDER BY t.created_at DESC
      LIMIT 500`);
    res.json(rows);
  })
);

/* ------------------------------------------
   POST /extract
------------------------------------------ */
router.post(
  "/extract",
  handleTaskUpload,
  h(async (req, res) => {
    if (req.body?.consent !== "yes") {
      throw httpError("Confirm that you want to send this material to Google Gemini.");
    }
    const text = String(req.body?.text || "").trim();
    if (text.length > MAX_SOURCE_TEXT) {
      return res.status(413).json({ error: "Pasted text must be 20,000 characters or fewer." });
    }
    if (!text && !req.file) {
      throw httpError("Paste announcement text or choose a PDF/image.");
    }
    const adminId = String(req.session?.userId || req.session?.user?.id || "admin");
    if (extractionRateLimited(adminId)) {
      return res.status(429).json({ error: "Too many extraction requests. Please wait a minute." });
    }

    try {
      const tasks = await extractTaskDrafts({ text, file: req.file || null });
      res.set("Cache-Control", "no-store");
      res.json({ tasks });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error("Admin task extraction failed:", error.message);
      res.status(status).json({
        error: status === 500 ? "Task extraction failed. Please try again." : error.message,
      });
    }
  })
);

/* ------------------------------------------
   POST /
------------------------------------------ */
router.post(
  "/",
  h(async (req, res) => {
    const b = req.body || {};
    const title = String(b.title || "").trim();
    const uid = String(b.uid || "").trim();
    const description = String(b.description || "").trim() || null;
    const subject = String(b.subject || "").trim() || null;

    if (!title) throw httpError("Task title is required.");
    if (title.length > 255) throw httpError("Title is too long (max 255).");
    if (subject && subject.length > 120) {
      throw httpError("Subject is too long (max 120).");
    }
    if (!uid) throw httpError("Please choose who the task is assigned to.");
    await assertUserExists(uid);
    await assertInsertable();

    const statuses = await getStatuses();
    const status = String(b.status || "").trim() || statuses[0];
    if (!status || (statuses.length && !statuses.includes(status))) {
      throw httpError("Invalid status.");
    }

    const priority = SCORE_FOR[b.priority] !== undefined ? b.priority : "Medium";
    const deadline = parseDeadline(b.deadline);
    const hours = parseNumber(b.estimated_hours, "Estimated hours", 1);
    const weight = parseNumber(b.weight, "Weight", 1);

    const id = crypto.randomUUID();
    const inserted = await withTransaction(async (connection) => {
      const shouldComplete = isCompletedStatus(status);
      const initialStatus = shouldComplete
        ? statuses.find((candidate) => !isCompletedStatus(candidate))
        : status;
      if (!initialStatus) {
        throw httpError("A task cannot be completed because no open task status is available.", 500);
      }

      await connection.execute(
        `INSERT INTO tasks
           (id, uid, title, description, subject, deadline,
            estimated_hours, weight, priority_score, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
        [id, uid, title, description, subject, deadline, hours, weight, SCORE_FOR[priority], initialStatus]
      );
      const completion = shouldComplete
        ? await completeTaskInTransaction(connection, uid, id)
        : null;
      const metrics = await refreshDailyMetrics(uid, connection);
      return { completion, metrics };
    });
    let emailStatus = { sent: false, reason: "mail-not-configured" };
    try {
      emailStatus = await sendTaskAssignedEmail(uid, {
        title,
        subject,
        deadline,
      });
    } catch (emailError) {
      console.error("Could not send task assignment email:", emailError.message);
      emailStatus = { sent: false, reason: "send-failed" };
    }
    res.status(201).json({
      id,
      title,
      points_awarded: inserted.completion?.pointsAwarded || 0,
      burnout_risk: inserted.metrics.burnoutRisk,
      email_sent: emailStatus.sent,
    });
  })
);

/* ------------------------------------------
   POST /group
   Creates each task for every user in one course/section.
------------------------------------------ */
router.post(
  "/group",
  h(async (req, res) => {
    const body = req.body || {};
    const defaultCourse = String(body.course || "").trim();
    const defaultSection = body.section === undefined || body.section === ""
      ? null
      : Number(body.section);

    if (!Array.isArray(body.tasks) || body.tasks.length < 1 || body.tasks.length > 30) {
      throw httpError("Select between 1 and 30 tasks to assign.");
    }

    const statuses = await getStatuses();
    const status = statuses.find((value) => value.toLowerCase() === "pending") ||
      statuses.find((value) => !isCompletedStatus(value));
    if (!status) throw httpError("No open task status is available.", 500);

    const tasks = body.tasks.map((task) => {
      if (!task || typeof task !== "object" || Array.isArray(task)) {
        throw httpError("Each task must be an object with task details.");
      }
      const title = String(task?.title || "").trim();
      const subject = String(task?.subject || "").trim() || null;
      const description = String(task?.description || "").trim() || null;
      const course = String(task.course || defaultCourse).trim();
      const sectionValue = task.section === undefined || task.section === ""
        ? defaultSection
        : Number(task.section);
      if (!title) throw httpError("Each task needs a title.");
      if (title.length > 255) throw httpError("Task titles must be 255 characters or fewer.");
      if (subject && subject.length > 120) throw httpError("Subjects must be 120 characters or fewer.");
      if (!COURSE_CODES.has(course)) throw httpError("Choose a valid course for every task.");
      if (!SECTIONS.includes(sectionValue)) throw httpError("Choose a section from 1 to 3 for every task.");
      const priority = SCORE_FOR[task.priority] !== undefined ? task.priority : "Medium";
      const hasAiEffort = task.effort !== undefined;
      const estimatedHours = parseNumber(
        hasAiEffort ? task.effort : task.estimated_hours,
        "Estimated hours",
        1
      );
      if (hasAiEffort && (!Number.isInteger(estimatedHours) || estimatedHours < 1 || estimatedHours > 5)) {
        throw httpError("AI task effort must be a whole number from 1 to 5.");
      }
      return {
        title,
        subject,
        description,
        course,
        section: sectionValue,
        deadline: parseDeadline(task.deadline),
        estimatedHours,
        weight: parseNumber(task.weight, "Weight", 1),
        priority,
      };
    });

    const recipientsByCohort = new Map();
    for (const task of tasks) {
      const key = `${task.course}:${task.section}`;
      if (recipientsByCohort.has(key)) continue;
      const recipients = await Query(
        "SELECT uid FROM users WHERE course = ? AND section = ? ORDER BY uid",
        [task.course, task.section]
      );
      if (!recipients.length) {
        throw httpError(`No students are assigned to ${task.course}, Section ${task.section}. Update their course and section in User Management first.`, 404);
      }
      recipientsByCohort.set(key, recipients);
    }

    await assertInsertable();
    const inserted = await withTransaction(async (connection) => {
      let created = 0;
      const assignedUsers = new Map();
      for (const task of tasks) {
        const key = `${task.course}:${task.section}`;
        for (const recipient of recipientsByCohort.get(key)) {
          await connection.execute(
            `INSERT INTO tasks
               (id, uid, title, description, subject, deadline,
                estimated_hours, weight, priority_score, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
            [
              crypto.randomUUID(),
              recipient.uid,
              task.title,
              task.description,
              task.subject,
              task.deadline,
              task.estimatedHours,
              task.weight,
              SCORE_FOR[task.priority],
              status,
            ]
          );
          assignedUsers.set(String(recipient.uid), recipient);
          created += 1;
        }
      }
      for (const recipient of assignedUsers.values()) {
        await refreshDailyMetrics(String(recipient.uid), connection);
      }
      return { created, assignedUsers };
    });

    for (const task of tasks) {
      const key = `${task.course}:${task.section}`;
      for (const recipient of recipientsByCohort.get(key)) {
        try {
          await sendTaskAssignedEmail(recipient.uid, {
            title: task.title,
            subject: task.subject,
            deadline: task.deadline,
          });
        } catch (emailError) {
          console.error("Could not send admin task assignment email:", emailError.message);
        }
      }
    }

    res.status(201).json({
      success: true,
      task_count: inserted.created,
      selected_task_count: tasks.length,
      assigned_user_count: inserted.assignedUsers.size,
    });
  })
);

/* ------------------------------------------
   PUT /:id
------------------------------------------ */
router.put(
  "/:id",
  h(async (req, res) => {
    const b = req.body || {};
    const existing = await Query(
      "SELECT priority_score, status, uid FROM tasks WHERE id = ? LIMIT 1",
      [req.params.id]
    );
    if (!existing.length) return res.status(404).json({ error: "Task not found." });

    const sets = [];
    const vals = [];

    if (b.title !== undefined) {
      const title = String(b.title).trim();
      if (!title) throw httpError("Task title is required.");
      if (title.length > 255) throw httpError("Title is too long (max 255).");
      sets.push("title = ?");
      vals.push(title);
    }
    if (b.description !== undefined) {
      sets.push("description = ?");
      vals.push(String(b.description).trim() || null);
    }
    if (b.subject !== undefined) {
      const subject = String(b.subject).trim();
      if (subject.length > 120) throw httpError("Subject is too long (max 120).");
      sets.push("subject = ?");
      vals.push(subject || null);
    }
    if (b.uid !== undefined) {
      const uid = String(b.uid).trim();
      if (!uid) throw httpError("Please choose who the task is assigned to.");
      await assertUserExists(uid);
      sets.push("uid = ?");
      vals.push(uid);
    }
    if (b.deadline !== undefined) {
      sets.push("deadline = ?");
      vals.push(parseDeadline(b.deadline));
    }
    if (b.estimated_hours !== undefined) {
      sets.push("estimated_hours = ?");
      vals.push(parseNumber(b.estimated_hours, "Estimated hours", 1));
    }
    if (b.weight !== undefined) {
      sets.push("weight = ?");
      vals.push(parseNumber(b.weight, "Weight", 1));
    }
    let requestedStatus;
    if (b.status !== undefined) {
      requestedStatus = String(b.status).trim();
      const statuses = await getStatuses();
      if (!requestedStatus || (statuses.length && !statuses.includes(requestedStatus))) {
        throw httpError("Invalid status.");
      }
    }
    // only overwrite the score when the label actually changed
    if (b.priority !== undefined && SCORE_FOR[b.priority] !== undefined) {
      if (labelFor(existing[0].priority_score) !== b.priority) {
        sets.push("priority_score = ?");
        vals.push(SCORE_FOR[b.priority]);
      }
    }

    if (!sets.length && requestedStatus === undefined) {
      return res.json({ success: true, unchanged: true });
    }

    const result = await withTransaction(async (connection) => {
      const [locked] = await connection.execute(
        "SELECT status, uid FROM tasks WHERE id = ? FOR UPDATE",
        [req.params.id]
      );
      if (!locked.length) return { found: false };

      const oldUid = String(locked[0].uid);
      const newUid = b.uid === undefined ? oldUid : String(b.uid).trim();
      const completing =
        requestedStatus !== undefined &&
        isCompletedStatus(requestedStatus) &&
        !isCompletedStatus(locked[0].status);
      const updateSets = [...sets];
      const updateVals = [...vals];

      if (requestedStatus !== undefined && !completing) {
        updateSets.push("status = ?");
        updateVals.push(requestedStatus);
      }

      if (
        requestedStatus !== undefined &&
        !isCompletedStatus(requestedStatus)
      ) {
        const [columns] = await connection.execute(`
          SELECT COUNT(*) AS count
          FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'tasks'
            AND COLUMN_NAME = 'completed_at'
        `);
        if (Number(columns[0]?.count || 0) > 0) {
          updateSets.push("completed_at = NULL");
        }
      }

      let completion = null;
      if (updateSets.length) {
        updateSets.push("updated_at = NOW()");
        await connection.execute(
          `UPDATE tasks SET ${updateSets.join(", ")} WHERE id = ?`,
          [...updateVals, req.params.id]
        );
      }

      if (completing) {
        completion = await completeTaskInTransaction(connection, newUid, req.params.id);
      }

      const oldMetrics = await refreshDailyMetrics(oldUid, connection);
      const newMetrics = newUid === oldUid
        ? oldMetrics
        : await refreshDailyMetrics(newUid, connection);
      return {
        found: true,
        completion,
        burnoutRisk: newMetrics.burnoutRisk,
      };
    });

    if (!result.found) return res.status(404).json({ error: "Task not found." });
    res.json({
      success: true,
      points_awarded: result.completion?.pointsAwarded || 0,
      study_streak: result.completion?.studyStreak,
      burnout_risk: result.burnoutRisk,
    });
  })
);

/* ------------------------------------------
   DELETE /:id
------------------------------------------ */
router.delete(
  "/:id",
  h(async (req, res) => {
    const result = await withTransaction(async (connection) => {
      const [rows] = await connection.execute(
        "SELECT uid FROM tasks WHERE id = ? FOR UPDATE",
        [req.params.id]
      );
      if (!rows.length) return { found: false };

      await connection.execute("DELETE FROM tasks WHERE id = ?", [req.params.id]);
      const metrics = await refreshDailyMetrics(String(rows[0].uid), connection);
      return { found: true, burnoutRisk: metrics.burnoutRisk };
    });
    if (!result.found) return res.status(404).json({ error: "Task not found." });
    res.json({ success: true, burnout_risk: result.burnoutRisk });
  })
);

module.exports = router;