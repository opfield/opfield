/** What the approval prompt shows about one pending tool call: the tool, its target and its arguments. */
export interface AIApprovalSummary {
  toolLabel: string;
  target: string | null;
  argumentLines: string[];
}

/** Arguments that name what a call acts on, in the order they are shown as its target. */
const TARGET_ARGUMENTS = [
  "url",
  "repositoryUrl",
  "projectId",
  "path",
  "branch",
  "name",
  "routeId",
  "proxyHostId",
  "nodeId",
  "containerId",
  "deploymentId",
  "databaseId",
  "storageId",
  "webhookId",
  "domainId",
  "certificateId",
  "caId",
  "userId",
  "groupId",
  "connectorId",
];
const MAX_TARGET_PARTS = 3;
const MAX_VALUE_CHARACTERS = 200;
const MAX_ARGUMENT_LINES = 12;

/** Ranges of characters that change how text looks without being seen (inclusive code points). */
const HIDDEN_CHARACTER_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f], // control characters
  [0x007f, 0x009f], // delete and C1 controls
  [0x00ad, 0x00ad], // soft hyphen
  [0x061c, 0x061c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200f], // zero-width characters and direction marks
  [0x202a, 0x202e], // direction embeddings and overrides
  [0x2060, 0x2064], // word joiner and invisible operators
  [0x2066, 0x206f], // direction isolates and deprecated format characters
  [0xfeff, 0xfeff], // zero-width no-break space
  [0xfff9, 0xfffb], // interlinear annotation characters
];

function isHiddenCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  return HIDDEN_CHARACTER_RANGES.some(([first, last]) => codePoint >= first && codePoint <= last);
}

function escapedCharacter(character: string): string {
  if (character === "\n") return "\\n";
  if (character === "\t") return "\\t";
  if (character === "\r") return "\\r";
  return `\\u${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

export function toolDisplayLabel(toolName: string): string {
  return toolName.replace(/_/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}

/** Text as it is: hidden characters spelled out as escapes, and long text cut with the count of what is left out. */
export function visibleText(value: string, maxCharacters = MAX_VALUE_CHARACTERS): string {
  const characters = Array.from(value);
  const escaped = characters
    .slice(0, maxCharacters)
    .map((character) => (isHiddenCharacter(character) ? escapedCharacter(character) : character))
    .join("");
  const hidden = characters.length - maxCharacters;
  return hidden > 0 ? `${escaped}… (${hidden.toLocaleString()} more characters)` : escaped;
}

function argumentValueText(value: unknown): string {
  if (typeof value === "string") return visibleText(value);
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (value === undefined) return "undefined";
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    serialized = String(value);
  }
  return visibleText(serialized);
}

export function summarizeApprovalCall(
  toolName: unknown,
  toolArguments: unknown
): AIApprovalSummary {
  const name = typeof toolName === "string" && toolName ? toolName : "unknown_tool";
  const args =
    toolArguments && typeof toolArguments === "object" && !Array.isArray(toolArguments)
      ? (toolArguments as Record<string, unknown>)
      : {};

  const targetParts = TARGET_ARGUMENTS.flatMap((key) => {
    const value = args[key];
    return typeof value === "string" && value.trim() ? [visibleText(value)] : [];
  }).slice(0, MAX_TARGET_PARTS);

  const keys = Object.keys(args);
  const argumentLines = keys
    .slice(0, MAX_ARGUMENT_LINES)
    .map((key) => `${visibleText(key, 64)}: ${argumentValueText(args[key])}`);
  if (keys.length > MAX_ARGUMENT_LINES) {
    argumentLines.push(`… ${keys.length - MAX_ARGUMENT_LINES} more arguments`);
  }

  return {
    toolLabel: toolDisplayLabel(name),
    target: targetParts.length > 0 ? targetParts.join(" · ") : null,
    argumentLines,
  };
}
