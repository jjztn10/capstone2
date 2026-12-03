const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

function modelsToTry(configuredModel) {
    return [...new Set([
        DEFAULT_GEMINI_MODEL,
        typeof configuredModel === "string" ? configuredModel.trim() : ""
    ].filter(Boolean))];
}

module.exports = { modelsToTry };
