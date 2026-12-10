const test = require("node:test");
const assert = require("node:assert/strict");
const { isValidDate, normalizeTaskDrafts, parseJsonResponse } = require("../services/task-extractor");

test("task extraction parses JSON and returns editable task fields", () => {
    const tasks = parseJsonResponse('```json\n{"tasks":[{"title":"Submit essay","subject":"English","deadline":"2026-12-10","effort":4,"priority":"High"}]}\n```');

    assert.deepEqual(tasks, [{
        title: "Submit essay",
        subject: "English",
        deadline: "2026-12-10",
        effort: 4,
        priority: "High",
        course: "",
        section: "",
        reviewNote: ""
    }]);
});

test("task extraction normalizes explicit course and section values", () => {
    const [task] = normalizeTaskDrafts({
        tasks: [{
            title: "Tourism project",
            course: "BSTM (Bachelor of Science in Tourism Management)",
            section: "Section 2",
            effort: 3
        }]
    });

    assert.equal(task.course, "BSTM");
    assert.equal(task.section, 2);
    assert.equal(task.reviewNote, "");
});

test("unclear extracted cohort values are left blank and flagged for review", () => {
    const [task] = normalizeTaskDrafts({
        tasks: [{
            title: "Group presentation",
            course: "Business",
            section: "Section 4"
        }]
    });

    assert.equal(task.course, "");
    assert.equal(task.section, "");
    assert.match(task.reviewNote, /confirm the target course/i);
    assert.match(task.reviewNote, /confirm the target section/i);
});

test("uncertain dates and effort are left for student review", () => {
    const [task] = normalizeTaskDrafts({
        tasks: [{
            title: "Prepare presentation",
            deadline: "2026-02-31",
            effort: 9
        }]
    });

    assert.equal(task.deadline, "");
    assert.equal(task.effort, 3);
    assert.match(task.reviewNote, /confirm the estimated effort/i);
    assert.match(task.reviewNote, /confirm the deadline/i);
});

test("past extraction years are corrected to the current or next occurrence", () => {
    const now = new Date(2026, 11, 5);
    const [upcomingThisYear, upcomingNextYear] = normalizeTaskDrafts({
        tasks: [
            { title: "Lab report", deadline: "2024-12-12", effort: 3 },
            { title: "Spring quiz", deadline: "2024-01-10", effort: 2 }
        ]
    }, now);

    assert.equal(upcomingThisYear.deadline, "2026-12-12");
    assert.equal(upcomingNextYear.deadline, "2027-01-10");
    assert.match(upcomingThisYear.reviewNote, /changed to 2026/);
});

test("date validation rejects impossible dates and extraction rejects missing titles", () => {
    assert.equal(isValidDate("2026-02-28"), true);
    assert.equal(isValidDate("2026-02-31"), false);
    assert.throws(() => normalizeTaskDrafts({ tasks: [{ subject: "Math" }] }), /without a title/);
});
