/*
 * Reader-facing wording shared by the markdown artifact and the web reader, so
 * the two cannot drift apart. The mapping is docs/LANGUAGE_STYLE.md,
 * "Reader-facing vocabulary". Enum values stay English in storage.
 */

/*
 * Section names as a Taiwanese engineer would say them. Established technical
 * terms stay in English; "AI / LLM" is the name, not a phrase to translate.
 */
const SECTION_LABEL: Record<string, string> = {
	MUST_KNOW: "今日必看",
	AI_LLM: "AI / LLM",
	DEVELOPER_OSS: "開發工具 / Open Source",
	RESEARCH: "研究",
	CRYPTO_MARKET: "Crypto / Web3",
	MACRO: "總體經濟",
	COMPANIES: "產業動態",
};

export function sectionLabel(value: string): string {
	return SECTION_LABEL[value] ?? value;
}

/** Headings and field names of a story, in the order a reader meets them. */
export const BRIEF_LABELS = {
	emergingSignals: "值得觀察的趨勢",
	dailyAnalysis: "今日觀察",
	watchNext: "接下來關注",
	whatHappened: "發生了什麼",
	whyItMatters: "為什麼值得注意",
	whatChanged: "最新變化",
	impact: "可能影響",
	facts: "數據",
	// "可信度", never "信心": how well the evidence supports the claim, not how sure the model felt.
	confidence: "可信度",
	sources: "資料來源",
} as const;

/** Raw collector labels that predate the current naming, keyed by the stored value. */
const LEGACY_SOURCE_NAME: Record<string, string> = {
	"x-intel/x": "X",
	"x-intel/huggingface": "Hugging Face",
};

/**
 * A source name as a reader should see it. Items collected before the
 * Miniflux collector stopped prefixing its feed titles still carry
 * "Miniflux: PANews"; the transport is not the source, so it is dropped here
 * rather than by rewriting stored rows. Old x-intel rows are mapped the same way.
 */
export function displaySourceName(name: string): string {
	return LEGACY_SOURCE_NAME[name] ?? name.replace(/^Miniflux:\s*/, "");
}
