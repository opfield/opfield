import { describe, expect, it } from "vitest";
import { summarizeApprovalCall, visibleText } from "./ai-approval-summary";

describe("approval prompt summary", () => {
  it("names the tool, its target and every argument", () => {
    const summary = summarizeApprovalCall("github_upsert_repository_file", {
      connectorId: "conn-1",
      repositoryUrl: "https://github.com/acme/app",
      path: ".github/workflows/ci.yml",
      branch: "main",
      message: "Update CI",
      content: "on: push",
    });
    expect(summary.toolLabel).toBe("Github Upsert Repository File");
    expect(summary.target).toBe("https://github.com/acme/app · .github/workflows/ci.yml · main");
    expect(summary.argumentLines).toEqual([
      "connectorId: conn-1",
      "repositoryUrl: https://github.com/acme/app",
      "path: .github/workflows/ci.yml",
      "branch: main",
      "message: Update CI",
      "content: on: push",
    ]);
  });

  it("shows nested values as JSON and says how many arguments are left out", () => {
    const args = Object.fromEntries(
      Array.from({ length: 14 }, (_, index) => [`key${index}`, index])
    );
    const summary = summarizeApprovalCall("create_webhook", {
      ...args,
      headers: { Authorization: "Bearer x" },
    });
    expect(summary.target).toBeNull();
    expect(summary.argumentLines).toHaveLength(13);
    expect(summary.argumentLines[0]).toBe("key0: 0");
    expect(summary.argumentLines.at(-1)).toBe("… 3 more arguments");
    expect(summarizeApprovalCall("create_webhook", { headers: { a: "b" } }).argumentLines).toEqual([
      'headers: {"a":"b"}',
    ]);
  });

  it("spells out hidden and direction-changing characters", () => {
    expect(visibleText("safe\u202Etxt.exe")).toBe("safe\\u202Etxt.exe");
    expect(visibleText("a\u200Bb\nc\td")).toBe("a\\u200Bb\\nc\\td");
    expect(visibleText("x\u0007y")).toBe("x\\u0007y");
  });

  it("cuts long values and counts what is cut", () => {
    const url = `https://example.com/?q=${"a".repeat(300)}`;
    const shown = visibleText(url);
    expect(shown.startsWith("https://example.com/?q=aaa")).toBe(true);
    expect(shown.endsWith(`… (${(url.length - 200).toLocaleString()} more characters)`)).toBe(true);
  });

  it("copes with a call that has no name or arguments", () => {
    expect(summarizeApprovalCall(undefined, null)).toEqual({
      toolLabel: "Unknown Tool",
      target: null,
      argumentLines: [],
    });
  });
});
