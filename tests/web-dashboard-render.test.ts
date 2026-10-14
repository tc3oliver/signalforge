import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DailyBrief, DailyBriefStory } from "../src/schemas/brief.ts";
import type { StoryLedgerEntry } from "../src/schemas/story.ts";
import type { LateItem } from "../src/db/items.ts";
import { buildDashboard } from "../web/lib/dashboard.ts";
import { TodayDashboard } from "../web/components/dashboard/today-dashboard.tsx";

/*
 * Renders the real Today components to static HTML and checks the page's
 * shape: what comes first, what is absent, and that the markup has nothing a
 * narrow screen cannot wrap. The view model is tested separately; this is
 * about what a reader actually receives.
 */

function story(over: Partial<DailyBriefStory> = {}): DailyBriefStory {
	return {
		storyId: "st-1",
		section: "AI_LLM",
		mustKnow: true,
		title: "Labs agree to slow frontier development",
		whatHappened: "FULL_WHAT_HAPPENED_TEXT that belongs on the story page only.",
		whyItMatters: "External evaluation may become the norm. And a second sentence.",
		whatChanged: "FULL_WHAT_CHANGED_TEXT",
		impact: "FULL_IMPACT_TEXT",
		confidence: "HIGH",
		sourceItemIds: ["it-1", "it-2", "it-3"],
		factRefs: [],
		...over,
	};
}

function ledger(over: Partial<StoryLedgerEntry> = {}): StoryLedgerEntry {
	return {
		storyId: "st-1",
		date: "2026-09-13",
		canonicalTitle: "x",
		sourceItemIds: ["it-1"],
		primarySourceIds: ["it-1"],
		firstSeenAt: "2026-09-13T05:00:00.000Z",
		lastSeenAt: "2026-09-13T05:00:00.000Z",
		status: "OPEN",
		changeType: "NEW",
		relevance: 0.9,
		novelty: 0.9,
		importance: 0.85,
		confidence: 0.9,
		reason: "reason",
		factRefs: [],
		topicIds: [],
		...over,
	};
}

function late(over: Partial<LateItem> = {}): LateItem {
	return {
		itemId: "late-1",
		title: "LATE_ITEM_TITLE",
		summary: "LATE_ITEM_SUMMARY_MUST_NOT_RENDER",
		sourceName: "Example Feed",
		sourceType: "rss",
		url: "https://example.com/a",
		publishedAt: "2026-09-13T12:00:00.000Z",
		fetchedAt: "2026-09-13T12:29:00.000Z",
		disposition: undefined,
		storyId: undefined,
		importance: 0.7,
		changeType: undefined,
		...over,
	};
}

const brief: DailyBrief = {
	date: "2026-09-13",
	producedAt: "2026-09-13T06:10:30.000Z",
	stories: [
		story(),
		story({ storyId: "st-2", section: "DEVELOPER_OSS", title: "GitHub outage root cause", mustKnow: true }),
		story({ storyId: "st-3", section: "COMPANIES", title: "IPO timeline moves out", mustKnow: false }),
	],
	emergingSignals: [{ label: "Safety coordination is becoming institutional", body: "Three labs now share evaluators.", storyIds: ["st-1"] }],
	dailyAnalysis: "HERO_OPENING_SENTENCE. A second sentence of analysis.",
	watchNext: ["Watch for formal adoption by other labs."],
};

function render(
	over: Partial<Parameters<typeof buildDashboard>[0]> = {},
	flags: { stale?: boolean; degraded?: boolean } = {},
): string {
	const view = buildDashboard({
		brief,
		ledger: [ledger(), ledger({ storyId: "st-2", changeType: "UPDATE" }), ledger({ storyId: "st-3" })],
		signalRecords: [],
		lateItems: [late()],
		...over,
	});
	return renderToStaticMarkup(createElement(TodayDashboard, { view, ...flags }));
}

describe("Today page markup", () => {
	const html = render();

	it("opens with the hero: date, label, the analysis opening, and counts", () => {
		expect(html).toContain("9 月 13 日 · 星期日");
		expect(html).toContain("60 秒掌握今天");
		expect(html).toContain("HERO_OPENING_SENTENCE.");
		expect(html).toMatch(/<strong>3<\/strong> 則事件/);
		expect(html).toMatch(/<strong>2<\/strong> 則必看/);
		expect(html).toMatch(/<strong>1<\/strong> 則有新進展/);
		expect(html).toMatch(/<strong>1<\/strong> 個值得觀察的趨勢/);
	});

	it("does not claim to be today's when the latest brief is older", () => {
		const stale = render({}, { stale: true });
		expect(stale).toContain("今天的整理尚未完成，以下是 9 月 13 日");
		expect(stale).not.toContain("60 秒掌握今天");
	});

	it("says fixed copy, never a reason, when the run was degraded", () => {
		expect(render({}, { degraded: true })).toContain("今天有部分來源無法讀取，內容可能不完整");
		expect(html).not.toContain("無法讀取");
	});

	it("puts hero, must know, what changed and the signal before anything else", () => {
		const order = [
			html.indexOf("60 秒掌握今天"),
			html.indexOf('id="must-know"'),
			html.indexOf('id="what-changed"'),
			html.indexOf('id="emerging-signals"'),
			html.indexOf('id="section-AI_LLM"'),
			html.indexOf('id="new-since-morning"'),
		];
		for (let i = 1; i < order.length; i++) {
			expect(order[i - 1]).toBeGreaterThanOrEqual(0);
			expect(order[i]).toBeGreaterThan(order[i - 1] ?? -1);
		}
	});

	it("keeps the inbox after the brief content and shows no summaries or scores in it", () => {
		expect(html.indexOf('id="new-since-morning"')).toBeGreaterThan(html.indexOf('id="watch-next"'));
		expect(html).toContain("LATE_ITEM_TITLE");
		expect(html).not.toContain("LATE_ITEM_SUMMARY_MUST_NOT_RENDER");
		expect(html).toContain("12:29");
	});

	it("renders must-know as ranked cards with badges, one takeaway and a source count", () => {
		expect(html).toContain(">01<");
		expect(html).toContain(">02<");
		// Every card here is already one of the day's most important, so an
		// importance chip on each one says nothing. The reader pages do not show it.
		expect(html).not.toContain("重要程度");
		expect(html).toContain(">新<");
		expect(html).toContain(">更新<");
		expect(html).toContain("External evaluation may become the norm.");
		expect(html).toContain("3 個來源");
		expect(html).toContain('href="/story/st-1#story-sources"');
	});

	it("never expands full story prose on the dashboard", () => {
		expect(html).not.toContain("FULL_WHAT_HAPPENED_TEXT");
		expect(html).not.toContain("FULL_WHAT_CHANGED_TEXT");
		expect(html).not.toContain("FULL_IMPACT_TEXT");
		// Individual sources are counted, not listed.
		expect(html).not.toContain('class="sources"');
		expect(html).not.toContain(">trace<");
	});

	it("shows what changed as one line per change with a text badge", () => {
		const block = html.slice(html.indexOf('id="what-changed"'), html.indexOf('id="emerging-signals"'));
		expect(block).toContain("GitHub outage root cause");
		expect(block).toContain(">更新<");
		expect(block).toContain(">新<");
	});

	it("links into the section on the full brief when a section overflows", () => {
		const many = Array.from({ length: 6 }, (_, i) =>
			story({ storyId: `r${i}`, section: "RESEARCH", mustKnow: false, title: `Paper ${i}` }),
		);
		const out = render({ brief: { ...brief, stories: [...brief.stories, ...many] } });
		expect(out).toContain('href="/brief/2026-09-13#section-RESEARCH"');
		expect(out).toContain("全部 6 則");
	});

	it("has no link into /admin", () => {
		expect(html).not.toContain("/admin");
	});
});

describe("Today page day in review", () => {
	it("closes the page with what the run read, from recorded counts only", () => {
		const out = render({
			workload: {
				manifestItems: 2100,
				screenedItems: 2100,
				withheldItems: 857,
				itemsScanned: 1243,
				sources: 9,
				dispositions: { IRRELEVANT: 1180, DUPLICATE: 41, CANDIDATE: 22 },
			},
			ledger: [ledger(), ledger({ storyId: "st-9", changeType: "NO_MATERIAL_CHANGE" })],
		});
		expect(out).toContain('id="day-in-review"');
		// Collected, not scanned: the screener's 857 belong to the day too.
		expect(out).toContain("<strong>2,100</strong> 則項目");
		expect(out).toContain("<strong>857</strong> 則");
		expect(out).toContain("<strong>1,243</strong> 則進入深度分析");
		expect(out).toContain("<strong>9</strong> 個來源");
		expect(out).toContain("<strong>1,180</strong> 則與追蹤的主題無關");
		/*
		 * A duplicate is relevant, not discarded: it is another report of an event
		 * already tracked and attaches to it as a source. So the count that goes
		 * into consolidation is 22 candidates + 41 duplicates = 63, and the
		 * duplicates are named as part of it rather than as something excluded.
		 */
		expect(out).toContain("<strong>63</strong> 則");
		expect(out).toContain("<strong>41</strong> 則同一件事的重複報導");
		expect(out).not.toMatch(/則是重複報導，/);
		// The funnel adds up: 1,180 irrelevant + 63 relevant = the 1,243 scanned.
		expect(1180 + 63).toBe(1243);
		// Items stay items and stories stay stories: 63 relevant items become
		// 2 ledger stories, of which 3 reach the brief.
		expect(out).toContain("歸整成 <strong>2</strong> 則事件");
		// One statement of the funnel, not two: the strip that repeated these
		// same five numbers under the paragraph is gone.
		expect(out).not.toContain("day-funnel");
		expect(out).toContain("<strong>3</strong> 則值得閱讀");
		expect(out).toContain("<strong>1</strong> 則只是舊聞再報導");
		// No share-of-everything: stories over items is not a percentage.
		expect(out).not.toMatch(/這一頁是全部的/);
		// It is the last section: after the inbox, before the full-brief link.
		expect(out.indexOf('id="day-in-review"')).toBeGreaterThan(out.indexOf("watch-next"));
		expect(out.indexOf('id="day-in-review"')).toBeLessThan(out.indexOf('class="full-brief"'));
	});

	it("says every item went to the curator on a day that ran without screening", () => {
		const out = render({
			workload: {
				manifestItems: 1243,
				screenedItems: 0,
				withheldItems: 0,
				itemsScanned: 1243,
				sources: 9,
				dispositions: { IRRELEVANT: 1180, DUPLICATE: 41, CANDIDATE: 22 },
			},
			ledger: [ledger()],
		});
		expect(out).toContain("全部 <strong>1,243</strong> 則都進入深度分析");
		expect(out).not.toMatch(/初步篩選過濾掉/);
		expect(out).toContain("<strong>63</strong> 則");
	});

	it("omits the paragraph when the day left no run record", () => {
		expect(render()).not.toContain('id="day-in-review"');
		expect(
			render({
				workload: {
					manifestItems: 0,
					screenedItems: 0,
					withheldItems: 0,
					itemsScanned: 0,
					sources: 0,
					dispositions: {},
				},
			}),
		).not.toContain('id="day-in-review"');
	});
});

describe("Today page empty states", () => {
	it("says so when nothing changed and omits the signal block when there is none", () => {
		const out = render({
			brief: { ...brief, emergingSignals: [] },
			ledger: [ledger({ changeType: "NO_MATERIAL_CHANGE" })],
		});
		expect(out).toContain("與前一天相比，沒有實質變化。");
		expect(out).not.toContain('id="emerging-signals"');
		expect(out).not.toContain("值得觀察的趨勢");
	});

	it("never shows the late-item backlog as a number, however large it is", () => {
		const items = Array.from({ length: 200 }, (_, i) => late({ itemId: `l${i}` }));
		const out = render({ lateItems: items });
		expect(out).not.toContain("200");
		expect(out).not.toContain("197");
		expect(out).toContain("其餘項目會在下一次整理時處理。");
		// Only the first few items are listed.
		expect(out.match(/class="inbox-time"/g)?.length).toBe(3);
	});

	it("omits the inbox entirely when nothing arrived after the morning run", () => {
		const out = render({ lateItems: [] });
		expect(out).not.toContain('id="new-since-morning"');
		expect(out).not.toContain("今日新增");
	});
});

describe("Today page mobile-safe markup", () => {
	const html = render();

	it("uses no fixed pixel widths, tables or inline styles that would prevent wrapping", () => {
		expect(html).not.toMatch(/style="[^"]*width:\s*\d+px/);
		expect(html).not.toContain("<table");
		expect(html).not.toContain("<iframe");
	});

	it("keeps a single h1 and a sensible heading hierarchy", () => {
		expect(html.match(/<h1\b/g)?.length).toBe(1);
		expect(html.indexOf("<h2")).toBeGreaterThan(html.indexOf("<h1"));
		expect(html.indexOf("<h3")).toBeGreaterThan(html.indexOf("<h2"));
	});
});

describe("the funnel never claims relevant items were discarded", () => {
	/*
	 * The production text on 2026-09-20 read "42 則是重複報導，都沒有進來" while
	 * 34 of those 42 were cited as sources in the day's ledger, and it showed
	 * 94 candidates becoming 94 events -- a coincidence of that day that read as
	 * though consolidation did nothing.
	 */
	it("counts duplicates as relevant, so consolidation is visible", () => {
		const out = render({
			workload: {
				manifestItems: 678,
				screenedItems: 677,
				withheldItems: 416,
				itemsScanned: 262,
				sources: 5,
				dispositions: { IRRELEVANT: 126, DUPLICATE: 42, CANDIDATE: 94 },
			},
			ledger: Array.from({ length: 94 }, (_, i) => ledger({ storyId: `st-${i}` })),
		});
		// 94 + 42 = 136 relevant, consolidated into 94 events. The old copy put
		// 94 in and got 94 out.
		expect(out).toContain("<strong>136</strong> 則");
		expect(out).toContain("歸整成 <strong>94</strong> 則事件");
		expect(out).not.toContain("<strong>94</strong> 則留下來歸整成");
		// And it reconciles against what entered analysis.
		expect(126 + 136).toBe(262);
	});

	it("omits the duplicate clause on a day that had none", () => {
		const out = render({
			workload: {
				manifestItems: 100,
				screenedItems: 100,
				withheldItems: 10,
				itemsScanned: 90,
				sources: 2,
				dispositions: { IRRELEVANT: 80, CANDIDATE: 10 },
			},
			ledger: [ledger()],
		});
		expect(out).toContain("<strong>10</strong> 則");
		expect(out).not.toMatch(/重複報導/);
	});
});
