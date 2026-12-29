import { z } from "zod";

const hexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Must be a 6-digit hex color such as #112233.");

const isoTimestampSchema = z
  .string()
  .datetime({ offset: true })
  .describe("ISO-8601 timestamp with timezone offset.");

function nonEmptyText(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .regex(/\S/, "Must contain non-whitespace characters.");
}

// INVARIANT: Sports cards never accept caller-supplied URLs or logo fields at any nesting
// depth (iterative cycle-safe traversal, no depth cap); the server owns league and source URLs.
export function hasCallerSuppliedUrl(root: unknown): boolean {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      if (/https?:\/\//i.test(value)) return true;
      continue;
    }
    if (typeof value !== "object") continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
      continue;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (/(?:^|_)(?:url|href|logo|logourl|imageurl)$/i.test(key)) return true;
      if (nested !== null && nested !== undefined) stack.push(nested);
    }
  }
  return false;
}

const sportsHeadlineSchema = z
  .object({
    subject: nonEmptyText(80),
    value: nonEmptyText(80),
    context: nonEmptyText(120).optional(),
  })
  .strict();

const sportsEntitySchema = z
  .object({
    id: nonEmptyText(64),
    kind: z.enum(["team", "person"]),
    code: nonEmptyText(16),
    name: nonEmptyText(120),
    color: hexColorSchema.optional(),
    altColor: hexColorSchema.optional(),
    jersey: z.string().max(16).optional(),
    position: z.string().max(16).optional(),
    teamId: nonEmptyText(64).optional(),
  })
  .strict();

const sportsGameSideSchema = z
  .object({
    teamId: nonEmptyText(64),
    score: z.string().max(32),
    periods: z.array(z.string().max(32)).min(1).max(20),
    record: z.string().max(32).optional(),
  })
  .strict();

const sportsGameSchema = z
  .object({
    status: nonEmptyText(64),
    startTime: isoTimestampSchema.optional(),
    periodLabels: z.array(nonEmptyText(32)).min(1).max(20),
    away: sportsGameSideSchema,
    home: sportsGameSideSchema,
    winnerId: nonEmptyText(64).optional(),
    venue: z.string().max(120).optional(),
  })
  .strict();

const sportsHeroSchema = z
  .object({
    value: nonEmptyText(64),
    unit: nonEmptyText(80),
  })
  .strict();

const sportsStatTableRowSchema = z
  .object({
    entityId: nonEmptyText(64),
    values: z.array(z.string().max(80)).min(1).max(12),
    priorityScore: z.number().finite().min(0).max(100).optional(),
  })
  .strict();

const sportsStatTableSchema = z
  .object({
    title: nonEmptyText(100),
    columns: z.array(nonEmptyText(64)).min(1).max(12),
    rows: z.array(sportsStatTableRowSchema).min(1).max(25),
    highlight: z.array(nonEmptyText(64)).max(12).optional(),
  })
  .strict();

const sportsTeamStatRowSchema = z
  .object({
    label: nonEmptyText(80),
    away: z.string().max(40),
    home: z.string().max(40),
    awayWeight: z.number().finite().min(0),
    homeWeight: z.number().finite().min(0),
    lead: z.enum(["away", "home"]).optional(),
    role: z.enum(["hero", "focus", "support", "context"]).optional(),
  })
  .strict();

const sportsTeamStatGroupSchema = z
  .object({
    title: nonEmptyText(80),
    rows: z.array(sportsTeamStatRowSchema).min(1).max(20),
  })
  .strict();

const requiredBodiesByView = {
  game: ["game"],
  player_game: ["game", "hero", "tables"],
  standings: ["tables"],
  team_stats: ["game", "teamStats"],
} as const;

export const publishSportsStatWidgetSchema = z
  .object({
    type: z
      .literal("sports_stat")
      .describe(
        "Publish a structured sports stat card widget without external URLs.",
      ),
    view: z.enum(["game", "player_game", "standings", "team_stats"]),
    leagueCode: nonEmptyText(24),
    leagueName: nonEmptyText(80),
    subjectId: nonEmptyText(64),
    headline: sportsHeadlineSchema,
    title: nonEmptyText(120),
    scope: nonEmptyText(160),
    entities: z.array(sportsEntitySchema).min(1).max(32),
    game: sportsGameSchema.optional(),
    hero: sportsHeroSchema.optional(),
    tables: z.array(sportsStatTableSchema).min(1).max(4).optional(),
    teamStats: z.array(sportsTeamStatGroupSchema).min(1).max(6).optional(),
    takeaway: nonEmptyText(120).optional(),
    subtitle: nonEmptyText(90).optional(),
    placement: z.enum(["compact", "featured"]).optional(),
    durationSeconds: z.number().int().min(5).max(300).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const addIssue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    if (hasCallerSuppliedUrl(value)) {
      addIssue(
        [],
        "Sports cards cannot include caller-supplied URLs or logo fields.",
      );
      return;
    }

    // Rule 1: each view must supply the body fields its renderer requires.
    for (const body of requiredBodiesByView[value.view]) {
      if (value[body] === undefined) {
        addIssue([body], `view '${value.view}' requires '${body}'.`);
      }
    }

    // Unique entity IDs + cross-reference resolution (Rules 2 & 9).
    const entityIds = new Set<string>();
    for (let i = 0; i < value.entities.length; i++) {
      const entity = value.entities[i]!;
      if (entityIds.has(entity.id)) {
        addIssue(
          ["entities", i, "id"],
          `Duplicate entity id '${entity.id}'.`,
        );
      }
      entityIds.add(entity.id);
    }

    if (!entityIds.has(value.subjectId)) {
      addIssue(
        ["subjectId"],
        `subjectId '${value.subjectId}' must match an id in entities.`,
      );
    }
    for (let i = 0; i < value.entities.length; i++) {
      const teamId = value.entities[i]!.teamId;
      if (teamId !== undefined && !entityIds.has(teamId)) {
        addIssue(
          ["entities", i, "teamId"],
          `teamId '${teamId}' must match an id in entities.`,
        );
      }
    }

    // Rules 3 & 7: game sides match entities, period counts match periodLabels, winnerId is away or home.
    if (value.game !== undefined) {
      const { game } = value;
      for (const sideName of ["away", "home"] as const) {
        const side = game[sideName];
        if (!entityIds.has(side.teamId)) {
          addIssue(
            ["game", sideName, "teamId"],
            `game.${sideName}.teamId '${side.teamId}' must match an id in entities.`,
          );
        }
        if (side.periods.length !== game.periodLabels.length) {
          addIssue(
            ["game", sideName, "periods"],
            `game.${sideName}.periods must have ${game.periodLabels.length} entries to match periodLabels.`,
          );
        }
      }
      if (
        game.winnerId !== undefined &&
        game.winnerId !== game.away.teamId &&
        game.winnerId !== game.home.teamId
      ) {
        addIssue(
          ["game", "winnerId"],
          "game.winnerId must match game.away.teamId or game.home.teamId.",
        );
      }
    }

    // Rules 4 & 5: table row values match columns; highlight entries exist in columns.
    for (let i = 0; i < (value.tables?.length ?? 0); i++) {
      const table = value.tables![i]!;
      for (let j = 0; j < table.rows.length; j++) {
        const row = table.rows[j]!;
        if (!entityIds.has(row.entityId)) {
          addIssue(
            ["tables", i, "rows", j, "entityId"],
            `entityId '${row.entityId}' must match an id in entities.`,
          );
        }
        if (row.values.length !== table.columns.length) {
          addIssue(
            ["tables", i, "rows", j, "values"],
            `Row values count must match columns count (${table.columns.length}).`,
          );
        }
      }
      for (let k = 0; k < (table.highlight?.length ?? 0); k++) {
        const col = table.highlight![k]!;
        if (!table.columns.includes(col)) {
          addIssue(
            ["tables", i, "highlight", k],
            `Highlighted column '${col}' must appear in columns.`,
          );
        }
      }
    }

    // Rules 8 & 10: lead requires unequal weights; at most one hero stat across all groups.
    let heroCount = 0;
    for (let i = 0; i < (value.teamStats?.length ?? 0); i++) {
      const group = value.teamStats![i]!;
      for (let j = 0; j < group.rows.length; j++) {
        const row = group.rows[j]!;
        if (row.lead !== undefined && row.awayWeight === row.homeWeight) {
          addIssue(
            ["teamStats", i, "rows", j, "lead"],
            "lead cannot be set when awayWeight equals homeWeight.",
          );
        }
        if (row.role === "hero") {
          heroCount++;
          if (heroCount > 1) {
            addIssue(
              ["teamStats", i, "rows", j, "role"],
              "At most one teamStats row may have role 'hero'.",
            );
          }
        }
      }
    }

    // Rule 12: subtitle requires takeaway.
    if (value.subtitle !== undefined && value.takeaway === undefined) {
      addIssue(["subtitle"], "subtitle requires takeaway.");
    }
  })
  .describe(
    "Publish a structured sports stat card widget to the live stage without external URLs.",
  );
