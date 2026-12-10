const { daysLeft, effortOf } = require("./smart-engine");

function energyBudget(stress) {
    const hasStress = stress !== null && stress !== undefined && String(stress).trim() !== "";
    const value = hasStress ? Number(stress) : NaN;
    const points = Number.isFinite(value)
        ? Math.max(5, Math.min(10, Math.round(10 - value * 0.5)))
        : 8;

    return {
        points,
        stress: Number.isFinite(value) ? value : null,
        explanation: Number.isFinite(value)
            ? `Today's stress check-in sets a ${points}-point energy budget.`
            : "No check-in yet; using a gentle 8-point planning budget."
    };
}

function planEnergy(tasks, stress, now = new Date()) {
    const budget = energyBudget(stress);
    const ordered = tasks.slice().sort((a, b) => {
        const aDays = daysLeft(a.deadline, now);
        const bDays = daysLeft(b.deadline, now);
        const aUrgency = aDays == null ? 99 : aDays;
        const bUrgency = bDays == null ? 99 : bDays;
        return aUrgency - bUrgency ||
            Number(b.priority_score || 0) - Number(a.priority_score || 0) ||
            effortOf(a) - effortOf(b);
    });

    const today = [];
    const later = [];
    let used = 0;

    for (const task of ordered) {
        const cost = effortOf(task);
        const item = {
            task_id: task.task_id || task.id,
            title: task.title,
            subject: task.subject,
            deadline: task.deadline,
            effort: cost,
            daysLeft: daysLeft(task.deadline, now)
        };

        if (used + cost <= budget.points) {
            today.push(item);
            used += cost;
        } else {
            later.push(item);
        }
    }

    return { budget, used, today, later };
}

function stressWeather(tasks, forecast, now = new Date()) {
    const predictions = new Map(
        (forecast?.predicted || []).map(point => [Number(point.ahead), Number(point.value)])
    );

    return [1, 2, 3].map(ahead => {
        const dueTasks = tasks.filter(task => daysLeft(task.deadline, now) === ahead);
        const stress = predictions.has(ahead) ? predictions.get(ahead) : null;
        const condition = stress >= 7 || dueTasks.length >= 3
            ? "stormy"
            : stress >= 5 || dueTasks.length >= 2
                ? "cloudy"
                : "sunny";

        return {
            ahead,
            stress,
            dueCount: dueTasks.length,
            condition,
            forecastAvailable: stress !== null,
            suggestion: condition === "stormy"
                ? dueTasks.length
                    ? `Prepare early: spend 15 minutes on "${dueTasks[0].title}".`
                    : "Prepare early: choose one small first step and protect time for a break."
                : null
        };
    });
}

function rescuePlan(tasks, now = new Date()) {
    const ordered = tasks.slice().sort((a, b) => {
        const aDays = daysLeft(a.deadline, now);
        const bDays = daysLeft(b.deadline, now);
        const aUrgency = aDays == null ? 99 : aDays;
        const bUrgency = bDays == null ? 99 : bDays;
        return aUrgency - bUrgency ||
            Number(b.priority_score || 0) - Number(a.priority_score || 0) ||
            effortOf(a) - effortOf(b);
    });

    const essentials = ordered.filter(task =>
        daysLeft(task.deadline, now) != null && daysLeft(task.deadline, now) <= 1
    );
    if (!essentials.length && ordered.length) essentials.push(ordered[0]);

    const essentialIds = new Set(essentials.map(task => String(task.task_id || task.id)));
    const flexible = ordered.filter(task => !essentialIds.has(String(task.task_id || task.id)));
    const atRisk = ordered.filter(task => {
        const remaining = daysLeft(task.deadline, now);
        return remaining != null && remaining <= 1;
    });
    const starterTask = essentials[0] || null;

    return {
        essentials: essentials.map(task => ({
            task_id: task.task_id || task.id,
            title: task.title,
            effort: effortOf(task),
            deadline: task.deadline
        })),
        flexible: flexible.map(task => ({
            task_id: task.task_id || task.id,
            title: task.title,
            effort: effortOf(task),
            deadline: task.deadline
        })),
        starter: starterTask
            ? `Open "${starterTask.title}" and spend five minutes writing the first question, outline, or next small step.`
            : "Choose one small task, open it, and spend five minutes writing its first next step.",
        extensionDrafts: atRisk.map(task => ({
            task_id: task.task_id || task.id,
            title: task.title,
            message: `Hello, I’m writing to ask whether a short extension for "${task.title}" may be possible. I understand if that isn’t possible. Please let me know what options are available. Thank you.`
        }))
    };
}

module.exports = { energyBudget, planEnergy, stressWeather, rescuePlan };
