import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XIntelCollector, parseCursor } from "../src/collectors/x-intel.ts";
import type { CollectorContext } from "../src/collectors/types.ts";
import { UNTRUSTED_EXTERNAL_CONTENT } from "../src/collectors/types.ts";
import { createSql, type Sql } from "../src/db/client.ts";
import { getNormalizedItem, upsertNormalizedItems, upsertRawItems } from "../src/db/items.ts";
import { migrate } from "../src/db/migrate.ts";
import { announceSkip, probeDatabase, purgeLineage, testLineage } from "../src/db/test-support.ts";
import { itemIdFor, toNormalizedItem } from "../src/pipeline/collection.ts";

const probe = await probeDatabase();
announceSkip("collector-x-intel", probe);

// The same DDL x-intel creates (x-intel/src/xintel/db.py); the collector refuses a database that drifts from it.
const DDL = `
CREATE TABLE posts(id TEXT PRIMARY KEY, handle TEXT, url TEXT, text TEXT, created_ts INTEGER, created_at_iso TEXT,
  likes INTEGER, reposts INTEGER, replies INTEGER, views INTEGER, lang TEXT, raw_json TEXT, source TEXT,
  first_seen_ts INTEGER, analyzed_run_id TEXT);
CREATE TABLE hf_models(repo_id TEXT PRIMARY KEY, org TEXT, url TEXT, kind TEXT, created_ts INTEGER,
  last_modified_ts INTEGER, sha TEXT, revisions INTEGER DEFAULT 0, base_model TEXT, relation TEXT,
  pipeline_tag TEXT, library TEXT, license TEXT, gated INTEGER, params INTEGER, weights_gb REAL,
  context_length INTEGER, quant_formats_json TEXT, tags_json TEXT, downloads INTEGER, likes INTEGER,
  raw_json TEXT, first_seen_ts INTEGER, analyzed_run_id TEXT);
CREATE TABLE findings(id INTEGER PRIMARY KEY, run_id TEXT, event_key TEXT, title TEXT, score INTEGER,
  summary TEXT, impact TEXT, urls_json TEXT, post_ids_json TEXT, created_ts INTEGER, model_ids_json TEXT,
  specs_json TEXT);
CREATE TABLE runs(run_id TEXT PRIMARY KEY, started_ts INTEGER, finished_ts INTEGER, status TEXT, stage TEXT,
  new_posts INTEGER, errors_json TEXT, report_path TEXT);
CREATE TABLE checkpoints(source TEXT PRIMARY KEY, last_ts INTEGER, updated_ts INTEGER);
`;

const NOW = new Date("2026-10-14T16:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

let dir: string;
let dbPath: string;

function seed(sql: string, ...params: (string | number | null)[]): void {
	const db = new DatabaseSync(dbPath);
	db.prepare(sql).run(...params);
	db.close();
}

function addPost(id: string, firstSeen: number, text: string | null = `post ${id} about a model`): void {
	seed(
		`INSERT INTO posts(id, handle, url, text, created_ts, created_at_iso, likes, reposts, replies, views, lang,
		  raw_json, source, first_seen_ts, analyzed_run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
		id, "someone", `https://x.com/someone/status/${id}`, text, firstSeen - 60,
		new Date((firstSeen - 60) * 1000).toISOString(), 3, 1, 0, 100, "en", JSON.stringify({ id }), "acct:AnthropicAI",
		firstSeen,
	);
}

function addModel(repo: string, firstSeen: number, analyzed: string | null = null, kind = "new_model"): void {
	seed(
		`INSERT INTO hf_models(repo_id, org, url, kind, created_ts, last_modified_ts, params, weights_gb, context_length,
		  license, quant_formats_json, first_seen_ts, analyzed_run_id, raw_json)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		repo, repo.split("/")[0]!, `https://huggingface.co/${repo}`, kind, firstSeen - 3600, firstSeen - 60,
		27_000_000_000, 54.2, 262144, "apache-2.0", JSON.stringify(["gguf"]), firstSeen, analyzed, JSON.stringify({ id: repo }),
	);
}

function addRun(finished: number, status = "ok_new"): void {
	seed(
		"INSERT INTO runs(run_id, started_ts, finished_ts, status) VALUES (?,?,?,?)",
		`r${finished}${status}`, finished - 60, status === "running" ? null : finished, status,
	);
}

function makeCtx(overrides: Partial<CollectorContext> & { pageSize?: number } = {}): CollectorContext {
	const { pageSize, ...rest } = overrides;
	return {
		since: new Date("2026-10-13T00:00:00Z"),
		now: () => NOW,
		secret: async () => {
			throw new Error("no secrets needed");
		},
		hasSecret: async () => false,
		watchlists: { github_repos: [], sec_companies: [], crypto_assets: [], fred_series: [], subreddits: [], youtube_channels: [], arxiv_categories: [] },
		sourceConfig: { enabled: true, rateLimitPerMinute: 60, timeoutMs: 10_000, pageSize: pageSize ?? 300, requiredSecrets: [], dbPath },
		config: async () => undefined,
		fetch: (() => {
			throw new Error("x-intel must not use the network");
		}) as unknown as typeof fetch,
		log: () => {},
		...rest,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "xintel-test-"));
	dbPath = join(dir, "xintel.db");
	const db = new DatabaseSync(dbPath);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec(DDL);
	db.close();
	addRun(NOW_S - 600);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("XIntelCollector", () => {
	it("maps posts and models to untrusted items with provenance, and excludes baseline models", async () => {
		addPost("100", NOW_S - 3000);
		addModel("Qwen/Qwen3.8-27B", NOW_S - 3000);
		addModel("old-org/Catalogue-7B", NOW_S - 3000, "baseline");
		const result = await new XIntelCollector().collect(makeCtx());

		expect(result.health).toBe("OK");
		expect(result.items.map((i) => i.externalId).sort()).toEqual(["hf:Qwen/Qwen3.8-27B", "x:100"]);
		for (const item of result.items) {
			expect(item.sourceType).toBe("x-intel");
			expect(item.trust).toBe(UNTRUSTED_EXTERNAL_CONTENT);
			expect(Date.parse(item.publishedAt)).not.toBeNaN();
			expect(Date.parse(item.raw.fetchedAt)).not.toBeNaN();
		}
		const post = result.items.find((i) => i.externalId === "x:100")!;
		expect(post.url).toBe("https://x.com/someone/status/100");
		expect(post.metadata).toMatchObject({ platform: "x", handle: "someone", trackedAccount: "AnthropicAI", likes: 3 });
		const body = post.raw.body as { provenance: Record<string, unknown>; upstream: unknown; row: Record<string, unknown> };
		expect(body.provenance).toMatchObject({ origin: "x-intel", table: "posts", key: "100", database: "xintel.db" });
		expect(body.upstream).toEqual({ id: "100" });
		expect(body.row).not.toHaveProperty("raw_json");

		const model = result.items.find((i) => i.externalId === "hf:Qwen/Qwen3.8-27B")!;
		expect(model.url).toBe("https://huggingface.co/Qwen/Qwen3.8-27B");
		expect(model.summary).toContain("27.0B parameters");
		expect(model.summary).toContain("262144 token context");
		expect(model.metadata).toMatchObject({ platform: "huggingface", params: 27_000_000_000, contextLength: 262144 });
	});

	it("keeps x-intel's scores in the raw payload only, never in what the Curator sees", async () => {
		addPost("100", NOW_S - 3000);
		addModel("Qwen/Qwen3.8-27B", NOW_S - 3000);
		seed(
			"INSERT INTO findings(run_id, event_key, title, score, post_ids_json, model_ids_json, created_ts) VALUES (?,?,?,?,?,?,?)",
			"r1", "evt-1", "Big thing", 91, JSON.stringify(["100"]), JSON.stringify(["Qwen/Qwen3.8-27B"]), NOW_S - 100,
		);
		const result = await new XIntelCollector().collect(makeCtx());

		for (const item of result.items) {
			const seen = JSON.stringify({ title: item.title, summary: item.summary, body: item.body, metadata: item.metadata });
			expect(seen).not.toContain("evt-1");
			expect(seen).not.toContain("91");
			const audit = (item.raw.body as { xIntelFindings: { score: number; eventKey: string }[] }).xIntelFindings;
			expect(audit).toHaveLength(1);
			expect(audit[0]).toMatchObject({ score: 91, eventKey: "evt-1" });
		}
	});

	it("does not filter by x-intel's scores: unscored and low-scored rows are all handed over", async () => {
		for (let i = 0; i < 5; i++) addPost(`p${i}`, NOW_S - 3000 + i);
		seed(
			"INSERT INTO findings(run_id, event_key, title, score, post_ids_json, created_ts) VALUES (?,?,?,?,?,?)",
			"r1", "low", "Low", 12, JSON.stringify(["p0"]), NOW_S,
		);
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.items).toHaveLength(5);
	});

	it("is incremental: a second run with the returned cursor emits nothing, a new row emits only itself", async () => {
		addPost("1", NOW_S - 3000);
		addPost("2", NOW_S - 3000); // same first_seen_ts as 1: a timestamp alone cannot be the cursor
		const first = await new XIntelCollector().collect(makeCtx());
		expect(first.items).toHaveLength(2);

		const again = await new XIntelCollector().collect(makeCtx({ cursor: first.cursor! }));
		expect(again.items).toHaveLength(0);
		expect(again.warnings.join("\n")).toContain("2 already seen");

		addPost("3", NOW_S - 1000);
		const next = await new XIntelCollector().collect(makeCtx({ cursor: again.cursor! }));
		expect(next.items.map((i) => i.externalId)).toEqual(["x:3"]);
	});

	it("picks up a row committed late behind the cursor, and does not repeat the rest", async () => {
		addPost("1", NOW_S - 3000);
		addPost("2", NOW_S - 2000);
		const first = await new XIntelCollector().collect(makeCtx());
		addPost("late", NOW_S - 2500); // stamped before what we already consumed, committed after
		const next = await new XIntelCollector().collect(makeCtx({ cursor: first.cursor! }));
		expect(next.items.map((i) => i.externalId)).toEqual(["x:late"]);
	});

	it("re-reading with no cursor (cursor lost) yields the same stable ids, so the unique key dedupes", async () => {
		addPost("1", NOW_S - 3000);
		const a = await new XIntelCollector().collect(makeCtx());
		const b = await new XIntelCollector().collect(makeCtx({ cursor: "not json" }));
		expect(b.items.map((i) => i.externalId)).toEqual(a.items.map((i) => i.externalId));
	});

	it("drains a large backlog in batches without dropping anything, in order, across restarts", async () => {
		for (let i = 0; i < 7; i++) addPost(`p${i}`, NOW_S - 5000 + i * 10);
		const collector = new XIntelCollector();
		const got: string[] = [];
		let cursor: string | undefined;
		const sizes: number[] = [];
		for (let run = 0; run < 5; run++) {
			const r = await collector.collect(makeCtx({ pageSize: 3, ...(cursor ? { cursor } : {}) }));
			got.push(...r.items.map((i) => i.externalId));
			sizes.push(r.items.length);
			if (run === 0) expect(r.warnings.join("\n")).toContain("backlog: 4");
			cursor = r.cursor;
		}
		expect(sizes).toEqual([3, 3, 1, 0, 0]);
		expect(got).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6"].map((p) => `x:${p}`));
	});

	it("keeps a link-only post: falls back to the upstream raw text, then to a placeholder, and drops nothing", async () => {
		addPost("linkonly", NOW_S - 3000, "");
		seed(
			"UPDATE posts SET raw_json = ? WHERE id = 'linkonly'",
			JSON.stringify({ raw_text: { text: "https://t.co/abc" } }),
		);
		addPost("bare", NOW_S - 2900, "");
		seed("UPDATE posts SET raw_json = NULL WHERE id = 'bare'");
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.items.map((i) => i.externalId).sort()).toEqual(["x:bare", "x:linkonly"]);
		const linkOnly = result.items.find((i) => i.externalId === "x:linkonly")!;
		expect(linkOnly.summary).toBe("https://t.co/abc");
		expect(linkOnly.metadata).toMatchObject({ hasText: true });
		const bare = result.items.find((i) => i.externalId === "x:bare")!;
		expect(bare.summary).toContain("no text");
		expect(bare.title).toBe("@someone 的貼文（無文字）");
		expect(bare.sourceName).toBe("X @someone");
		expect(bare.metadata).toMatchObject({ hasText: false });
		expect(bare.url).toBe("https://x.com/someone/status/bare");
		expect(result.warnings.join("\n")).not.toContain("dropped");
	});

	it("carries image and video links in metadata (links only, https only, bounded) and keeps the full payload raw", async () => {
		addPost("pic", NOW_S - 3000);
		const media = [
			{ type: "photo", id: "1", url: "https://pbs.twimg.com/media/a.jpg?name=orig", width: 10, height: 20 },
			{ type: "video", id: "2", url: "https://video.twimg.com/v.mp4", thumbnail_url: "https://pbs.twimg.com/t.jpg", duration: 12 },
			{ type: "photo", id: "3", url: "http://insecure.example/x.jpg" },
			{ type: "photo", id: "4" },
		];
		seed("UPDATE posts SET raw_json = ? WHERE id = 'pic'", JSON.stringify({ media: { all: media } }));
		addPost("plain", NOW_S - 2900);
		const result = await new XIntelCollector().collect(makeCtx());
		const pic = result.items.find((i) => i.externalId === "x:pic")!;
		expect(pic.metadata["media"]).toEqual([
			{ type: "photo", url: "https://pbs.twimg.com/media/a.jpg?name=orig", width: 10, height: 20 },
			{ type: "video", url: "https://video.twimg.com/v.mp4", thumbnail_url: "https://pbs.twimg.com/t.jpg", duration: 12 },
		]);
		expect((pic.raw.body as { upstream: { media: { all: unknown[] } } }).upstream.media.all).toHaveLength(4);
		expect(result.items.find((i) => i.externalId === "x:plain")!.metadata["media"]).toEqual([]);
	});

	it("never writes to the x-intel database", async () => {
		addPost("1", NOW_S - 3000);
		const before = new DatabaseSync(dbPath, { readOnly: true });
		const snapshot = JSON.stringify(before.prepare("SELECT * FROM posts").all());
		const checkpoints = JSON.stringify(before.prepare("SELECT * FROM checkpoints").all());
		before.close();
		await new XIntelCollector().collect(makeCtx());
		const after = new DatabaseSync(dbPath, { readOnly: true });
		expect(JSON.stringify(after.prepare("SELECT * FROM posts").all())).toBe(snapshot);
		expect(JSON.stringify(after.prepare("SELECT * FROM checkpoints").all())).toBe(checkpoints);
		after.close();
	});

	it("reads while a writer holds an open WAL transaction", async () => {
		addPost("1", NOW_S - 3000);
		const writer = new DatabaseSync(dbPath);
		writer.exec("BEGIN IMMEDIATE");
		writer.prepare("UPDATE posts SET likes = 9 WHERE id = '1'").run();
		try {
			const result = await new XIntelCollector().collect(makeCtx());
			expect(result.health).toBe("OK");
			expect(result.items).toHaveLength(1);
		} finally {
			writer.exec("ROLLBACK");
			writer.close();
		}
	});

	it("reports DEGRADED with no cursor and no throw when the database is missing", async () => {
		rmSync(dbPath);
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.items).toHaveLength(0);
		expect(result.cursor).toBeUndefined();
		expect(result.error).toContain("not found");
		expect((await new XIntelCollector().check(makeCtx())).ok).toBe(false);
	});

	it("reports DEGRADED when the file is not a database", async () => {
		writeFileSync(dbPath, "this is not sqlite");
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.cursor).toBeUndefined();
	});

	it("reports DEGRADED naming the column when x-intel's schema drifts", async () => {
		seed("ALTER TABLE posts RENAME COLUMN first_seen_ts TO seen_ts");
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.error).toContain("posts lacks column(s) first_seen_ts");
		expect(result.cursor).toBeUndefined();
	});

	it("reports DEGRADED when permission is denied", async () => {
		// Root bypasses file modes; the check is meaningful for the normal user only.
		if (process.getuid?.() === 0) return;
		chmodSync(dbPath, 0o000);
		try {
			const result = await new XIntelCollector().collect(makeCtx());
			expect(result.health).toBe("DEGRADED");
			expect(result.items).toHaveLength(0);
			expect(result.cursor).toBeUndefined();
		} finally {
			chmodSync(dbPath, 0o600);
		}
	});

	it("still delivers the rows but flags DEGRADED when the upstream hourly job has stalled", async () => {
		seed("DELETE FROM runs");
		addRun(NOW_S - 5 * 3600);
		addPost("1", NOW_S - 6 * 3600);
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.items).toHaveLength(1);
		expect(result.warnings.join("\n")).toContain("stalled");
	});

	it("treats a malformed cursor as no cursor", () => {
		expect(parseCursor("{{{")).toEqual({ v: 1, posts: { ts: 0, seen: [] }, models: { ts: 0, seen: [] } });
		expect(parseCursor(undefined).posts.ts).toBe(0);
	});

	it("bounds the cursor: seen keys outside the lookback window are pruned", async () => {
		addPost("old", NOW_S - 20 * 3600);
		addPost("new", NOW_S - 1000);
		const result = await new XIntelCollector().collect(makeCtx());
		const cursor = parseCursor(result.cursor);
		expect(cursor.posts.seen).toEqual([`${NOW_S - 1000}:new`]);
	});
});

describe("XIntelCollector review fixes", () => {
	it("holds back rows younger than the settle window so a run still filling them in is not read half-done", async () => {
		addPost("fresh", NOW_S - 100);
		addPost("settled", NOW_S - 3000);
		const early = await new XIntelCollector().collect(makeCtx());
		expect(early.items.map((i) => i.externalId)).toEqual(["x:settled"]);
		const later = await new XIntelCollector().collect(
			makeCtx({ cursor: early.cursor!, now: () => new Date(NOW.getTime() + 20 * 60 * 1000) }),
		);
		expect(later.items.map((i) => i.externalId)).toEqual(["x:fresh"]);
	});

	it("batches correctly when every row shares one first_seen_ts (x-intel stamps one value per run)", async () => {
		for (let i = 0; i < 7; i++) addPost(`s${i}`, NOW_S - 3000);
		const collector = new XIntelCollector();
		const got: string[] = [];
		let cursor: string | undefined;
		const sizes: number[] = [];
		for (let run = 0; run < 4; run++) {
			const r = await collector.collect(makeCtx({ pageSize: 3, ...(cursor ? { cursor } : {}) }));
			got.push(...r.items.map((i) => i.externalId));
			sizes.push(r.items.length);
			cursor = r.cursor;
		}
		expect(sizes).toEqual([3, 3, 1, 0]);
		expect(new Set(got).size).toBe(7);
	});

	it("keeps the posts and models cursors independent, each with its own backlog", async () => {
		addPost("p1", NOW_S - 3000);
		addPost("p2", NOW_S - 3000);
		addModel("o/m1", NOW_S - 3000);
		addModel("o/m2", NOW_S - 3000);
		const first = await new XIntelCollector().collect(makeCtx({ pageSize: 1 }));
		expect(first.items).toHaveLength(2);
		expect(first.warnings.join("\n")).toContain("backlog: 2");
		const second = await new XIntelCollector().collect(makeCtx({ pageSize: 1, cursor: first.cursor! }));
		expect(second.items).toHaveLength(2);
		const all = [...first.items, ...second.items].map((i) => i.externalId).sort();
		expect(all).toEqual(["hf:o/m1", "hf:o/m2", "x:p1", "x:p2"]);
	});

	it("stamps a model with when x-intel first saw it public and keeps the creation date in metadata", async () => {
		const seen = NOW_S - 3000;
		addModel("Qwen/Old-Repo-Now-Public", seen); // addModel creates it an hour before first seen
		seed("UPDATE hf_models SET created_ts = ? WHERE repo_id = 'Qwen/Old-Repo-Now-Public'", seen - 5 * 86400);
		const { items } = await new XIntelCollector().collect(makeCtx());
		const model = items[0]!;
		expect(model.publishedAt).toBe(new Date(seen * 1000).toISOString());
		expect(model.metadata["createdAt"]).toBe(new Date((seen - 5 * 86400) * 1000).toISOString());
	});

	it("skips an organisation's first-ingest baseline but hands over a baseline-marked model first seen later", async () => {
		addModel("acme/catalogue-1", NOW_S - 90000, "baseline");
		addModel("acme/catalogue-2", NOW_S - 90000, "baseline");
		addModel("acme/went-public-late", NOW_S - 3000, "baseline"); // created long ago, first seen today
		addModel("other/fresh", NOW_S - 3000);
		const { items } = await new XIntelCollector().collect(makeCtx());
		expect(items.map((i) => i.externalId).sort()).toEqual(["hf:acme/went-public-late", "hf:other/fresh"]);
	});

	it("does not call a long-created model new: neutral title and lateDiscovery, while recent ones keep the new framing", async () => {
		addModel("acme/old-repo", NOW_S - 3000, "baseline");
		seed("UPDATE hf_models SET created_ts = ? WHERE repo_id = 'acme/old-repo'", NOW_S - 3000 - 15 * 86400);
		addModel("other/fresh", NOW_S - 3000);
		addModel("acme/earlier", NOW_S - 90000, "baseline"); // org's first ingest, so the one above is a later arrival
		const { items } = await new XIntelCollector().collect(makeCtx());
		const old = items.find((i) => i.externalId === "hf:acme/old-repo")!;
		expect(old.title).toBe("acme/old-repo（Hugging Face 模型）");
		expect(old.metadata).toMatchObject({ lateDiscovery: true });
		const fresh = items.find((i) => i.externalId === "hf:other/fresh")!;
		expect(fresh.title).toBe("other/fresh（Hugging Face 新模型）");
		expect(fresh.metadata).toMatchObject({ lateDiscovery: false });
		expect(fresh.sourceName).toBe("Hugging Face · other");
	});

	it("judges liveness by the latest good run: running/locked rows never count as alive", async () => {
		seed("DELETE FROM runs");
		addRun(NOW_S - 5 * 3600); // last good run is stale
		addRun(NOW_S - 60, "running"); // a crashed collect left this behind
		addRun(NOW_S - 120, "locked");
		addPost("1", NOW_S - 3000);
		let result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.warnings.join("\n")).toContain("stalled");

		addRun(NOW_S - 1800); // a recent good run among them
		result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("OK");

		seed("DELETE FROM runs");
		addRun(NOW_S - 60, "running");
		result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.warnings.join("\n")).toContain("never completed");
	});

	it("flags DEGRADED when the latest x-intel run could not read X, yet still delivers rows", async () => {
		seed("UPDATE runs SET status = 'api_failed'");
		addPost("1", NOW_S - 3000);
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.items).toHaveLength(1);
		expect(result.warnings.join("\n")).toContain("api_failed");
	});

	it("flags DEGRADED when x-intel has never run", async () => {
		seed("DELETE FROM runs");
		addPost("1", NOW_S - 3000);
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.warnings.join("\n")).toContain("never completed");
	});

	it("returns DEGRADED with no items and no cursor when a read fails after the file opened", async () => {
		addPost("1", NOW_S - 3000);
		// A view with the right columns passes the schema check; selecting from it overflows at query time.
		seed("DROP TABLE runs");
		seed(
			"CREATE VIEW runs AS SELECT 'r' AS run_id, 0 AS started_ts, abs(-9223372036854775807 - 1) AS finished_ts, 'ok_new' AS status",
		);
		const result = await new XIntelCollector().collect(makeCtx());
		expect(result.health).toBe("DEGRADED");
		expect(result.items).toHaveLength(0);
		expect(result.cursor).toBeUndefined();
		expect(result.error).toContain("x-intel read failed");
	});

	it("cuts titles on code points, never inside an emoji", async () => {
		addPost("emoji", NOW_S - 3000, `${"a".repeat(118)}😀 and then a long tail of text`);
		const { items } = await new XIntelCollector().collect(makeCtx());
		expect(items[0]!.title).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
		expect(Array.from(items[0]!.title).length).toBeLessThanOrEqual(120);
	});

	it("names a tracked account only for acct: sources", async () => {
		addPost("q", NOW_S - 3000);
		seed("UPDATE posts SET source = 'search:gpt' WHERE id = 'q'");
		const { items } = await new XIntelCollector().collect(makeCtx());
		expect(items[0]!.metadata["trackedAccount"]).toBeNull();
	});
});

// Writes through the real item tables but not through collector_status, so a test never moves the live cursor.
describe.skipIf(!probe.available)("x-intel items in Postgres", () => {
	let sql: Sql;
	let lineage: string;

	beforeAll(async () => {
		sql = createSql();
		await migrate(sql);
	});

	afterAll(async () => {
		if (lineage) {
			await purgeLineage(sql, lineage);
			await sql`delete from raw_items where source_type = 'x-intel' and external_id like ${`%${lineage}%`}`;
		}
		await sql?.end({ timeout: 5 });
	});

	it("stores each record once however often it is re-read, and keeps provenance in the jsonb payload", async () => {
		lineage = testLineage("xintel");
		addPost(`${lineage}-1`, NOW_S - 3000);
		addModel(`org/${lineage}-model`, NOW_S - 3000);
		const { items } = await new XIntelCollector().collect(makeCtx());
		expect(items).toHaveLength(2);

		const firstRaw = await upsertRawItems(sql, items);
		expect(firstRaw.map((r) => r.inserted)).toEqual([true, true]);
		const rawIds = new Map(firstRaw.map((r) => [itemIdFor(r.sourceType, r.externalId), r.rawItemId]));
		const normalized = items.map(toNormalizedItem).map((n) => ({ ...n, rawItemId: rawIds.get(n.id) }));
		await upsertNormalizedItems(sql, lineage, normalized);

		// A cursor-less re-read (the crash-recovery case) must change nothing.
		const again = await new XIntelCollector().collect(makeCtx());
		const secondRaw = await upsertRawItems(sql, again.items);
		expect(secondRaw.map((r) => r.inserted)).toEqual([false, false]);
		expect(secondRaw.map((r) => r.rawItemId)).toEqual(firstRaw.map((r) => r.rawItemId));
		await upsertNormalizedItems(sql, lineage, normalized);

		const rows = await sql<{ n: string }[]>`select count(*) as n from normalized_items where lineage = ${lineage}`;
		expect(Number(rows[0]!.n)).toBe(2);

		const stored = await getNormalizedItem(sql, lineage, itemIdFor("x-intel", `x:${lineage}-1`));
		expect(stored?.sourceType).toBe("x-intel");
		expect(stored?.trust).toBe(UNTRUSTED_EXTERNAL_CONTENT);
		expect(stored?.url).toBe(`https://x.com/someone/status/${lineage}-1`);
		const raw = await sql<{ body: { provenance: { origin: string; table: string } } }[]>`
			select body from raw_items where raw_item_id = ${firstRaw[0]!.rawItemId}`;
		expect(raw[0]!.body.provenance).toMatchObject({ origin: "x-intel", table: "posts" });
	});
});
