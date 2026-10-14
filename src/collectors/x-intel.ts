import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Collector, CollectorContext, CollectorResult } from "./types.ts";
import { CollectedItem } from "./types.ts";

/*
 * x-intel mirror.
 *
 * x-intel is a sibling project that polls tracked X accounts and Hugging Face
 * organisations hourly into its own SQLite file. This collector reads that file
 * and nothing else: it opens it read-only, sets query_only, and never touches
 * x-intel's rows or its checkpoints. WAL databases are opened normally (never
 * `immutable`), so a writer committing mid-read is handled by SQLite itself.
 *
 * Everything x-intel stored is handed over (rows are held back for fifteen minutes so a run still in progress
 * has finished filling them in). Its own relevance scores (the
 * `findings` table) are written into the raw payload for audit and are
 * deliberately absent from `metadata`, which is what the Curator sees: ranking
 * stays the Curator's decision.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_DB_PATH = "../x-intel/data/xintel.db";

/**
 * How far behind the newest row the cursor still looks. A row x-intel commits
 * late (its first_seen_ts is stamped when the run starts, its commit happens
 * later) lands behind the cursor; re-reading this window finds it.
 */
const LOOKBACK_SECONDS = 6 * 3600;
/** x-intel runs hourly; three missed hours means the upstream has stalled. */
const STALE_AFTER_SECONDS = 3 * 3600;
/**
 * Rows younger than this are left for the next run. x-intel stamps first_seen_ts when a run starts and
 * fills a model's context length in a later step of the same run, so a read mid-run would store the row
 * without it and never refresh it. A run takes minutes; fifteen is a wide margin for the normal case.
 */
const SETTLE_SECONDS = 15 * 60;
/** A model first seen more than this long after its creation is not presented as a new release. */
const LATE_DISCOVERY_SECONDS = 14 * 86400;
const FETCH_CHUNK = 100;
const SUMMARY_MAX_CHARS = 1500;
const MEDIA_MAX = 8;
const TITLE_MAX_CHARS = 120;

type Kind = "posts" | "models";

const REQUIRED_COLUMNS: Record<string, readonly string[]> = {
	posts: [
		"id", "handle", "url", "text", "created_ts", "created_at_iso", "likes", "reposts", "replies", "views",
		"lang", "raw_json", "source", "first_seen_ts",
	],
	hf_models: [
		"repo_id", "org", "url", "kind", "created_ts", "last_modified_ts", "sha", "revisions", "base_model",
		"relation", "pipeline_tag", "library", "license", "gated", "params", "weights_gb", "context_length",
		"quant_formats_json", "tags_json", "downloads", "likes", "raw_json", "first_seen_ts", "analyzed_run_id",
	],
	findings: ["id", "run_id", "event_key", "title", "score", "post_ids_json", "model_ids_json", "created_ts"],
	runs: ["run_id", "started_ts", "finished_ts", "status"],
};

type Row = Record<string, unknown>;

/** Per-kind position: newest first_seen_ts handed over, plus the keys seen inside the lookback window. */
interface Mark {
	ts: number;
	/** `${first_seen_ts}:${id}` for every row consumed with ts >= ts - LOOKBACK_SECONDS. */
	seen: string[];
}
interface Cursor {
	v: 1;
	posts: Mark;
	models: Mark;
}

const EMPTY_MARK: Mark = { ts: 0, seen: [] };

function parseMark(raw: unknown): Mark {
	if (!raw || typeof raw !== "object") return { ...EMPTY_MARK, seen: [] };
	const { ts, seen } = raw as { ts?: unknown; seen?: unknown };
	return {
		ts: typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? ts : 0,
		seen: Array.isArray(seen) ? seen.filter((s): s is string => typeof s === "string") : [],
	};
}

/** A malformed cursor means "start over": the unique key on raw_items makes that safe. */
export function parseCursor(raw: string | undefined): Cursor {
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as { posts?: unknown; models?: unknown };
			return { v: 1, posts: parseMark(parsed.posts), models: parseMark(parsed.models) };
		} catch {
			// fall through
		}
	}
	return { v: 1, posts: parseMark(undefined), models: parseMark(undefined) };
}

const seenKey = (ts: number, id: string): string => `${ts}:${id}`;

function advance(mark: Mark, consumed: readonly { ts: number; id: string }[]): Mark {
	if (consumed.length === 0) return mark;
	const ts = Math.max(mark.ts, ...consumed.map((c) => c.ts));
	const floor = ts - LOOKBACK_SECONDS;
	const keep = (key: string): boolean => Number(key.slice(0, key.indexOf(":"))) >= floor;
	const seen = new Set([...mark.seen, ...consumed.map((c) => seenKey(c.ts, c.id))]);
	return { ts, seen: [...seen].filter(keep) };
}

function resolveDbPath(ctx: CollectorContext): string {
	const configured = ctx.sourceConfig.dbPath ?? DEFAULT_DB_PATH;
	return isAbsolute(configured) ? configured : resolve(REPO_ROOT, configured);
}

function openReadOnly(path: string): DatabaseSync {
	if (!existsSync(path)) throw new Error(`x-intel database not found at ${path}`);
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
		assertSchema(db);
	} catch (err) {
		db.close();
		throw err;
	}
	return db;
}

/** Fail by name rather than by a SQL error half way through a read: x-intel owns this schema, not us. */
function assertSchema(db: DatabaseSync): void {
	for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
		const have = new Set(
			(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
		);
		const missing = columns.filter((c) => !have.has(c));
		if (have.size === 0) throw new Error(`x-intel schema: table ${table} is missing`);
		if (missing.length > 0) throw new Error(`x-intel schema: ${table} lacks column(s) ${missing.join(", ")}`);
	}
}

interface Plan {
	/** Rows to hand over this run, oldest first. */
	take: { id: string; ts: number }[];
	alreadySeen: number;
	backlog: number;
}

/** Key and timestamp of every row inside the window, then the unseen ones in order; `limit` caps one run. */
function plan(db: DatabaseSync, kind: Kind, mark: Mark, limit: number, nowSeconds: number): Plan {
	const [idCol, table, extra] =
		kind === "posts"
			? ["id", "posts", ""]
			: // x-intel writes 'baseline' on any model it first sees already older than its lookback. Only the
				// ones from an organisation's first ingest are the existing catalogue; a baseline-marked model
				// first seen later (a private repo made public, say) is a release and is handed over.
				[
					"repo_id",
					"hf_models",
					`AND NOT (analyzed_run_id IS 'baseline' AND first_seen_ts =
						(SELECT MIN(h2.first_seen_ts) FROM hf_models h2 WHERE h2.org IS hf_models.org))`,
				];
	const rows = db
		.prepare(
			// shortcut: no index on the expression; both tables hold thousands of rows, add one if that changes.
			`SELECT ${idCol} AS id, COALESCE(first_seen_ts, created_ts, 0) AS ts FROM ${table}
			 WHERE COALESCE(first_seen_ts, created_ts, 0) >= ? AND COALESCE(first_seen_ts, created_ts, 0) <= ? ${extra}
			 ORDER BY ts, id`,
		)
		.all(Math.max(0, mark.ts - LOOKBACK_SECONDS), nowSeconds - SETTLE_SECONDS) as { id: string; ts: number }[];
	const seen = new Set(mark.seen);
	const unseen = rows.filter((r) => !seen.has(seenKey(r.ts, r.id)));
	return {
		take: unseen.slice(0, limit),
		alreadySeen: rows.length - unseen.length,
		backlog: Math.max(0, unseen.length - limit),
	};
}

function fetchRows(db: DatabaseSync, kind: Kind, ids: readonly string[]): Map<string, Row> {
	const [table, idCol] = kind === "posts" ? ["posts", "id"] : ["hf_models", "repo_id"];
	const byId = new Map<string, Row>();
	for (let i = 0; i < ids.length; i += FETCH_CHUNK) {
		const chunk = ids.slice(i, i + FETCH_CHUNK);
		const marks = chunk.map(() => "?").join(",");
		const rows = db.prepare(`SELECT * FROM ${table} WHERE ${idCol} IN (${marks})`).all(...chunk) as Row[];
		for (const row of rows) byId.set(String(row[idCol]), row);
	}
	return byId;
}

interface FindingRef {
	id: unknown;
	runId: unknown;
	eventKey: unknown;
	title: unknown;
	score: unknown;
	createdTs: unknown;
}

/** x-intel's verdicts, indexed by the posts/models they cite. Audit only; see the header comment. */
function loadFindings(db: DatabaseSync): Map<string, FindingRef[]> {
	const out = new Map<string, FindingRef[]>();
	const rows = db
		.prepare("SELECT id, run_id, event_key, title, score, created_ts, post_ids_json, model_ids_json FROM findings")
		.all() as Row[];
	for (const row of rows) {
		const ref: FindingRef = {
			id: row["id"], runId: row["run_id"], eventKey: row["event_key"], title: row["title"],
			score: row["score"], createdTs: row["created_ts"],
		};
		for (const column of ["post_ids_json", "model_ids_json"]) {
			for (const id of jsonStrings(row[column])) {
				const key = `${column === "post_ids_json" ? "post" : "model"}:${id}`;
				out.set(key, [...(out.get(key) ?? []), ref]);
			}
		}
	}
	return out;
}

function jsonStrings(value: unknown): string[] {
	if (typeof value !== "string" || value === "") return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function jsonOrNull(value: unknown): unknown {
	if (typeof value !== "string" || value === "") return null;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return null;
	}
}

/** Cut to `max` code points (not UTF-16 units, which can split an emoji), ending in an ellipsis when cut. */
function clip(text: string, max: number): string {
	const chars = Array.from(text);
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
const isoOfSeconds = (v: unknown): string | undefined => {
	const n = num(v);
	return n === undefined || n <= 0 ? undefined : new Date(n * 1000).toISOString();
};

/**
 * Image/video attachments as plain https links. The bytes are not copied: the links live in the raw payload
 * anyway, the Curator has no tool that opens an image, and a pbs.twimg.com URL is the post's own asset.
 */
function mediaOf(upstream: { media?: { all?: unknown } } | null): Row[] {
	const all = upstream?.media?.all;
	if (!Array.isArray(all)) return [];
	return all
		.filter((m): m is Row => !!m && typeof m === "object" && typeof (m as Row)["url"] === "string")
		.filter((m) => String(m["url"]).startsWith("https://"))
		.slice(0, MEDIA_MAX)
		.map((m) => {
			const out: Row = { type: str(m["type"]) ?? "unknown", url: m["url"] };
			for (const k of ["thumbnail_url", "width", "height", "duration"]) if (m[k] !== undefined && m[k] !== null) out[k] = m[k];
			return out;
		});
}

function withoutRaw(row: Row): Row {
	const { raw_json: _raw, ...rest } = row;
	return rest;
}

function provenance(table: string, key: string, row: Row, syncedAt: string, dbPath: string): Row {
	return {
		origin: "x-intel",
		table,
		key,
		firstSeenAt: isoOfSeconds(row["first_seen_ts"]) ?? null,
		syncedAt,
		database: dbPath.slice(dbPath.lastIndexOf("/") + 1),
	};
}

function postToItem(
	row: Row, findings: Map<string, FindingRef[]>, syncedAt: string, dbPath: string,
): CollectedItem | undefined {
	const id = String(row["id"]);
	const handle = str(row["handle"]);
	const upstream = jsonOrNull(row["raw_json"]) as { raw_text?: { text?: unknown }; media?: { all?: unknown } } | null;
	// A link- or media-only post has an empty `text`; the bare link survives in the upstream payload. It is
	// still a post an official account chose to make, so it is kept rather than judged unreadable here.
	const text = str(row["text"]) ?? str(upstream?.raw_text?.text);
	const hasText = text !== undefined;
	const shown = text ?? "(no text; open the post)";
	const fetchedAt = isoOfSeconds(row["first_seen_ts"]) ?? syncedAt;
	const iso = str(row["created_at_iso"]);
	const publishedAt =
		(iso !== undefined && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString() : undefined) ??
		isoOfSeconds(row["created_ts"]) ?? fetchedAt;
	const firstLine = shown.replace(/\s+/g, " ").trim();
	const url = str(row["url"]) ?? (handle ? `https://x.com/${handle}/status/${id}` : undefined);
	const metrics = Object.fromEntries(
		(["likes", "reposts", "replies", "views"] as const).flatMap((k) => {
			const v = num(row[k]);
			return v === undefined ? [] : [[k, v]];
		}),
	);
	return CollectedItem.parse({
		sourceType: "x-intel",
		sourceName: handle === undefined ? "X" : `X @${handle}`,
		externalId: `x:${id}`,
		title: hasText ? clip(firstLine, TITLE_MAX_CHARS) : `${handle === undefined ? "" : `@${handle} 的`}貼文（無文字）`,
		summary: clip(shown, SUMMARY_MAX_CHARS),
		body: shown,
		...(url === undefined ? {} : { url }),
		...(handle === undefined ? {} : { author: handle }),
		publishedAt,
		metadata: {
			platform: "x",
			postId: id,
			hasText,
			media: mediaOf(upstream),
			...(handle === undefined ? {} : { handle }),
			trackedAccount: str(row["source"])?.startsWith("acct:") ? str(row["source"])!.slice(5) : null,
			lang: str(row["lang"]) ?? null,
			...metrics,
		},
		raw: {
			externalId: `x:${id}`,
			fetchedAt,
			body: {
				provenance: provenance("posts", id, row, syncedAt, dbPath),
				row: withoutRaw(row),
				upstream,
				xIntelFindings: findings.get(`post:${id}`) ?? [],
			},
		},
	});
}

function modelSummary(row: Row): string {
	const repo = String(row["repo_id"]);
	const kind = str(row["kind"]) === "quantized" ? "Quantized model" : "Model";
	const facts: string[] = [];
	const params = num(row["params"]);
	if (params !== undefined && params > 0) facts.push(`${(params / 1e9).toFixed(1)}B parameters`);
	const gb = num(row["weights_gb"]);
	if (gb !== undefined && gb > 0) facts.push(`${gb.toFixed(1)} GB of weights`);
	const ctx = num(row["context_length"]);
	if (ctx !== undefined && ctx > 0) facts.push(`${ctx} token context`);
	const license = str(row["license"]);
	if (license) facts.push(`license ${license}`);
	const base = str(row["base_model"]);
	if (base) facts.push(`${str(row["relation"]) ?? "derived"} from ${base}`);
	const task = str(row["pipeline_tag"]);
	if (task) facts.push(`task ${task}`);
	const library = str(row["library"]);
	if (library) facts.push(`library ${library}`);
	const quants = jsonStrings(row["quant_formats_json"]);
	if (quants.length > 0) facts.push(`quantizations ${quants.join(", ")}`);
	return `${kind} ${repo} published on Hugging Face by ${str(row["org"]) ?? "an unknown organisation"}${
		facts.length > 0 ? `: ${facts.join("; ")}.` : "."
	}`;
}

function modelToItem(
	row: Row, findings: Map<string, FindingRef[]>, syncedAt: string, dbPath: string,
): CollectedItem | undefined {
	const repo = str(row["repo_id"]);
	if (repo === undefined) return undefined;
	const fetchedAt = isoOfSeconds(row["first_seen_ts"]) ?? syncedAt;
	// publishedAt is when x-intel first saw the model public, not the repo's creation date: a repo made
	// public days after it was created would otherwise sit outside every daily window and never reach the
	// Curator. The creation date stays in metadata for the Curator to weigh.
	const publishedAt = fetchedAt;
	const quantized = str(row["kind"]) === "quantized";
	const org = str(row["org"]);
	// A model created long before x-intel first saw it (its first import of an org only sees the ~100 most
	// recently modified repos, so an old repo with a fresh commit lands here) is not announced as new.
	const createdTs = num(row["created_ts"]);
	const firstSeenTs = num(row["first_seen_ts"]);
	const lateDiscovery = createdTs !== undefined && firstSeenTs !== undefined && firstSeenTs - createdTs > LATE_DISCOVERY_SECONDS;
	const summary = modelSummary(row);
	return CollectedItem.parse({
		sourceType: "x-intel",
		sourceName: org === undefined ? "Hugging Face" : `Hugging Face · ${org}`,
		externalId: `hf:${repo}`,
		title: `${repo}（Hugging Face ${lateDiscovery ? "模型" : quantized ? "新量化模型" : "新模型"}）`,
		summary,
		body: summary,
		url: str(row["url"]) ?? `https://huggingface.co/${repo}`,
		...(str(row["org"]) === undefined ? {} : { author: str(row["org"]) }),
		publishedAt,
		metadata: {
			platform: "huggingface",
			repoId: repo,
			org: str(row["org"]) ?? null,
			kind: str(row["kind"]) ?? null,
			createdAt: isoOfSeconds(row["created_ts"]) ?? null,
			lateDiscovery,
			lastModifiedAt: isoOfSeconds(row["last_modified_ts"]) ?? null,
			relation: str(row["relation"]) ?? null,
			baseModel: str(row["base_model"]) ?? null,
			pipelineTag: str(row["pipeline_tag"]) ?? null,
			library: str(row["library"]) ?? null,
			license: str(row["license"]) ?? null,
			gated: row["gated"] === 1,
			params: num(row["params"]) ?? null,
			weightsGb: num(row["weights_gb"]) ?? null,
			contextLength: num(row["context_length"]) ?? null,
			quantFormats: jsonStrings(row["quant_formats_json"]),
			downloads: num(row["downloads"]) ?? null,
			likes: num(row["likes"]) ?? null,
			revisions: num(row["revisions"]) ?? null,
		},
		raw: {
			externalId: `hf:${repo}`,
			fetchedAt,
			body: {
				provenance: provenance("hf_models", repo, row, syncedAt, dbPath),
				row: withoutRaw(row),
				upstream: jsonOrNull(row["raw_json"]),
				xIntelFindings: findings.get(`model:${repo}`) ?? [],
			},
		},
	});
}

/**
 * How long ago x-intel last finished a run that read something, and how its latest settled run ended;
 * undefined when it has never settled one; ageSeconds is undefined when no run has read anything. 'running' (a collect that crashed after upserting its row)
 * and 'locked' are not proof of life, so they never count towards the age or the status.
 */
function upstreamState(
	db: DatabaseSync, nowSeconds: number,
): { ageSeconds: number | undefined; status: string | undefined } | undefined {
	const good = db
		.prepare("SELECT MAX(finished_ts) AS t FROM runs WHERE status IN ('ok_new', 'ok_empty', 'partial')")
		.get() as { t?: number | null } | undefined;
	const latest = db
		.prepare(
			"SELECT status FROM runs WHERE status NOT IN ('running', 'locked') ORDER BY COALESCE(finished_ts, started_ts) DESC LIMIT 1",
		)
		.get() as { status?: string | null } | undefined;
	const ageSeconds = typeof good?.t === "number" ? nowSeconds - good.t : undefined;
	return ageSeconds === undefined && latest === undefined ? undefined : { ageSeconds, status: latest?.status ?? undefined };
}

export class XIntelCollector implements Collector {
	readonly id = "x-intel";
	readonly sourceType = "x-intel" as const;
	readonly requiredSecrets: readonly string[] = [];

	async check(ctx: CollectorContext): Promise<{ ok: boolean; detail: string }> {
		try {
			const db = openReadOnly(resolveDbPath(ctx));
			try {
				const posts = (db.prepare("SELECT count(*) AS n FROM posts").get() as { n: number }).n;
				const models = (db.prepare("SELECT count(*) AS n FROM hf_models").get() as { n: number }).n;
				return { ok: true, detail: `x-intel readable: ${posts} post(s), ${models} model(s)` };
			} finally {
				db.close();
			}
		} catch (err) {
			return { ok: false, detail: (err as Error).message };
		}
	}

	async collect(ctx: CollectorContext): Promise<CollectorResult> {
		const started = ctx.now();
		const startedAt = started.toISOString();
		const dbPath = resolveDbPath(ctx);
		const warnings: string[] = [];
		const finish = (r: Partial<CollectorResult> & Pick<CollectorResult, "health" | "items">): CollectorResult => {
			const finishedAt = ctx.now().toISOString();
			return {
				collectorId: this.id,
				facts: [],
				itemsFetched: r.items.length,
				warnings,
				startedAt,
				finishedAt,
				latencyMs: Date.parse(finishedAt) - Date.parse(startedAt),
				...r,
			};
		};

		// Degrade, never fail: a missing or locked database costs this source, not the day, and no cursor
		// is returned so the next run starts from the same place.
		let db: DatabaseSync;
		try {
			db = openReadOnly(dbPath);
		} catch (err) {
			return finish({ health: "DEGRADED", items: [], error: (err as Error).message });
		}

		try {
			const cursor = parseCursor(ctx.cursor);
			const nowSeconds = Math.floor(started.getTime() / 1000);
			const limit = Math.max(1, ctx.sourceConfig.pageSize);
			const findings = loadFindings(db);
			const items: CollectedItem[] = [];
			const counts: Record<Kind, { emitted: number; alreadySeen: number; backlog: number; dropped: number }> = {
				posts: { emitted: 0, alreadySeen: 0, backlog: 0, dropped: 0 },
				models: { emitted: 0, alreadySeen: 0, backlog: 0, dropped: 0 },
			};
			const next: Cursor = { v: 1, posts: cursor.posts, models: cursor.models };

			for (const kind of ["posts", "models"] as const) {
				const p = plan(db, kind, cursor[kind], limit, nowSeconds);
				const rows = fetchRows(db, kind, p.take.map((t) => t.id));
				const convert = kind === "posts" ? postToItem : modelToItem;
				for (const t of p.take) {
					const row = rows.get(t.id);
					const item = row === undefined ? undefined : convert(row, findings, startedAt, dbPath);
					if (item === undefined) {
						counts[kind].dropped += 1;
						warnings.push(`dropped ${kind} ${t.id}: missing or unreadable content (invalid payload)`);
						continue;
					}
					items.push(item);
					counts[kind].emitted += 1;
				}
				counts[kind].alreadySeen = p.alreadySeen;
				counts[kind].backlog = p.backlog;
				// Dropped rows count as consumed: they are corrupt, and re-reading them forever helps no one.
				next[kind] = advance(cursor[kind], p.take);
			}

			let health: CollectorResult["health"] = "OK";
			const upstream = upstreamState(db, nowSeconds);
			if (upstream === undefined) {
				health = "DEGRADED";
				warnings.push("x-intel has no run recorded: the upstream has never completed a poll");
			} else if (upstream.status === "api_failed") {
				// A finished run that read nothing: the hourly job is alive but its X source is down, which
				// "nothing new" (quiet is allowed for this source) would otherwise hide.
				health = "DEGRADED";
				warnings.push("x-intel's latest run failed to read X (api_failed): new posts are not arriving");
			} else if (upstream.ageSeconds === undefined) {
				health = "DEGRADED";
				warnings.push("x-intel has no run recorded: the upstream has never completed a poll");
			} else if (upstream.ageSeconds > STALE_AFTER_SECONDS) {
				health = "DEGRADED";
				warnings.push(`x-intel last ran ${(upstream.ageSeconds / 3600).toFixed(1)}h ago: the upstream hourly job looks stalled`);
			}
			const backlog = counts.posts.backlog + counts.models.backlog;
			if (backlog > 0) warnings.push(`backlog: ${backlog} x-intel row(s) left for the next run (pageSize=${limit} per kind)`);

			const chars = items.reduce((n, i) => n + i.title.length + i.summary.length, 0);
			const elapsedMs = ctx.now().getTime() - started.getTime();
			const stats = { ...counts, chars, approxTokens: Math.ceil(chars / 4), elapsedMs };
			ctx.log("x-intel read", stats);
			warnings.push(
				`x-intel: posts ${counts.posts.emitted} new / ${counts.posts.alreadySeen} already seen, ` +
					`models ${counts.models.emitted} new / ${counts.models.alreadySeen} already seen, ` +
					`~${stats.approxTokens} tokens of text`,
			);

			return finish({ health, items, cursor: JSON.stringify(next) });
		} catch (err) {
			return finish({ health: "DEGRADED", items: [], error: `x-intel read failed: ${(err as Error).message}` });
		} finally {
			db.close();
		}
	}
}
