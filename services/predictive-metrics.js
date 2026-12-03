const crypto = require("crypto");
const E = require("./predict-engine");
const { calculateBurnoutRisk } = require("./burnout-risk");

async function refreshDailyMetrics(uid, connection) {
    if (!uid || !connection) {
        throw new Error("A user ID and database connection are required to refresh daily metrics.");
    }

    try {
        return await refreshDailyMetricsImpl(uid, connection);
    } catch (err) {
        // Predictive metrics are optional. A schema/version mismatch must not
        // block dashboard reads or roll back a task, mood, or session update.
        console.error("Daily metrics refresh skipped:", err.message);
        return {
            burnoutRisk: "LOW",
            forecast: null,
            week: { percent: 0 },
            overdueCount: 0,
            stress: null
        };
    }
}

async function refreshDailyMetricsImpl(uid, connection) {

    const [moods] = await connection.execute(`
        SELECT DATEDIFF(CURDATE(), DATE(created_at)) AS ago,
               AVG(stress_level) AS stress
        FROM mood_entries
        WHERE uid = ?
          AND created_at >= DATE_SUB(CURDATE(), INTERVAL 13 DAY)
        GROUP BY DATE(created_at)
        ORDER BY ago DESC
    `, [uid]);

    const points = moods.map(row => ({
        x: -Number(row.ago),
        y: Number(row.stress)
    }));
    const recentStress = moods
        .filter(row => Number(row.ago) <= 6)
        .map(row => Number(row.stress));
    const averageRecentStress = recentStress.length ? E.mean(recentStress) : null;
    const forecast = E.forecastStress(points, 3);
    const forecastAverage = forecast
        ? E.mean(forecast.predicted.map(point => point.value))
        : null;
    const stress = averageRecentStress === null
        ? forecastAverage
        : forecastAverage === null
            ? averageRecentStress
            : Math.max(averageRecentStress, forecastAverage);

    const [openTasks] = await connection.execute(`
        SELECT deadline,
               COALESCE(estimated_hours, weight, 3) AS effort
        FROM tasks
        WHERE uid = ?
          AND COALESCE(LOWER(status), '') NOT IN ('completed', 'done', 'cancelled')
    `, [uid]);
    const [overdueRows] = await connection.execute(`
        SELECT COUNT(*) AS count
        FROM tasks
        WHERE uid = ?
          AND COALESCE(LOWER(status), '') NOT IN ('completed', 'done', 'cancelled')
          AND deadline IS NOT NULL
          AND (
              DATE(deadline) < CURDATE()
              OR (TIME(deadline) <> '00:00:00' AND deadline < NOW())
          )
    `, [uid]);

    const week = E.weekLoad(openTasks, stress);
    const overdueCount = Number(overdueRows[0]?.count || 0);
    const burnoutRisk = calculateBurnoutRisk({
        stress,
        overdueCount,
        workloadPercent: week.percent
    });

    const [taskCounts] = await connection.execute(`
        SELECT
            COALESCE(SUM(
                CASE WHEN status = 'completed'
                       AND completed_at IS NOT NULL
                       AND DATE(completed_at) = CURDATE()
                     THEN 1 ELSE 0 END
            ), 0) AS tasks_completed,
            COALESCE(SUM(
                CASE WHEN COALESCE(LOWER(status), '') NOT IN ('completed', 'done', 'cancelled')
                     THEN 1 ELSE 0 END
            ), 0) AS tasks_pending
        FROM tasks
        WHERE uid = ?
    `, [uid]);
    const [studyRows] = await connection.execute(`
        SELECT COALESCE(SUM(duration_minutes), 0) AS minutes_studied
        FROM study_sessions
        WHERE uid = ?
          AND session_date = CURDATE()
          AND ended_at IS NOT NULL
    `, [uid]);

    await connection.execute(`
        INSERT INTO metrics
            (id, uid, day, tasks_completed, tasks_pending, minutes_studied, burnout_risk)
        VALUES (?, ?, CURDATE(), ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
            tasks_completed = VALUES(tasks_completed),
            tasks_pending = VALUES(tasks_pending),
            minutes_studied = VALUES(minutes_studied),
            burnout_risk = VALUES(burnout_risk)
    `, [
        crypto.randomUUID(),
        uid,
        Number(taskCounts[0]?.tasks_completed || 0),
        Number(taskCounts[0]?.tasks_pending || 0),
        Number(studyRows[0]?.minutes_studied || 0),
        burnoutRisk
    ]);

    return {
        burnoutRisk,
        forecast,
        week,
        overdueCount,
        stress
    };
}

module.exports = { refreshDailyMetrics };
