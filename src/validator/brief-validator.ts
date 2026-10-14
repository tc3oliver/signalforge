import { DailyBriefInput } from "../schemas/brief.ts";
import type { DailyManifest } from "../schemas/manifest.ts";
import type { DailyMaterials } from "../schemas/materials.ts";
import { createSourceValidator } from "./source-validator.ts";
import type { ValidationResult } from "./materials-validator.ts";

export type { ValidationResult } from "./materials-validator.ts";

export interface BriefValidationContext {
	manifest: DailyManifest;
	materials: DailyMaterials;
}

const MIN_MUST_KNOW = 3;
const MAX_MUST_KNOW = 5;

/** The shape of a full day: enough stories to be a brief, few enough to be read. */
const TARGET_MIN_STORIES = 8;

/**
 * How many stories this brief must contain, given what the curator found.
 *
 * A normal day supplies fifteen-odd stories and the answer is the usual 8-20.
 * A quiet day -- the first real production run found four genuine stories in
 * 771 items, most of them repository noise -- supplies fewer than eight, and
 * then the only correct brief is one that carries all of them. Demanding eight
 * from four would leave the day unpublishable, which is a worse failure than a
 * short brief: the reader gets nothing at all on the morning when there
 * genuinely was not much, and the pipeline reports a failure for doing the
 * right thing.
 *
 * Raised from 15 to 20 on 2026-10-03: a 21-day sample showed material story
 * counts hitting the old cap on 13 of 21 days (62%), discarding Curator output
 * the model had already spent tokens judging and writing up -- including
 * material tier-A/B stories (e.g. an OpenAI leadership/safety story, a SoftBank
 * investment story) that happened to land past the 15th slot. 20 keeps a brief
 * readable while giving those days more room before truncating.
 */
export function requiredStoryCount(materialCount: number): { min: number; max: number } {
	const max = Math.min(20, Math.max(1, materialCount));
	return { min: Math.min(TARGET_MIN_STORIES, max), max };
}

/**
 * Must Know is the handful at the top, not a fixed quota. Three of fifteen is a
 * selection; three of four is a formality that tells the reader nothing, and
 * demanding it from an editor with four stories is a rejection loop rather than
 * an editorial standard. So the floor tracks roughly the top third of the brief,
 * and 3-5 remains the answer for every normal day.
 */
export function requiredMustKnowCount(storyCount: number): { min: number; max: number } {
	if (storyCount === 0) return { min: 0, max: 0 };
	return {
		min: Math.max(1, Math.min(MIN_MUST_KNOW, Math.ceil(storyCount / 3))),
		max: Math.min(MAX_MUST_KNOW, storyCount),
	};
}

const NUMBER_RE = /\d+(?:[.,]\d+)*\s?[萬億]?/g;
const IDENTIFIER_RE = /[A-Za-z_][A-Za-z0-9_.-]*\d[A-Za-z0-9_.-]*|\d[0-9.]*[A-Za-z_][A-Za-z0-9_.-]*/g;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const numbersIn = (s: string): string[] => (s.match(NUMBER_RE) ?? []).map((n) => n.replace(/[,\s]/g, ""));

/**
 * Prose numbers and dates that neither a cited fact nor the cited items' own
 * title/summary support. A number is allowed when it appears verbatim in a
 * source the story cites (the prompt asks the sentence to attribute it), or is
 * the stored value of a factRef. "10 月 21 日" is checked as a date, because a
 * source writes it "Oct 21" and the month digit never appears in it.
 */
function unsupportedNumbers(text: string, corpus: string, known: Set<string>): string[] {
	const lower = corpus.toLowerCase();
	const out: string[] = [];
	// Digits glued to letters (itm-2026-0001, b11597, Qwen3.8-27B, v2, 27B) are names, not figures.
	const bare = text.replace(IDENTIFIER_RE, " ").replace(/(\d{1,2})\s?月\s?(\d{1,2})\s?日/g, (_, m: string, d: string) => {
		const month = MONTHS[Number(m) - 1];
		const monthOk = known.has(String(Number(m))) || (month !== undefined && lower.includes(month));
		if (!(known.has(String(Number(d))) && monthOk)) out.push(`${m} 月 ${d} 日`);
		return " ";
	});
	for (const n of numbersIn(bare)) {
		if (!known.has(n) && !known.has(n.replace(/[萬億]$/, ""))) out.push(n);
	}
	return [...new Set(out)];
}

function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
	return path.length === 0 ? "<root>" : path.map(String).join(".");
}

/**
 * Gate between the editor and the renderer. The editor may only narrate stories
 * the curator actually selected, using sources that story actually carried.
 */
export function validateBrief(input: unknown, ctx: BriefValidationContext): ValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	const parsed = DailyBriefInput.safeParse(input);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			errors.push(
				`Schema error at ${formatIssuePath(issue.path)}: ${issue.message}. Fix this field and resubmit.`,
			);
		}
		return { ok: false, errors };
	}
	const brief = parsed.data;

	const storyBounds = requiredStoryCount(ctx.materials.stories.length);
	const distinctIds = new Set(brief.stories.map((s) => s.storyId));
	const repeated = [...distinctIds].filter(
		(id) => brief.stories.filter((s) => s.storyId === id).length > 1,
	);

	// True only when the combined message below was emitted, so the per-story
	// duplicate errors are suppressed exactly when they would repeat it -- and
	// still reported when the count happened to land in range anyway.
	let repeatsAlreadyReported = false;

	if (brief.stories.length < storyBounds.min || brief.stories.length > storyBounds.max) {
		const required =
			storyBounds.min === storyBounds.max
				? `exactly ${storyBounds.min}`
				: `between ${storyBounds.min} and ${storyBounds.max}`;
		// When the count is only wrong because stories were repeated, saying so in
		// one sentence is the difference between a fixable rejection and a loop:
		// "too many stories" and "duplicate storyId" read as two problems, and an
		// editor that pads to reach a number will try to satisfy both at once.
		errors.push(
			repeated.length > 0
				? `Brief has ${brief.stories.length} entries but only ${distinctIds.size} distinct stories, because ${repeated.map((id) => `"${id}"`).join(", ")} ${repeated.length === 1 ? "appears" : "appear"} more than once. Delete the repeats. The brief must have ${required} stories, and ${distinctIds.size} distinct ${distinctIds.size === 1 ? "story is" : "stories are"} what you have — a short brief is the correct brief on a quiet day.`
				: `Brief has ${brief.stories.length} stories; it must have ${required}, because the curator supplied ${ctx.materials.stories.length}. Add or remove stories to land in that range.`,
		);
		repeatsAlreadyReported = repeated.length > 0;
	}

	const mustKnowBounds = requiredMustKnowCount(brief.stories.length);
	const mustKnow = brief.stories.filter((s) => s.mustKnow);
	if (mustKnow.length < mustKnowBounds.min || mustKnow.length > mustKnowBounds.max) {
		errors.push(
			`Must Know count is ${mustKnow.length}; it must be between ${mustKnowBounds.min} and ${mustKnowBounds.max} for a brief of ${brief.stories.length} stories. Adjust the mustKnow flags accordingly.`,
		);
	}

	const sources = createSourceValidator(ctx.manifest);
	const materialById = new Map(ctx.materials.stories.map((s) => [s.storyId, s] as const));
	const seenStoryIds = new Set<string>();

	for (const story of brief.stories) {
		const where = `brief story "${story.storyId}"`;

		if (seenStoryIds.has(story.storyId) && !repeatsAlreadyReported) {
			errors.push(
				`Duplicate storyId "${story.storyId}" in the brief. Each story may appear only once; merge the duplicates.`,
			);
		}
		seenStoryIds.add(story.storyId);

		const material = materialById.get(story.storyId);
		if (!material) {
			/*
			 * The valid set is named for the same reason as in the materials
			 * validator: a correction fed back verbatim to a model has to carry the
			 * answer, or the model spends a whole turn guessing at it. The editor
			 * picks from a curated set that is small by construction (the curator
			 * submits tens of stories, not hundreds), so it is listed in full.
			 */
			const validIds = [...materialById.keys()].sort().join(", ");
			errors.push(
				`Unknown storyId in ${where}: it is not in today's curated materials. ` +
					`Write only about stories the curator selected; do not invent one. ` +
					`Today's curated storyIds are: ${validIds}.`,
			);
		}

		const unknownSources = sources.unknownItemIds(story.sourceItemIds);
		if (unknownSources.length > 0) {
			errors.push(
				`Unknown sourceItemIds in ${where}: ${unknownSources.join(", ")}. Cite only item ids that exist in today's manifest.`,
			);
		}

		if (material) {
			const allowed = new Set(material.sourceItemIds);
			const stray = story.sourceItemIds.filter((id) => !allowed.has(id));
			if (stray.length > 0) {
				errors.push(
					`sourceItemIds in ${where} are not among that story's material sources: ${stray.join(", ")}. Cite only the sources the curator attached to this story.`,
				);
			}
		}

		const cited = ctx.manifest.items.filter((i) => story.sourceItemIds.includes(i.id));
		const corpus = cited.map((i) => `${i.title}\n${i.summary}`).join("\n");
		const known = new Set(numbersIn(corpus));
		for (const fact of ctx.manifest.facts) {
			if (!story.factRefs.includes(fact.factId)) continue;
			for (const v of [fact.value, fact.previousValue, fact.changePct]) if (v !== undefined) known.add(String(v));
		}
		// shortcut: title is not checked (fixture titles carry sequence numbers); add it once titles are held to the same rule.
		const prose = [story.whatHappened, story.whyItMatters, story.whatChanged, story.impact].join("\n");
		const unsupported = unsupportedNumbers(prose, corpus, known);
		// Advisory while the false-positive rate is measured: a hard rejection could leave a day with no brief.
		if (unsupported.length > 0) warnings.push(`${story.storyId}: ${unsupported.join(", ")}`);

		const unknownFacts = sources.unknownFactIds(story.factRefs);
		if (unknownFacts.length > 0) {
			errors.push(
				`Unknown factRefs in ${where}: ${unknownFacts.join(", ")}. Reference only factIds present in today's manifest facts; never invent a number.`,
			);
		}
	}

	// A signal's constituents are evidence, not necessarily published stories. Most of
	// them are individually too weak to earn a brief slot — that weakness is precisely
	// why the aggregate is worth naming. Requiring them to appear in `stories` would
	// force the editor to publish every weak constituent just to cite the trend, which
	// double-counts the same intelligence value. So the constraint is membership in the
	// curated materials, which still makes an invented storyId impossible.
	for (const signal of brief.emergingSignals) {
		const missing = signal.storyIds.filter((id) => !materialById.has(id));
		if (missing.length > 0) {
			errors.push(
				`Emerging signal "${signal.label}" references storyIds that are not in today's curated materials: ${missing.join(", ")}. Cite only storyIds the curator selected; they need not also be published as stories.`,
			);
		}
	}

	if (brief.watchNext.length === 0) {
		errors.push("watchNext is empty. Add at least one concrete thing to watch next.");
	}

	return { ok: errors.length === 0, errors, ...(warnings.length > 0 ? { warnings } : {}) };
}
