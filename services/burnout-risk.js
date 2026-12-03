function calculateBurnoutRisk({ stress, overdueCount = 0, workloadPercent = 0 }) {
    const hasStress = stress !== null && stress !== undefined && Number.isFinite(Number(stress));
    const stressValue = hasStress ? Number(stress) : null;
    const overdue = Math.max(0, Number(overdueCount) || 0);
    const workload = Math.max(0, Number(workloadPercent) || 0);

    if (
        overdue >= 3 ||
        workload >= 150 ||
        (stressValue !== null && stressValue >= 8 && (overdue > 0 || workload >= 100))
    ) {
        return "HIGH";
    }

    if (
        (stressValue !== null && stressValue >= 6) ||
        overdue > 0 ||
        workload >= 100
    ) {
        return "MEDIUM";
    }

    return "LOW";
}

module.exports = { calculateBurnoutRisk };
