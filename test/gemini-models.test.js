const test = require("node:test");
const assert = require("node:assert/strict");

const { modelsToTry } = require("../services/gemini-models");

test("the supported default Gemini model is tried before deployment overrides", () => {
    assert.deepEqual(modelsToTry("gemini-4-hydrogen"), [
        "gemini-3.5-flash-lite",
        "gemini-4-hydrogen"
    ]);
});

test("the default Gemini model is not tried twice", () => {
    assert.deepEqual(modelsToTry("gemini-3.5-flash-lite"), [
        "gemini-3.5-flash-lite"
    ]);
});
