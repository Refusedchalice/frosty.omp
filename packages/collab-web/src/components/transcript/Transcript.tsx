import type { AssistantMessage, ImageContent, SessionEntry, TextContent, ToolResultMessage } from "@oh-my-pi/pi-wire";
import type { ReactNode } from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { portableCompactionSymbols } from "../../../../coding-agent/src/session/compaction/portable-symbols";
import { compactionEntryLabel } from "../../../../coding-agent/src/session/compaction/transcript-label";
import type { ActiveTool, ConnectionPhase } from "../../lib/client";
import { fmtTokens } from "../../lib/format";
import type { ToolRenderHost } from "../../tool-render";
import { Markdown, StreamingMarkdown } from "./Markdown";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCard } from "./ToolCard";
import "./transcript.css";

export interface TranscriptProps {
	entries: readonly SessionEntry[];
	stream: AssistantMessage | null;
	streamDone: boolean;
	activeTools: ReadonlyMap<string, ActiveTool>;
	working: boolean;
	compact?: boolean; // dense variant for the agent drawer
	/** Sub-session drill-down capabilities forwarded to tool renderers. */
	host?: ToolRenderHost;
	/** Main connection phase; absent for the agent drawer's compact transcript. */
	phase?: ConnectionPhase;
}

interface ScrollGeometry {
	scrollTop: number;
	readonly scrollHeight: number;
	readonly clientHeight: number;
}

interface TailLock {
	current: boolean;
}

/** Scroll to the tail while locked; `force` re-arms the lock for a `live` transition. */
export function followTranscriptTail(element: ScrollGeometry, lock: TailLock, force = false): void {
	if (force) lock.current = true;
	if (lock.current) element.scrollTop = element.scrollHeight;
}

/** Re-derive the lock from current scroll geometry (locked within 40px of the bottom). */
export function updateTranscriptTailLock(element: ScrollGeometry, lock: TailLock): void {
	lock.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 40;
}

function Row({
	kind,
	gutter,
	title,
	children,
}: {
	kind: "user" | "assistant" | "custom" | "marker";
	gutter: ReactNode;
	title?: string;
	children: ReactNode;
}): ReactNode {
	return (
		<div className={`tr-row tr-row--${kind}`}>
			<div className="tr-gutter" title={title}>
				{gutter}
			</div>
			<div className="tr-body">{children}</div>
		</div>
	);
}

interface ParsedIrcCard {
	header: string;
	body: string;
	meta?: string;
}

const IRC_CUSTOM_TYPES = new Set(["irc:incoming", "irc:autoreply", "irc:relay", "irc:workpool"]);
const SYSTEM_NOTICE_ENVELOPE_RE = /^\s*<system-notice(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/system-notice>\s*$/i;
const IRC_ENVELOPE_FALLBACK_RE = /^\s*<irc(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/irc>\s*$/i;

function extractPlainText(content: string | readonly (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function parseIrcCustomEntry(
	customType: string,
	details: unknown,
	content: string | readonly (TextContent | ImageContent)[],
): ParsedIrcCard | undefined {
	if (!IRC_CUSTOM_TYPES.has(customType)) return undefined;
	const rec = details !== null && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
	const str = (key: string): string | undefined => {
		const v = rec?.[key];
		return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
	};
	const from = str("fromLabel") ?? str("from");
	const to = str("to");
	const pool = str("pool");
	const mode = str("mode");
	const replyTo = str("replyTo");

	let header: string;
	switch (customType) {
		case "irc:incoming":
			header = from ? `IRC ← ${from}` : "IRC incoming";
			break;
		case "irc:autoreply":
			header = from && to ? `IRC autoreply ${from} → ${to}` : from ? `IRC autoreply ← ${from}` : "IRC autoreply";
			break;
		case "irc:workpool":
			header = pool && to ? `Pool ${pool} → ${to}` : pool ? `Pool ${pool}` : to ? `Pool → ${to}` : "Pool";
			break;
		default:
			header = from && to ? `IRC ${from} → ${to}` : from ? `IRC ${from}` : to ? `IRC → ${to}` : "IRC relay";
			break;
	}

	let body = customType === "irc:incoming" ? (str("message") ?? str("body")) : (str("body") ?? str("message"));
	if (!body) {
		const raw = extractPlainText(content);
		const unwrapped = raw.match(IRC_ENVELOPE_FALLBACK_RE);
		body = (unwrapped ? unwrapped[1] : raw).trim();
	}

	const metaParts = [mode, replyTo ? `reply-to ${replyTo}` : undefined].filter(Boolean);
	return {
		header,
		body,
		meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
	};
}

function parseParentIrc(msg: unknown): ParsedIrcCard | undefined {
	if (msg === null || typeof msg !== "object" || !("parentIrc" in msg)) return undefined;
	const parentIrc = (msg as { parentIrc?: unknown }).parentIrc;
	if (parentIrc === null || typeof parentIrc !== "object") return undefined;
	const rec = parentIrc as Record<string, unknown>;
	if (typeof rec.body !== "string") return undefined;
	const from = typeof rec.from === "string" && rec.from.trim().length > 0 ? rec.from.trim() : "parent";
	return {
		header: `IRC ← ${from}`,
		body: rec.body,
	};
}

function unwrapSystemNoticeContent(content: string | readonly (TextContent | ImageContent)[]): {
	unwrapped: boolean;
	content: string | readonly (TextContent | ImageContent)[];
} {
	if (typeof content === "string") {
		const match = content.match(SYSTEM_NOTICE_ENVELOPE_RE);
		return match ? { unwrapped: true, content: match[1] ?? "" } : { unwrapped: false, content };
	}
	let unwrapped = false;
	const next = content.map(block => {
		if (block.type !== "text") return block;
		const match = block.text.match(SYSTEM_NOTICE_ENVELOPE_RE);
		if (!match) return block;
		unwrapped = true;
		return { ...block, text: match[1] ?? "" };
	});
	return { unwrapped, content: unwrapped ? next : content };
}

function IrcCard({ card }: { card: ParsedIrcCard }): ReactNode {
	return (
		<details className="tr-irc-card" open>
			<summary className="tr-irc-summary">
				<span className="tr-chip tr-chip--irc">{card.header}</span>
				{card.meta && <span className="tr-irc-meta">{card.meta}</span>}
			</summary>
			{card.body.length > 0 && (
				<div className="tr-irc-body">
					<Markdown text={card.body} />
				</div>
			)}
		</details>
	);
}

/** Markdown + image thumbnails for user / custom message content. */
function MsgContent({ content }: { content: string | readonly (TextContent | ImageContent)[] }): ReactNode {
	if (typeof content === "string") return <Markdown text={content} />;
	return (
		<>
			{content.map((block, i) => {
				switch (block.type) {
					case "text":
						return <Markdown key={i} text={block.text} />;
					case "image":
						return (
							<img
								key={i}
								className="tr-msg-img"
								src={`data:${block.mimeType};base64,${block.data}`}
								alt="attachment"
							/>
						);
					default:
						return null;
				}
			})}
		</>
	);
}

function AssistantBody({
	message,
	results,
	active,
	pending,
	host,
}: {
	message: AssistantMessage;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	/** Still streaming — suppress stop-reason chips on the partial message. */
	pending: boolean;
	host?: ToolRenderHost;
}): ReactNode {
	const blocks = message.content.map((block, i) => {
		switch (block.type) {
			case "thinking":
				return <ThinkingBlock key={i} text={block.thinking} />;
			case "redactedThinking":
				return <ThinkingBlock key={i} text="" redacted />;
			case "text":
				return pending ? <StreamingMarkdown key={i} text={block.text} /> : <Markdown key={i} text={block.text} />;
			case "toolCall": {
				const act = active.get(block.id);
				const result = results.get(block.id);
				const args = act?.args ?? block.arguments;
				return (
					<ToolCard
						key={block.id}
						toolCallId={block.id}
						name={block.name}
						intent={block.intent ?? act?.intent}
						args={args}
						result={result}
						host={host}
						running={!result && (act !== undefined || pending)}
						partialResult={act?.partialResult}
					/>
				);
			}
			default:
				return null;
		}
	});
	const stop = message.stopReason;
	const failed = !pending && (stop === "error" || stop === "aborted");
	return (
		<>
			{blocks}
			{failed && (
				<div className="tr-stop">
					<span className={`tr-chip ${stop === "error" ? "tr-chip--err" : "tr-chip--warn"}`}>{stop}</span>
					{message.errorMessage !== undefined && message.errorMessage.length > 0 && (
						<span className="tr-stop-msg">{message.errorMessage}</span>
					)}
				</div>
			)}
		</>
	);
}

interface EntryRowProps {
	entry: SessionEntry;
	results: ReadonlyMap<string, ToolResultMessage>;
	active: ReadonlyMap<string, ActiveTool>;
	host?: ToolRenderHost;
}

/** Re-render only when the entry itself or one of its tool pairings changed. */
function entryRowEqual(prev: EntryRowProps, next: EntryRowProps): boolean {
	if (prev.entry !== next.entry || prev.host !== next.host) return false;
	const e = next.entry;
	if (e.type !== "message" || e.message.role !== "assistant") return true;
	for (const block of e.message.content) {
		if (block.type !== "toolCall") continue;
		if (prev.results.get(block.id) !== next.results.get(block.id)) return false;
		if (prev.active.get(block.id) !== next.active.get(block.id)) return false;
	}
	return true;
}

const EntryRow = memo(function EntryRow({ entry, results, active, host }: EntryRowProps): ReactNode {
	const compaction = compactionEntryLabel(entry, portableCompactionSymbols);
	if (compaction && !(entry.type === "custom_message" && entry.customType === "handoff")) {
		if (entry.type === "custom_message" && !entry.display) return null;
		let label = compaction;
		let title = entry.timestamp;
		if (entry.type === "compaction") {
			title = entry.shortSummary ?? entry.summary;
			const after = entry.tokensAfter === undefined ? "" : ` → ${fmtTokens(entry.tokensAfter)}`;
			label += ` · ${fmtTokens(entry.tokensBefore)}${after} tokens`;
			if (entry.warning) label += ` · ${entry.warning}`;
		}
		return (
			<div className="tr-divider" title={title}>
				<span>{label}</span>
			</div>
		);
	}
	switch (entry.type) {
		case "message": {
			const msg = entry.message;
			switch (msg.role) {
				case "user": {
					const parentIrc = parseParentIrc(msg);
					if (parentIrc) {
						return (
							<Row kind="custom" gutter="irc" title={entry.timestamp}>
								<IrcCard card={parentIrc} />
							</Row>
						);
					}
					return (
						<Row kind="user" gutter="host" title={entry.timestamp}>
							<MsgContent content={msg.content} />
						</Row>
					);
				}
				case "assistant":
					return (
						<Row kind="assistant" gutter="agent" title={entry.timestamp}>
							<AssistantBody message={msg} results={results} active={active} pending={false} host={host} />
						</Row>
					);
				default:
					// toolResult entries are consumed via pairing; developer & unknown roles skipped
					return null;
			}
		}
		case "custom_message": {
			if (entry.customType === "collab-prompt") {
				const details = entry.details;
				const from =
					details !== null &&
					typeof details === "object" &&
					typeof (details as Record<string, unknown>).from === "string"
						? ((details as Record<string, unknown>).from as string)
						: "guest";
				return (
					<Row kind="user" gutter={<span className="tr-badge">{from}</span>} title={entry.timestamp}>
						<MsgContent content={entry.content} />
					</Row>
				);
			}
			if (!entry.display) return null;
			const ircCard = parseIrcCustomEntry(entry.customType, entry.details, entry.content);
			if (ircCard) {
				return (
					<Row kind="custom" gutter="irc" title={entry.timestamp}>
						<IrcCard card={ircCard} />
					</Row>
				);
			}
			const notice = unwrapSystemNoticeContent(entry.content);
			if (notice.unwrapped) {
				return (
					<Row kind="custom" gutter="notice" title={entry.timestamp}>
						<div className="tr-notice-card">
							<span className="tr-chip tr-chip--notice">{compaction ?? entry.customType}</span>
							<MsgContent content={notice.content} />
						</div>
					</Row>
				);
			}
			return (
				<Row kind="custom" gutter="" title={entry.timestamp}>
					<div className="tr-custom">
						<span className="tr-chip">{compaction ?? entry.customType}</span>
						<MsgContent content={entry.content} />
					</div>
				</Row>
			);
		}
		case "branch_summary":
			return (
				<div className="tr-divider" title={entry.summary}>
					<span>branch summary</span>
				</div>
			);
		case "model_change":
			return (
				<Row kind="marker" gutter="" title={entry.timestamp}>
					<span className="tr-marker">model → {entry.model}</span>
				</Row>
			);
		case "thinking_level_change":
			return (
				<Row kind="marker" gutter="" title={entry.timestamp}>
					<span className="tr-marker">thinking → {entry.thinkingLevel ?? "off"}</span>
				</Row>
			);
		default:
			// unknown entry types from newer hosts — skip tolerantly
			return null;
	}
}, entryRowEqual);

/**
 * Rows mounted at the tail. Large sessions carry thousands of entries; mounting
 * all of them makes every streamed token re-reconcile and re-lay-out the whole
 * transcript. Older rows mount a window at a time from the top.
 */
const WINDOW = 100;
/** Distance from the top (px) at which scrolling up mounts the previous window. */
const EARLIER_TRIGGER_PX = 200;

export function Transcript(props: TranscriptProps): ReactNode {
	const { entries, stream, streamDone, activeTools, working, compact, host, phase } = props;

	// null follows the tail. A number pins the first mounted entry while the
	// reader is scrolled away from the bottom, so appended entries never
	// unmount rows above the reader and shift the page under them.
	const [pinnedStart, setPinnedStart] = useState<number | null>(null);
	const tailStart = Math.max(0, entries.length - WINDOW);
	const start = pinnedStart === null ? tailStart : Math.min(pinnedStart, tailStart);
	const visible = useMemo(() => entries.slice(start), [entries, start]);

	// A tool result always follows its call, so visible rows only pair with visible results.
	const results = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const entry of visible) {
			if (entry.type === "message" && entry.message.role === "toolResult") {
				map.set(entry.message.toolCallId, entry.message);
			}
		}
		return map;
	}, [visible]);

	const rootRef = useRef<HTMLDivElement | null>(null);
	const lockRef = useRef(true);
	/**
	 * First visible row and its offset from the viewport top, captured before
	 * mounting earlier rows. Restoring against the row, not the total height
	 * delta, stays exact when the same commit also appends live entries.
	 */
	const prependRef = useRef<{ anchor: Element; offset: number } | null>(null);

	// Follow the tail while bottom-locked; releasing/re-arming happens in onScroll.
	useEffect(() => {
		const el = rootRef.current;
		if (el !== null) followTranscriptTail(el, lockRef);
	}, [entries, stream, activeTools, working]);

	// A `live` transition (initial connect or reconnect) jumps to the latest message
	// regardless of the prior scroll position. Absent for the agent drawer's compact transcript.
	useEffect(() => {
		const el = rootRef.current;
		if (phase !== "live" || el === null) return;
		setPinnedStart(null);
		followTranscriptTail(el, lockRef, true);
	}, [phase]);

	// Keep the reader's content in place when earlier rows mount above it.
	useLayoutEffect(() => {
		const el = rootRef.current;
		const before = prependRef.current;
		if (el === null || before === null) return;
		prependRef.current = null;
		if (!before.anchor.isConnected) return;
		el.scrollTop += before.anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - before.offset;
	}, [start]);

	const showEarlier = (): void => {
		const el = rootRef.current;
		if (el === null || start === 0 || prependRef.current !== null) return;
		const top = el.getBoundingClientRect().top;
		for (const row of el.children) {
			if (row.classList.contains("tr-earlier")) continue;
			const rect = row.getBoundingClientRect();
			if (rect.bottom <= top) continue;
			prependRef.current = { anchor: row, offset: rect.top - top };
			break;
		}
		setPinnedStart(Math.max(0, start - WINDOW));
	};

	// Tool calls committed anywhere in the session: rescanned when entries change,
	// not per streaming token or tool output update.
	const committedToolIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) {
				if (block.type === "toolCall") ids.add(block.id);
			}
		}
		return ids;
	}, [entries]);

	// Active tools not already represented as toolCall blocks in committed rows or the stream ghost.
	const tailTools = useMemo(() => {
		const tail: ActiveTool[] = [];
		for (const tool of activeTools.values()) {
			if (committedToolIds.has(tool.toolCallId)) continue;
			if (stream?.content.some(block => block.type === "toolCall" && block.id === tool.toolCallId)) continue;
			tail.push(tool);
		}
		return tail;
	}, [committedToolIds, stream, activeTools]);

	// While the snapshot downloads the banner reports progress; an empty transcript isn't "no activity".
	const settled = phase === undefined || phase === "live";

	return (
		<div
			ref={rootRef}
			className={`tr-root${compact === true ? " tr-root--compact" : ""}`}
			onScroll={() => {
				const el = rootRef.current;
				if (el === null) return;
				updateTranscriptTailLock(el, lockRef);
				// Back at the bottom: drop the pin so the window trims to the tail again.
				if (lockRef.current) {
					if (pinnedStart !== null) setPinnedStart(null);
				} else if (pinnedStart === null) {
					setPinnedStart(start);
				}
				if (el.scrollTop <= EARLIER_TRIGGER_PX) showEarlier();
			}}
		>
			{settled && entries.length === 0 && stream === null && !working && (
				<div className="tr-empty">no activity yet</div>
			)}
			{start > 0 && (
				<button type="button" className="tr-earlier" onClick={showEarlier}>
					show {start.toLocaleString("en-US")} earlier
				</button>
			)}
			{visible.map(entry => (
				<EntryRow key={entry.id} entry={entry} results={results} active={activeTools} host={host} />
			))}
			{stream !== null && (
				<Row kind="assistant" gutter="agent">
					<AssistantBody
						message={stream}
						results={results}
						active={activeTools}
						pending={!streamDone}
						host={host}
					/>
				</Row>
			)}
			{tailTools.length > 0 && (
				<Row kind="assistant" gutter={stream === null ? "agent" : ""}>
					{tailTools.map(tool => (
						<ToolCard
							key={tool.toolCallId}
							toolCallId={tool.toolCallId}
							name={tool.toolName}
							intent={tool.intent}
							args={tool.args}
							running
							partialResult={tool.partialResult}
							host={host}
						/>
					))}
				</Row>
			)}
			{working && stream === null && activeTools.size === 0 && (
				<Row kind="assistant" gutter="agent">
					<div className="tr-shimmer">thinking…</div>
				</Row>
			)}
		</div>
	);
}
