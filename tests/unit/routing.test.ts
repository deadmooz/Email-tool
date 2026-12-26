import type { SentimentIntent } from "@es/contracts";
import { describe, expect, it } from "vitest";
import { decide } from "../../services/routing/src/rules";

const praise: SentimentIntent = {
  sentiment: "positive", sentimentScore: 0.9, negativeSignal: 0, intent: "praise", intentScore: 0.85, confidence: 0.7,
  openRequest: false, sarcasmSuspected: false, signalsDisagree: false, riskFlags: [], language: "en",
};
const path = (s: Partial<SentimentIntent>, urgency: "low" | "normal" = "low", hasAttachments = false) =>
  decide({
    sentimentIntent: { ...praise, ...s },
    categorization: { department: "General", urgency, issueContext: "", confidence: 0.9 },
    hasAttachments,
  });

describe("routing rules", () => {
  it.each([
    [{}, "positive"],
    [{ sentimentScore: 0.89 }, "triage"],
    [{ intentScore: 0.84 }, "triage"],
    [{ confidence: 0.69 }, "triage"],
    [{ negativeSignal: 0.39 }, "positive"],
    [{ negativeSignal: 0.4 }, "negative"],
    [{ intent: "complaint" }, "negative"],
    [{ sentiment: "negative" }, "negative"],
    [{ intent: "question" }, "neutral"],
    [{ intent: "request" }, "neutral"],
    [{ openRequest: true }, "neutral"],
    [{ intent: "other" }, "triage"],
    [{ intent: "cancellation" }, "negative"],
    [{ sentiment: "neutral", riskFlags: ["cancellation"] }, "negative"],
    [{ sentiment: "mixed", intent: "complaint" }, "negative"],
    [{ riskFlags: ["legal", "cancellation"] }, "triage"],
    [{ language: "es" }, "triage"],
    [{ sarcasmSuspected: true, intent: "cancellation" }, "triage"],
    [{ signalsDisagree: true }, "triage"],
    [{ negativeSignal: 0.9, confidence: 0.5 }, "triage"],
  ] as [Partial<SentimentIntent>, string][])("%o -> %s", (input, expected) => {
    expect(path(input).path).toBe(expected);
  });

  it("needs low urgency and no attachment to auto-send", () => {
    expect(path({}, "normal").path).toBe("triage");
    expect(path({}, "low", true)).toEqual({ path: "triage", reasonCode: "attachment" });
  });
});
