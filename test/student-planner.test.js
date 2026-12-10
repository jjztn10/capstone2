const test = require("node:test");
const assert = require("node:assert/strict");
const { energyBudget, planEnergy, stressWeather, rescuePlan } = require("../services/student-planner");

function localDate(offset, now) {
    const date = new Date(now);
    date.setDate(date.getDate() + offset);
    return date.getFullYear() + "-" +
        String(date.getMonth() + 1).padStart(2, "0") + "-" +
        String(date.getDate()).padStart(2, "0") + "T12:00:00";
}

test("energy budget scales with stress and uses a gentle default without a check-in", () => {
    assert.equal(energyBudget(8).points, 6);
    assert.equal(energyBudget(2).points, 9);
    assert.equal(energyBudget(null).points, 8);
    assert.equal(energyBudget("").points, 8);
});

test("energy plan stays within budget and defers the remaining effort", () => {
    const now = new Date(2026, 11, 5);
    const plan = planEnergy([
        { id: "light", title: "Read", effort: 2 },
        { id: "heavy", title: "Project", effort: 5 }
    ], 8, now);

    assert.equal(plan.budget.points, 6);
    assert.deepEqual(plan.today.map(task => task.task_id), ["light"]);
    assert.deepEqual(plan.later.map(task => task.task_id), ["heavy"]);
    assert.equal(plan.used, 2);
});

test("stress weather flags deadline clusters and forecast stress without changing deadlines", () => {
    const now = new Date(2026, 11, 5);
    const tasks = [
        { id: "a", deadline: localDate(1, now) },
        { id: "b", deadline: localDate(1, now) },
        { id: "c", deadline: localDate(1, now) },
        { id: "d", deadline: localDate(3, now) }
    ];
    const before = tasks.map(task => task.deadline);
    const weather = stressWeather(tasks, { predicted: [{ ahead: 3, value: 8 }] }, now);

    assert.equal(weather[0].condition, "stormy");
    assert.equal(weather[2].condition, "stormy");
    assert.match(weather[0].suggestion, /15 minutes/);
    assert.deepEqual(tasks.map(task => task.deadline), before);
});

test("bad-day rescue keeps urgent work, suggests a small start, and drafts editable extension text", () => {
    const now = new Date(2026, 11, 5);
    const tasks = [
        { id: "urgent", title: "Essay", deadline: localDate(0, now), effort: 4 },
        { id: "flex", title: "Reading", effort: 2 }
    ];
    const plan = rescuePlan(tasks, now);

    assert.deepEqual(plan.essentials.map(task => task.task_id), ["urgent"]);
    assert.deepEqual(plan.flexible.map(task => task.task_id), ["flex"]);
    assert.match(plan.starter, /five minutes/i);
    assert.match(plan.extensionDrafts[0].message, /short extension/i);
    assert.equal(tasks[0].deadline, localDate(0, now));
});
