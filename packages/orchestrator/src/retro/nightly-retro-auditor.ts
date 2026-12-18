import fs from "node:fs";
import { FailClosedError } from "@foundry/contracts";

export interface ForensicSparkIncident {
  ruleTitle: string;
  why: string;
  actionableRule: string;
  evidenceRef: string;
  /**
   * UTC calendar date (`YYYY-MM-DD`) when this regression/rework was observed.
   */
  observedDateUtc: string;
}

export interface AlloyPromotionCandidate {
  ruleTitle: string;
  actionableRule: string;
  seenDaysCount: number;
  seenDates: string[];
}

export interface NightlyRetroReport {
  reviewedThroughCursor: string;
  updatedLessonsMarkdown: string;
  updatedStandardsMarkdown: string;
  totalSparksTracked: number;
  alloyPromotions: AlloyPromotionCandidate[];
}

const UTC_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const REVIEWED_CURSOR_REGEX = /^<!--\s*reviewed-through:\s*.*?-->/;

/**
 * Matches Spark entries formatted as:
 * **<Rule Title>**
 * - Why: ...
 * - Rule: ...
 * ...
 * - Seen: 2× (2026-06-13, 2026-06-14)
 */
const SPARK_BLOCK_REGEX =
  /\*\*([^\n*]+)\*\*\n((?:- [^\n]+\n)*- Seen:\s*(?:Seed baseline\.|(\d+)[×x]\s*\(([^)]+)\)))/g;

function normalizeRuleKey(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase();
}

function escapePipeForMarkdownTable(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/**
 * Role 7: Nightly Retro Auditor & Four-Stage Rule-Hardening Flywheel
 * (`Spark` in `LESSONS.md` -> `>= 3` separate UTC days escalates permanently into `Alloy` in `docs/code-standards.md`).
 */
export class NightlyRetroAuditor {
  public readonly escalationDayThreshold: number;

  public constructor(options?: { escalationDayThreshold?: number }) {
    this.escalationDayThreshold = options?.escalationDayThreshold ?? 3;
  }

  public auditAndPromote(input: {
    lessonsMarkdown: string;
    standardsMarkdown: string;
    incidents: readonly ForensicSparkIncident[];
    newCursorTag: string;
    auditedAtIso: string;
  }): NightlyRetroReport {
    if (input.lessonsMarkdown.trim().length === 0 || input.standardsMarkdown.trim().length === 0) {
      throw new FailClosedError(
        "PARSE_FAILURE",
        "NightlyRetroAuditor refuses empty LESSONS.md or docs/code-standards.md inputs",
      );
    }

    for (const inc of input.incidents) {
      if (!UTC_DATE_REGEX.test(inc.observedDateUtc)) {
        throw new FailClosedError(
          "SCHEMA_INVALID",
          `ForensicSparkIncident observedDateUtc "${inc.observedDateUtc}" must be YYYY-MM-DD`,
        );
      }
    }

    interface MutableSpark {
      title: string;
      isSeed: boolean;
      why: string;
      rule: string;
      evidence: Set<string>;
      dates: Set<string>;
    }

    const sparksByKey = new Map<string, MutableSpark>();

    let updatedLessons = input.lessonsMarkdown.replace(/\r\n/g, "\n");
    const cursorComment = `<!-- reviewed-through: ${input.newCursorTag} (${input.auditedAtIso}) -->`;
    if (REVIEWED_CURSOR_REGEX.test(updatedLessons)) {
      updatedLessons = updatedLessons.replace(REVIEWED_CURSOR_REGEX, cursorComment);
    } else {
      updatedLessons = `${cursorComment}\n${updatedLessons}`;
    }

    SPARK_BLOCK_REGEX.lastIndex = 0;
    let m = SPARK_BLOCK_REGEX.exec(updatedLessons);
    while (m !== null) {
      const title = (m[1] ?? "").trim();
      const body = m[2] ?? "";
      const datesRaw = m[4];
      const isSeed = datesRaw === undefined;

      const whyMatch = /^- Why:\s*(.+)$/m.exec(body);
      const ruleMatch = /^- Rule:\s*(.+)$/m.exec(body);
      const evidenceMatch = /^- Evidence:\s*(.+)$/m.exec(body);

      const dates = new Set<string>(
        datesRaw
          ? datesRaw
              .split(",")
              .map((d) => d.trim())
              .filter((d) => UTC_DATE_REGEX.test(d))
          : [],
      );
      const evidence = new Set<string>(
        evidenceMatch?.[1]
          ? evidenceMatch[1]
              .split(",")
              .map((e) => e.trim())
              .filter((e) => e.length > 0)
          : [],
      );

      sparksByKey.set(normalizeRuleKey(title), {
        title,
        isSeed,
        why: whyMatch?.[1]?.trim() ?? "",
        rule: ruleMatch?.[1]?.trim() ?? "",
        evidence,
        dates,
      });

      m = SPARK_BLOCK_REGEX.exec(updatedLessons);
    }

    const newlyAddedKeys: string[] = [];

    for (const inc of input.incidents) {
      const key = normalizeRuleKey(inc.ruleTitle);
      const existing = sparksByKey.get(key);
      if (existing) {
        existing.dates.add(inc.observedDateUtc);
        existing.evidence.add(inc.evidenceRef.trim());
        if (!existing.why) existing.why = inc.why.trim();
        if (!existing.rule) existing.rule = inc.actionableRule.trim();
      } else {
        sparksByKey.set(key, {
          title: inc.ruleTitle.trim(),
          isSeed: false,
          why: inc.why.trim(),
          rule: inc.actionableRule.trim(),
          evidence: new Set([inc.evidenceRef.trim()]),
          dates: new Set([inc.observedDateUtc]),
        });
        newlyAddedKeys.push(key);
      }
    }

    // Rewrite updated Seen counts for existing non-seed Sparks in-place.
    updatedLessons = updatedLessons.replace(
      SPARK_BLOCK_REGEX,
      (fullBlock, rawTitle: string) => {
        const spark = sparksByKey.get(normalizeRuleKey(rawTitle));
        if (!spark || (spark.isSeed && spark.dates.size === 0)) {
          return fullBlock;
        }
        const sortedDates = [...spark.dates].sort();
        const lines = [
          `**${spark.title}**`,
          `- Why: ${spark.why}`,
          `- Rule: ${spark.rule}`,
          ...(spark.evidence.size > 0
            ? [`- Evidence: ${[...spark.evidence].join(", ")}`]
            : []),
          `- Seen: ${String(sortedDates.length)}× (${sortedDates.join(", ")})`,
        ];
        return lines.join("\n");
      },
    );

    // Append newly discovered Sparks under an audited Nightly Sparks section if any.
    if (newlyAddedKeys.length > 0) {
      const blocks: string[] = [];
      if (!updatedLessons.includes("## Nightly Retro Sparks")) {
        blocks.push("", "## Nightly Retro Sparks");
      }
      for (const key of newlyAddedKeys) {
        const spark = sparksByKey.get(key)!;
        const sortedDates = [...spark.dates].sort();
        blocks.push(
          "",
          `**${spark.title}**`,
          `- Why: ${spark.why}`,
          `- Rule: ${spark.rule}`,
          `- Evidence: ${[...spark.evidence].join(", ")}`,
          `- Seen: ${String(sortedDates.length)}× (${sortedDates.join(", ")})`,
        );
      }
      updatedLessons = `${updatedLessons.trimEnd()}\n${blocks.join("\n")}\n`;
    }

    // Promote any Spark observed across >= 3 separate UTC days into `docs/code-standards.md` (Alloy)!
    let updatedStandards = input.standardsMarkdown.replace(/\r\n/g, "\n");
    const alloyPromotions: AlloyPromotionCandidate[] = [];

    for (const spark of sparksByKey.values()) {
      const sortedDates = [...spark.dates].sort();
      if (sortedDates.length >= this.escalationDayThreshold) {
        const alreadyInStandards = updatedStandards
          .toLowerCase()
          .includes(spark.title.toLowerCase());
        if (!alreadyInStandards) {
          alloyPromotions.push({
            ruleTitle: spark.title,
            actionableRule: spark.rule,
            seenDaysCount: sortedDates.length,
            seenDates: sortedDates,
          });
        }
      }
    }

    if (alloyPromotions.length > 0) {
      const sectionHeader = "## 4. Auto-Promoted Alloy Rules (3-Strike Escalations)";
      const newRows = alloyPromotions.map(
        (p) =>
          `| **${escapePipeForMarkdownTable(p.ruleTitle)}** | ${escapePipeForMarkdownTable(p.actionableRule)} *(Promoted after ${String(p.seenDaysCount)}× across ${p.seenDates.join(", ")})* |`,
      );

      if (updatedStandards.includes(sectionHeader)) {
        updatedStandards = `${updatedStandards.trimEnd()}\n${newRows.join("\n")}\n`;
      } else {
        updatedStandards = [
          updatedStandards.trimEnd(),
          "",
          "---",
          "",
          sectionHeader,
          "",
          "| Rule | What Reviewers & Guards Verify |",
          "| :--- | :--- |",
          ...newRows,
          "",
        ].join("\n");
      }
    }

    return {
      reviewedThroughCursor: cursorComment,
      updatedLessonsMarkdown: updatedLessons,
      updatedStandardsMarkdown: updatedStandards,
      totalSparksTracked: sparksByKey.size,
      alloyPromotions,
    };
  }

  public applyToWorkspaceFiles(input: {
    lessonsFilePath: string;
    standardsFilePath: string;
    incidents: readonly ForensicSparkIncident[];
    newCursorTag: string;
    auditedAtIso: string;
  }): NightlyRetroReport {
    let lessonsContent: string;
    let standardsContent: string;
    try {
      lessonsContent = fs.readFileSync(input.lessonsFilePath, "utf8");
      standardsContent = fs.readFileSync(input.standardsFilePath, "utf8");
    } catch (err) {
      throw new FailClosedError(
        "UNKNOWN_READ_FAILURE",
        "Unable to read LESSONS.md or docs/code-standards.md for nightly retro",
        { cause: err },
      );
    }

    const report = this.auditAndPromote({
      lessonsMarkdown: lessonsContent,
      standardsMarkdown: standardsContent,
      incidents: input.incidents,
      newCursorTag: input.newCursorTag,
      auditedAtIso: input.auditedAtIso,
    });

    fs.writeFileSync(input.lessonsFilePath, report.updatedLessonsMarkdown, "utf8");
    if (report.alloyPromotions.length > 0) {
      fs.writeFileSync(input.standardsFilePath, report.updatedStandardsMarkdown, "utf8");
    }

    return report;
  }
}
