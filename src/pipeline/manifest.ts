import { ISO_FMT, type Sql } from "../db/client.ts";
import { type ItemRow, toItem } from "../db/items.ts";
import type { StructuredFact } from "../schemas/fact.ts";
import type { NormalizedItem } from "../schemas/item.ts";
import { DailyManifest } from "../schemas/manifest.ts";
import { localDayWindow, reportingZone } from "../runtime/local-day.ts";

/*
 * The manifest is the agent-visible projection of one day. In Phase 1 it was a
 * fixture file; in production it is exactly the same shape read out of Postgres,
 * so nothing downstream of the curator changes.
 *
 * These two queries are a day-window projection that `src/db/*` does not expose
 * (that module is owned elsewhere and has no "everything for a date" reader).
 * They read the same tables through the same column contract — no second write
 * path, no second connection, no schema knowledge beyond what src/db already
 * encodes.
 */

export interface ManifestWindow {
	/** Inclusive lower bound. */
	from: Date;
	/** Exclusive upper bound. */
	to: Date;
}

/**
 * The reader's local day containing `date`, expressed as UTC bounds.
 *
 * Collectors stamp `publishedAt` in UTC, so the window is converted rather than
 * the timestamps. A UTC day would put the boundary in the middle of the
 * reader's morning; see `src/runtime/local-day.ts`.
 */
export function dayWindow(date: string, zone: string = reportingZone()): ManifestWindow {
	return localDayWindow(date, zone);
}

interface FactRow {
	fact_id: string;
	kind: string;
	label: string;
	value: number;
	unit: string;
	as_of: string;
	source_item_id: string;
	previous_value: number | null;
	change_pct: number | null;
}

/** What the cap cut: totals, per-source_type counts and a bounded sample of the dropped item ids. */
export interface TruncationInfo {
	candidates: number;
	kept: number;
	dropped: number;
	droppedBySourceType: Record<string, number>;
	/** At most DROPPED_IDS_MAX ids, newest first within each source_type. */
	droppedIds: string[];
}

const DROPPED_IDS_MAX = 200;

export interface BuildManifestOptions {
	sql: Sql;
	lineage: string;
	date: string;
	now?: () => Date;
	/** Overrides the default UTC-day window (a catch-up run may want a wider one). */
	window?: ManifestWindow;
	/** Safety valve so one runaway collector cannot produce an unbounded manifest. */
	maxItems?: number;
	/**
	 * How far before the window to sweep up items the curator has never judged.
	 * Zero disables the sweep and restores a strict day window.
	 */
	catchUpHours?: number;
	/**
	 * Called when the cap actually bites. The cap silently dropping the oldest
	 * items is a breach of the guarantee the whole system is built on -- every
	 * item gets a decision -- one level above where that guarantee is enforced,
	 * because scan coverage is measured against the manifest and a truncated
	 * manifest is fully covered by definition. So truncation has to be loud.
	 */
	onTruncated?: (info: TruncationInfo) => void;
}

const DEFAULT_MAX_ITEMS = 3000;

/**
 * Two days, because collection runs once a day and a publisher's clock is not
 * ours. An item published at 23:50 is collected by the next morning's run, by
 * which time a strict day window has already moved past it — so without this
 * sweep it is never judged on any day. Two days covers that crossing and
 * yesterday's releases without dragging in a stale archive.
 */
const DEFAULT_CATCH_UP_HOURS = 48;

/**
 * Builds the day's manifest from stored items and facts. Reading rather than
 * re-collecting is what makes every later stage retryable: a curator crash costs
 * a curator session, never another pass over eleven providers.
 *
 * The item set is the day's published items plus any older item that has never
 * been judged, back to `catchUpHours`. The second half exists because the two
 * clocks disagree: `published_at` belongs to the source, collection happens on
 * our schedule, and an item that falls between them was previously invisible to
 * the curator on every day — not rejected, never seen. The `not exists` guard
 * keeps the sweep idempotent: once an item has been judged ON ANOTHER DAY it is
 * never offered again.
 *
 * "On another day" and not "at all", because the manifest is two things at once:
 * the work to be done, and the set of item ids a story may cite. Excluding
 * everything already decided conflated them and made the manifest shrink as the
 * day progressed. The 2026-09-16 recovery is what exposed it -- the manifest fell
 * from 1626 to 537 to 263 while it ran, and `submit_materials` then rejected the
 * day's own stories for citing item ids that had silently left the manifest: 122
 * of 157 stories had no citable source item left. Any second run of a day whose
 * work came from the catch-up window hits this, so it is not specific to
 * recovery.
 *
 * Deciding an item today therefore keeps it in today's manifest. The sweep stays
 * idempotent where it matters -- `list_unseen_items` filters by recorded
 * decisions, so a decided item is never offered as work again -- while the
 * citable set stays fixed for the whole day.
 */
export async function buildManifestFromDb(options: BuildManifestOptions): Promise<DailyManifest> {
	const now = options.now ?? (() => new Date());
	const window = options.window ?? dayWindow(options.date);
	const limit = options.maxItems ?? DEFAULT_MAX_ITEMS;
	const catchUpHours = options.catchUpHours ?? DEFAULT_CATCH_UP_HOURS;
	const catchUpFrom = new Date(window.from.getTime() - catchUpHours * 60 * 60 * 1000);

	// Selected newest-first so the cap, when it bites, drops the oldest items
	// rather than the day's freshest; emitted oldest-first, as before.
	const itemRows = await options.sql<ItemRow[]>`
		with candidate as (
			select item_id, source_type, source_name, title, summary, content, url,
				published_at, metadata
			from normalized_items n
			where lineage = ${options.lineage}
				and (
					(
						published_at >= ${window.from.toISOString()}::timestamptz
						and published_at < ${window.to.toISOString()}::timestamptz
					)
					or (
						published_at >= ${catchUpFrom.toISOString()}::timestamptz
						and published_at < ${window.from.toISOString()}::timestamptz
						and not exists (
							select 1 from item_decisions d
							where d.lineage = n.lineage and d.item_id = n.item_id
								and d.date <> ${options.date}
						)
					)
				)
			order by published_at desc, item_id desc
			limit ${limit}
		)
		select item_id, source_type, source_name, title, summary, content, url,
			to_char(published_at at time zone 'utc', ${ISO_FMT}) as published_at, metadata
		from candidate
		order by published_at, item_id
	`;

	const items: NormalizedItem[] = itemRows.map(toItem);

	if (options.onTruncated && items.length >= limit) {
		// Only counted when the cap was reached, so the ordinary day pays nothing.
		// Rank with the selection's own order, so rn > limit is exactly what the cap cut.
		const cut = await options.sql<{ source_type: string; n: string; ids: string[] }[]>`
			select source_type, count(*)::text as n, (array_agg(item_id order by rn))[1:${DROPPED_IDS_MAX}] as ids
			from (
				select item_id, source_type,
					row_number() over (order by published_at desc, item_id desc) as rn
				from normalized_items n
				where lineage = ${options.lineage}
					and (
						(
							published_at >= ${window.from.toISOString()}::timestamptz
							and published_at < ${window.to.toISOString()}::timestamptz
						)
						or (
							published_at >= ${catchUpFrom.toISOString()}::timestamptz
							and published_at < ${window.from.toISOString()}::timestamptz
							and not exists (
								select 1 from item_decisions d
								where d.lineage = n.lineage and d.item_id = n.item_id
									and d.date <> ${options.date}
							)
						)
					)
			) ranked
			where rn > ${limit}
			group by source_type
		`;
		const dropped = cut.reduce((n, r) => n + Number(r.n), 0);
		if (dropped > 0) {
			options.onTruncated({
				candidates: items.length + dropped,
				kept: items.length,
				dropped,
				droppedBySourceType: Object.fromEntries(cut.map((r) => [r.source_type, Number(r.n)])),
				droppedIds: cut.flatMap((r) => r.ids).slice(0, DROPPED_IDS_MAX),
			});
		}
	}

	const factRows = await options.sql<FactRow[]>`
		select fact_id, kind, label, value, unit,
			to_char(as_of at time zone 'utc', ${ISO_FMT}) as as_of,
			source_item_id, previous_value, change_pct
		from structured_facts
		where lineage = ${options.lineage}
			and as_of >= ${window.from.toISOString()}::timestamptz
			and as_of < ${window.to.toISOString()}::timestamptz
		order by fact_id
	`;

	const facts: StructuredFact[] = factRows.map((r) => ({
		factId: r.fact_id,
		kind: r.kind as StructuredFact["kind"],
		label: r.label,
		value: r.value,
		unit: r.unit,
		asOf: r.as_of,
		sourceItemId: r.source_item_id,
		...(r.previous_value === null ? {} : { previousValue: r.previous_value }),
		...(r.change_pct === null ? {} : { changePct: r.change_pct }),
	}));

	// Parsed rather than cast: a schema drift in the store must fail here, where
	// it is diagnosable, not inside an agent tool.
	return DailyManifest.parse({
		date: options.date,
		generatedAt: now().toISOString(),
		items,
		facts,
	});
}
