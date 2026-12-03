const { pool } = require("../database/config/db");
const {
    TASK_COMPLETION_POINTS,
    nextStudyStreak,
    nextWeeklyPoints
} = require("./reward-rules");

async function withTransaction(work) {
    const connection = await pool.getConnection();

    try {
        await connection.beginTransaction();
        const result = await work(connection);
        await connection.commit();
        return result;
    } catch (err) {
        try {
            await connection.rollback();
        } catch (rollbackError) {
            console.error("Transaction rollback failed:", rollbackError.message);
        }
        throw err;
    } finally {
        connection.release();
    }
}

function isCompletedStatus(status) {
    return ["completed", "done"].includes(String(status || "").trim().toLowerCase());
}

async function awardTaskCompletion(connection, uid) {
    const [users] = await connection.execute(`
        SELECT study_streak,
               total_points,
               weekly_points,
               DATE_FORMAT(last_streak_date, '%Y-%m-%d') AS last_activity_day,
               DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today,
               DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL 1 DAY), '%Y-%m-%d') AS yesterday,
               YEARWEEK(last_streak_date, 1) AS last_activity_week,
               YEARWEEK(CURDATE(), 1) AS current_week
        FROM users
        WHERE uid = ?
        FOR UPDATE
    `, [uid]);

    const user = users[0];
    if (!user) throw new Error("Cannot award task points because the user record is missing.");

    const streak = nextStudyStreak(
        user.study_streak,
        user.last_activity_day,
        user.today,
        user.yesterday
    );
    const weeklyPoints = nextWeeklyPoints(
        user.weekly_points,
        user.last_activity_week,
        user.current_week,
        TASK_COMPLETION_POINTS
    );

    const [result] = await connection.execute(`
        UPDATE users
        SET total_points = COALESCE(total_points, 0) + ?,
            weekly_points = ?,
            study_streak = ?,
            last_streak_date = CURDATE()
        WHERE uid = ?
    `, [TASK_COMPLETION_POINTS, weeklyPoints, streak, uid]);

    if (result.affectedRows !== 1) {
        throw new Error("Task rewards could not be saved.");
    }

    return { pointsAwarded: TASK_COMPLETION_POINTS, studyStreak: streak };
}

async function completeTaskInTransaction(connection, uid, taskId) {
    const [tasks] = await connection.execute(`
        SELECT status
        FROM tasks
        WHERE id = ? AND uid = ?
        FOR UPDATE
    `, [taskId, uid]);

    if (!tasks.length) return { found: false, newlyCompleted: false };
    if (isCompletedStatus(tasks[0].status)) {
        return { found: true, newlyCompleted: false };
    }

    const [columns] = await connection.execute(`
        SELECT COUNT(*) AS count
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'tasks'
          AND COLUMN_NAME = 'completed_at'
    `);
    const stamp = Number(columns[0]?.count || 0) > 0
        ? ", completed_at = COALESCE(completed_at, NOW())"
        : "";

    const [result] = await connection.execute(`
        UPDATE tasks
        SET status = 'completed'${stamp}
        WHERE id = ? AND uid = ?
    `, [taskId, uid]);

    if (!result.affectedRows) {
        throw new Error("The task could not be marked complete.");
    }

    const reward = await awardTaskCompletion(connection, uid);
    return { found: true, newlyCompleted: true, ...reward };
}

module.exports = {
    TASK_COMPLETION_POINTS,
    awardTaskCompletion,
    completeTaskInTransaction,
    isCompletedStatus,
    withTransaction
};
