const TASK_COMPLETION_POINTS = 10;

function nextStudyStreak(currentStreak, lastActivityDate, today, yesterday) {
    if (lastActivityDate === today) return Math.max(0, Number(currentStreak) || 0);
    if (lastActivityDate === yesterday) return (Math.max(0, Number(currentStreak) || 0) + 1);
    return 1;
}

function nextWeeklyPoints(currentPoints, lastActivityWeek, currentWeek, points) {
    const earned = Math.max(0, Number(points) || 0);
    if (String(lastActivityWeek ?? "") === String(currentWeek)) {
        return Math.max(0, Number(currentPoints) || 0) + earned;
    }
    return earned;
}

module.exports = {
    TASK_COMPLETION_POINTS,
    nextStudyStreak,
    nextWeeklyPoints
};
