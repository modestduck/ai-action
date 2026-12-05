// The fail-if language: a small expression over the run's typed output, for
// example `output.verdict == 'request_changes'`. It has no eval, no function
// calls and no type conversion, and it fails closed: a syntax error stops the
// step before the run starts, and a missing field or a wrong type fails the
// step when the output comes.
//
//   expression := or
//   or         := and ("||" and)*
//   and        := not ("&&" not)*
//   not        := "!" not | compare
//   compare    := value (("==" | "!=" | "<" | "<=" | ">" | ">=") value)?
//   value      := literal | path | "(" expression ")"
//   path       := "output" ("." name | "[" integer "]")*
//   literal    := 'text' | "text" | number | true | false | null
//
// `.length` gives the length of a list or a text.
export class ExpressionError extends Error {
}
const OPERATORS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "!", "(", ")", "[", "]", "."];
function tokenize(text) {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
        const char = text[i];
        if (/\s/.test(char)) {
            i++;
            continue;
        }
        if (char === "'" || char === '"') {
            const end = text.indexOf(char, i + 1);
            if (end === -1)
                throw new ExpressionError(`A text that starts at ${i + 1} has no end quote.`);
            tokens.push({ kind: "string", value: text.slice(i + 1, end) });
            i = end + 1;
            continue;
        }
        const number = /^-?\d+(\.\d+)?/.exec(text.slice(i));
        if (number) {
            tokens.push({ kind: "number", value: Number(number[0]) });
            i += number[0].length;
            continue;
        }
        const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
        if (name) {
            tokens.push({ kind: "name", value: name[0] });
            i += name[0].length;
            continue;
        }
        const op = OPERATORS.find((o) => text.startsWith(o, i));
        if (!op)
            throw new ExpressionError(`Unexpected "${char}" at ${i + 1}.`);
        tokens.push({ kind: "op", value: op });
        i += op.length;
    }
    return tokens;
}
function parse(text) {
    const tokens = tokenize(text);
    let at = 0;
    const peek = () => tokens[at];
    const isOp = (value) => {
        const token = peek();
        return token?.kind === "op" && token.value === value;
    };
    const expect = (value) => {
        if (!isOp(value))
            throw new ExpressionError(`Expected "${value}".`);
        at++;
    };
    function or() {
        let left = and();
        while (isOp("||")) {
            at++;
            left = { kind: "logic", op: "||", left, right: and() };
        }
        return left;
    }
    function and() {
        let left = not();
        while (isOp("&&")) {
            at++;
            left = { kind: "logic", op: "&&", left, right: not() };
        }
        return left;
    }
    function not() {
        if (isOp("!")) {
            at++;
            return { kind: "not", operand: not() };
        }
        return compare();
    }
    function compare() {
        const left = value();
        const token = peek();
        if (token?.kind === "op" && ["==", "!=", "<", "<=", ">", ">="].includes(token.value)) {
            at++;
            return { kind: "compare", op: token.value, left, right: value() };
        }
        return left;
    }
    function value() {
        const token = peek();
        if (!token)
            throw new ExpressionError("The expression ends too early.");
        if (token.kind === "op" && token.value === "(") {
            at++;
            const inner = or();
            expect(")");
            return inner;
        }
        if (token.kind === "string" || token.kind === "number") {
            at++;
            return { kind: "literal", value: token.value };
        }
        if (token.kind === "name") {
            at++;
            if (token.value === "true" || token.value === "false") {
                return { kind: "literal", value: token.value === "true" };
            }
            if (token.value === "null")
                return { kind: "literal", value: null };
            if (token.value !== "output") {
                throw new ExpressionError(`A path starts with "output", not "${token.value}".`);
            }
            return path();
        }
        throw new ExpressionError(`Unexpected "${token.value}".`);
    }
    function path() {
        const steps = [];
        let text = "output";
        for (;;) {
            if (isOp(".")) {
                at++;
                const name = peek();
                if (name?.kind !== "name")
                    throw new ExpressionError(`Expected a field name after "${text}.".`);
                at++;
                steps.push(name.value);
                text += `.${name.value}`;
            }
            else if (isOp("[")) {
                at++;
                const index = peek();
                if (index?.kind !== "number" || !Number.isInteger(index.value) || index.value < 0) {
                    throw new ExpressionError(`Expected a list index after "${text}[".`);
                }
                at++;
                expect("]");
                steps.push(index.value);
                text += `[${index.value}]`;
            }
            else {
                return { kind: "path", steps, text };
            }
        }
    }
    if (tokens.length === 0)
        throw new ExpressionError("The expression is empty.");
    const node = or();
    if (at < tokens.length) {
        const token = tokens[at];
        throw new ExpressionError(`Unexpected "${String(token.value)}" after the expression.`);
    }
    return node;
}
function own(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}
function read(node, output) {
    let current = output;
    for (const step of node.steps) {
        if (step === "length" && (Array.isArray(current) || typeof current === "string")) {
            current = current.length;
        }
        else if (typeof step === "number" && Array.isArray(current) && step < current.length) {
            current = current[step];
        }
        else if (typeof step === "string" &&
            current !== null &&
            typeof current === "object" &&
            !Array.isArray(current) &&
            own(current, step)) {
            current = current[step];
        }
        else {
            throw new ExpressionError(`${node.text} does not exist in the output.`);
        }
    }
    return current;
}
function boolean(value, where) {
    if (typeof value !== "boolean")
        throw new ExpressionError(`${where} must be true or false.`);
    return value;
}
function evaluate(node, output) {
    switch (node.kind) {
        case "literal":
            return node.value;
        case "path":
            return read(node, output);
        case "not":
            return !boolean(evaluate(node.operand, output), 'The value after "!"');
        case "logic": {
            const left = boolean(evaluate(node.left, output), `The left side of "${node.op}"`);
            if (node.op === "&&" ? !left : left)
                return left;
            return boolean(evaluate(node.right, output), `The right side of "${node.op}"`);
        }
        case "compare": {
            const left = evaluate(node.left, output);
            const right = evaluate(node.right, output);
            for (const side of [left, right]) {
                if (side !== null && typeof side === "object") {
                    throw new ExpressionError(`"${node.op}" cannot compare a list or an object.`);
                }
            }
            if (node.op === "==")
                return left === right;
            if (node.op === "!=")
                return left !== right;
            const sameType = (typeof left === "number" && typeof right === "number") ||
                (typeof left === "string" && typeof right === "string");
            if (!sameType)
                throw new ExpressionError(`"${node.op}" needs two numbers or two strings.`);
            const a = left;
            const b = right;
            if (node.op === "<")
                return a < b;
            if (node.op === "<=")
                return a <= b;
            if (node.op === ">")
                return a > b;
            return a >= b;
        }
    }
}
/** Parses the expression now; the function evaluates it on an output. */
export function compile(text) {
    const node = parse(text);
    return (output) => boolean(evaluate(node, output), "The result of fail-if");
}
