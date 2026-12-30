import { expect, test } from "bun:test";
import { enableVariables, escapeDollars, parseEnvironment, serializeEnvironment, unescapeDollars, variablesIn } from "../src/lib/composeDoc";

test("variables without a value survive a round trip", () => {
    for (const entry of [["A=1", "TOKEN", "EMPTY="], { A: "1", TOKEN: null, EMPTY: "" }]) {
        const { rows, asObject } = parseEnvironment(entry);
        expect(serializeEnvironment(rows, asObject)).toEqual(entry);
    }
});

test("variablesIn sees what compose substitutes, and nothing else", () => {
    expect(variablesIn("pa$word")).toEqual(["word"]);
    expect(variablesIn("x${FOO}y${BAR:-d}$FOO")).toEqual(["FOO", "BAR"]);
    for (const literal of ["pa$$word", "$${FOO}", "a$", "a$1", "a$!b", "$$$$x"]) {
        expect(variablesIn(literal)).toEqual([]);
    }
    expect(variablesIn("$$$word")).toEqual(["word"]);
});

test("text survives escaping, and never reads as a variable", () => {
    for (const text of ["pa$word", "$$", "a$$b${C}$", "plain", "$&$1"]) {
        expect(unescapeDollars(escapeDollars(text))).toBe(text);
        expect(variablesIn(escapeDollars(text))).toEqual([]);
    }
    expect(escapeDollars("pa$word")).toBe("pa$$word");
});

test("enabling variables leaves other dollars literal when ${} marks the reference", () => {
    expect(enableVariables("s$$cret$${X}")).toBe("s$$cret${X}");
    expect(enableVariables("$$NAME")).toBe("$NAME");
});
