import type { DashboardView } from "../../lib/dashboard.ts";
import { formatCount } from "../../lib/format.ts";

/*
 * The last thing on the Today page: what it took to make it. The hero says how
 * much there is to read; this says how much there was, and how much of it the
 * reader was spared. Every number is a count the pipeline recorded — items
 * collected, items screened out, items the curator decided on, ledger rows it
 * wrote — so the paragraph is evidence of the day's work, not a claim about it.
 *
 * One paragraph, not a paragraph and a list. This used to end with a five-stage
 * funnel strip repeating 收集 / 初步篩選後 / 判定相關 / 歸整成 / 今天的重點 --
 * every one of those numbers is already in the sentence above it, and the
 * sentence carries what the strip could not: the source count, the irrelevant
 * and duplicate split, the day skipped as old news, the must-know count. A
 * reader who read the sentence learned nothing from the strip, and a reader who
 * skipped to the strip got a worse version of the same thing.
 *
 * Two things this must not do, both of which it used to.
 *
 * It must not treat what the curator scanned as what the day collected. Since
 * routing, a cheap screener sets aside roughly half the items before the
 * curator sees them, so "scanned" understates the day by however much was
 * withheld — on 2026-09-19, by 409 of 993.
 *
 * It must not describe a duplicate as something that was thrown away. A
 * duplicate is a second report of an event already being tracked, and it
 * attaches to that event as another source -- on 2026-09-20, 34 of the day's 42
 * did. Saying "42 則是重複報導，都沒有進來" was false, and it also hid the
 * consolidation: the funnel showed 94 candidates becoming 94 events, which was
 * a coincidence of that day and reads as though grouping did nothing. The
 * relevant count -- candidates plus duplicates -- is what goes in, so 136 -> 94
 * shows the work. It also makes the funnel add up: 126 irrelevant + 136
 * relevant is exactly the 262 that entered analysis.
 *
 * It must not subtract item counts and call the remainder a number of events.
 * Candidate items become ledger stories, a few of those are selected as
 * material, and fewer still reach the brief; collapsing those stages reads as
 * though 193 items turned into 13 events. For the same reason there is no
 * "this page is N% of everything": stories divided by items is not a share of
 * anything, and routing would make it drift upward on its own.
 */
export function DayInReview({
	workload,
	degraded = false,
}: {
	workload: DashboardView["workload"];
	/** Fixed copy only: the run's own reason is internal and never reaches this page. */
	degraded?: boolean;
}) {
	const notice = degraded ? <p>今天有部分來源無法讀取，內容可能不完整</p> : null;
	if (!workload || workload.manifestItems === 0) {
		return notice ? (
			<section className="day-in-review" aria-labelledby="day-in-review">
				<h2 id="day-in-review" className="block-label">
					今天讀了多少
				</h2>
				{notice}
			</section>
		) : null;
	}
	const screened = workload.withheldItems > 0;
	return (
		<section className="day-in-review" aria-labelledby="day-in-review">
			<h2 id="day-in-review" className="block-label">
				今天讀了多少
			</h2>
			<p>
				今天收集 <strong>{formatCount(workload.manifestItems)}</strong> 則項目
				{workload.sources > 0 ? (
					<>
						，來自 <strong>{workload.sources}</strong> 個來源
					</>
				) : null}
				。
				{screened ? (
					<>
						初步篩選過濾掉 <strong>{formatCount(workload.withheldItems)}</strong> 則，
						<strong>{formatCount(workload.itemsScanned)}</strong> 則進入深度分析
					</>
				) : (
					<>
						全部 <strong>{formatCount(workload.itemsScanned)}</strong> 則都進入深度分析
					</>
				)}
				；其中 <strong>{formatCount(workload.irrelevant)}</strong> 則與追蹤的主題無關，
				其餘 <strong>{formatCount(workload.relevantItems)}</strong> 則
				{workload.duplicate > 0 ? (
					<>
						（含 <strong>{formatCount(workload.duplicate)}</strong> 則同一件事的重複報導）
					</>
				) : null}
				歸整成 <strong>{formatCount(workload.ledgerStories)}</strong> 則事件
				{workload.unchangedStories > 0 ? (
					<>
						，其中 <strong>{workload.unchangedStories}</strong> 則只是舊聞再報導，已略過
					</>
				) : null}
				。最後選出 <strong>{workload.storiesKept}</strong> 則值得閱讀
				{workload.mustKnow > 0 ? (
					<>
						，<strong>{workload.mustKnow}</strong> 則列為必看
					</>
				) : null}
				。
			</p>
			{notice}
		</section>
	);
}
