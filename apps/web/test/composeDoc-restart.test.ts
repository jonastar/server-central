import { expect, test } from "bun:test";
import { parseCompose, parseRestart, setServiceRestart, stringifyCompose } from "../src/lib/composeDoc";

// `restart:` is a single scalar, but not quite a plain enum: `on-failure` may
// carry a retry count, and `no` is a YAML 1.1 boolean that has to be quoted for
// the readers that still honour that.

test("parses every policy, the on-failure retry count, and the unset default", () => {
    expect(parseRestart(undefined)).toEqual({ policy: "", maxRetries: "" });
    expect(parseRestart("no")).toEqual({ policy: "no", maxRetries: "" });
    expect(parseRestart("unless-stopped")).toEqual({ policy: "unless-stopped", maxRetries: "" });
    expect(parseRestart("on-failure")).toEqual({ policy: "on-failure", maxRetries: "" });
    expect(parseRestart("on-failure:3")).toEqual({ policy: "on-failure", maxRetries: "3" });
});

test("anything else is kept verbatim as raw", () => {
    expect(parseRestart("sometimes")).toEqual({ policy: "raw", maxRetries: "", raw: "sometimes" });
    // A retry count only means something on on-failure.
    expect(parseRestart("always:3")).toEqual({ policy: "raw", maxRetries: "", raw: "always:3" });
    expect(parseRestart(false)).toEqual({ policy: "raw", maxRetries: "", raw: false });
});

test("writes quote `no`, keep the retry count, and drop the key when unset", () => {
    const doc = parseCompose(`services:
  a:
    image: x # pinned on purpose
    restart: on-failure:3
  b:
    image: y
    restart: always
`);
    setServiceRestart(doc, "a", { policy: "no", maxRetries: "" });
    setServiceRestart(doc, "b", { policy: "on-failure", maxRetries: "5" });
    expect(stringifyCompose(doc)).toBe(`services:
  a:
    image: x # pinned on purpose
    restart: "no"
  b:
    image: y
    restart: on-failure:5
`);
    expect(parseRestart(doc.getIn(["services", "a", "restart"]))).toEqual({ policy: "no", maxRetries: "" });

    setServiceRestart(doc, "b", { policy: "", maxRetries: "" });
    expect(doc.getIn(["services", "b", "restart"])).toBeUndefined();
    // A raw value round-trips untouched.
    setServiceRestart(doc, "a", { policy: "raw", maxRetries: "", raw: "sometimes" });
    expect(doc.getIn(["services", "a", "restart"])).toBe("sometimes");
});
