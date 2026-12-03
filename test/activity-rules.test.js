const test = require("node:test");
const assert = require("node:assert/strict");

const {
    nextStudyStreak,
    nextWeeklyPoints
} = require("../services/reward-rules");
const { calculateBurnoutRisk } = require("../services/burnout-risk");
const { completeTaskInTransaction } = require("../services/activity-rewards");

test("study streak increments once per consecutive day and resets after a gap", () => {
    assert.equal(nextStudyStreak(4, "2026-11-30", "2026-11-30", "2026-11-29"), 4);
    assert.equal(nextStudyStreak(4, "2026-11-29", "2026-11-30", "2026-11-29"), 5);
    assert.equal(nextStudyStreak(4, "2026-11-27", "2026-11-30", "2026-11-29"), 1);
    assert.equal(nextStudyStreak(0, null, "2026-11-30", "2026-11-29"), 1);
});

test("weekly points accumulate during a week and reset when the week changes", () => {
    assert.equal(nextWeeklyPoints(20, 48, 48, 10), 30);
    assert.equal(nextWeeklyPoints(20, 48, 49, 10), 10);
    assert.equal(nextWeeklyPoints(0, null, 49, 10), 10);
});

test("burnout risk combines stress, overdue tasks, and weekly workload", () => {
    assert.equal(calculateBurnoutRisk({ stress: 8, overdueCount: 1, workloadPercent: 100 }), "HIGH");
    assert.equal(calculateBurnoutRisk({ stress: 6, overdueCount: 0, workloadPercent: 0 }), "MEDIUM");
    assert.equal(calculateBurnoutRisk({ stress: null, overdueCount: 0, workloadPercent: 99 }), "LOW");
    assert.equal(calculateBurnoutRisk({ stress: null, overdueCount: 3, workloadPercent: 0 }), "HIGH");
});

test("completing a task awards points once and updates the daily streak", async () => {
    const calls = [];
    const connection = {
        async execute(sql) {
            calls.push(sql);

            if (sql.includes("SELECT status") && sql.includes("FROM tasks")) {
                return [[{ status: "pending" }], []];
            }
            if (sql.includes("information_schema.COLUMNS")) {
                return [[{ count: 1 }], []];
            }
            if (sql.includes("FROM users")) {
                return [[{
                    study_streak: 2,
                    total_points: 20,
                    weekly_points: 20,
                    last_activity_day: "2026-11-29",
                    today: "2026-11-30",
                    yesterday: "2026-11-29",
                    last_activity_week: 49,
                    current_week: 49
                }], []];
            }
            if (sql.includes("UPDATE tasks")) return [{ affectedRows: 1 }, []];
            if (sql.includes("UPDATE users")) return [{ affectedRows: 1 }, []];
            throw new Error("Unexpected query in task completion test.");
        }
    };

    const result = await completeTaskInTransaction(connection, "user-1", "task-1");

    assert.deepEqual(result, {
        found: true,
        newlyCompleted: true,
        pointsAwarded: 10,
        studyStreak: 3
    });
    assert.equal(calls.filter(sql => sql.includes("UPDATE users")).length, 1);
});

test("an already completed task does not award points again", async () => {
    let calls = 0;
    const connection = {
        async execute() {
            calls += 1;
            return [[{ status: "completed" }], []];
        }
    };

    const result = await completeTaskInTransaction(connection, "user-1", "task-1");

    assert.deepEqual(result, { found: true, newlyCompleted: false });
    assert.equal(calls, 1);
});
