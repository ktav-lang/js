import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as pure from "../../dist/ts/pure.js";

function revive(_, value) {
    if (value && typeof value === "object" && Object.keys(value).length === 1) {
        if (Object.hasOwn(value, "$i")) {
            const n = Number(value.$i);
            return Number.isSafeInteger(n) ? n : BigInt(value.$i);
        }
        if (Object.hasOwn(value, "$f")) return Number(value.$f);
    }
    return value;
}

function ordered(actual, expected) {
    if (!expected || typeof expected !== "object") return assert.equal(actual, expected);
    assert.equal(Array.isArray(actual), Array.isArray(expected));
    assert.deepEqual(Object.keys(actual), Object.keys(expected));
    for (const key of Object.keys(expected)) ordered(actual[key], expected[key]);
}

function run([op, src, path, wire, want, keys]) {
    const arg = JSON.parse(wire, revive);
    switch (op) {
        case "edit":
        case "insert":
        case "remove":
        case "rename": {
            const name = op === "rename" ? "renameKey" : op + "Value";
            const args = op === "remove" ? [] : [arg];
            assert.equal(pure[name](src, path, ...args), want);
            assert.equal(pure[name + "Segments"](src, keys, ...args), want);
            break;
        }
        case "transition":
        case "expand": {
            const got = pure.editValue(src, path, arg);
            ordered(pure.loads(got), pure.loads(want));
            if (op === "expand") assert.ok(got.includes("cfg: {\n"));
            else {
                assert.ok(got.startsWith(keys[0]) && got.endsWith(keys[1]));
                if (src === want) assert.equal(got, src);
            }
            break;
        }
        case "unsupported":
            assert.throws(() => pure.editValue(src, path, arg), { error: "EditUnsupported" });
            break;
        case "escape":
            assert.throws(() => pure.loads(src), {
                error: "BadEscapeSequence", span: { start: Number(path), end: Number(want) },
            });
            break;
        case "writer":
            assert.throws(() => pure.dumps(arg), { reason: path, path: keys });
            break;
        case "format": assert.equal(pure.format(src), want); break;
        case "trivia": assert.equal(pure.format(src) !== pure.canonicalFromSource(src), want === "true"); break;
        case "utf8":
            assert.throws(() => pure.loadsBytes(Uint8Array.from(arg)), { error: "InvalidUtf8" });
            break;
        case "invalid": assert.throws(() => pure.loads(src), pure.KtavError); break;
        case "value": ordered(pure.loads(src), arg); break;
        case "document":
        case "roundtrip": {
            const value = op === "document" ? pure.loads(src) : arg;
            ordered(pure.loads(pure.dumps(value)), value);
            break;
        }
        default: assert.fail(op);
    }
}

const rows = JSON.parse(readFileSync(process.argv[2], "utf8"));
assert.equal(rows.length, 1577);
let failures = 0;
for (const [i, row] of rows.entries()) {
    try { run(row); }
    catch (error) {
        console.error(`case ${i}: ${JSON.stringify(row)}`, error);
        failures++;
    }
}
assert.equal(failures, 0);
