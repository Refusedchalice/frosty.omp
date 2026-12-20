import type { ThinkingContent } from "../types";
import { isReasoningPlaceholder, type MISTRAL_CONTENT_PARTS_SIGNATURE, type ReasoningField } from "./reasoning-source";

type Channel = ReasoningField | typeof MISTRAL_CONTENT_PARTS_SIGNATURE | "details" | "inline";
type Emit = (text: string, previous: ThinkingContent | undefined, source: Channel) => ThinkingContent;

/**
 * Merge native reasoning and inline markup in arrival order. The first channel
 * streams immediately. A mirror catches up against the emitted block, even if
 * chunked differently; a distinct channel starts its own block so it can never
 * change text covered by another channel's signature.
 */
export class StreamingReasoning {
	#block?: ThinkingContent;
	#source?: Channel;
	#matched?: Partial<Record<Channel, number>>;
	#pending?: Partial<Record<Channel, string>>;

	constructor(private readonly emit: Emit) {}

	/** The channel to prefer when a single frame contains two identical representations. */
	get source(): Channel | undefined {
		return this.#source;
	}

	/** Finish a tagged span without interrupting an ongoing native stream. */
	endInline(): void {
		if (this.#pending) delete this.#pending.inline;
		if (this.#matched) this.#matched.inline = 0;
		if (this.#source === "inline") this.#source = undefined;
	}

	/** Keep a provider-owned signed block intact while still recognizing a plaintext mirror. */
	observeSigned(block: ThinkingContent): void {
		if (block === this.#block) return;
		this.boundary();
		this.#block = block;
	}

	/** A visible answer or tool call ends the run. Whitespace can precede a mirrored tag. */
	boundary(text?: string): void {
		if (this.#block && (!text || text.trim())) this.#block = undefined;
		this.#source = undefined;
		this.#matched = undefined;
		this.#pending = undefined;
	}

	/**
	 * Advance a mirror channel's matched offset after the leading channel emitted
	 * an identical frame chunk, keeping the mirror aligned if later frames split
	 * chunk boundaries differently (#23600).
	 */
	syncMirror(source: Channel, text: string): void {
		if (!text || this.#source === source || this.#pending?.[source]) return;
		const prior = this.#block?.thinking;
		if (!prior || !prior.endsWith(text)) return;
		(this.#matched ??= {})[source] = prior.length;
	}

	/** A channel's own repeated tokens are real deltas, not cross-channel mirrors. */
	push(source: Channel, text: string): void {
		if (!text) return;
		if (this.#source === source) {
			this.#block = this.emit(text, this.#block, source);
			return;
		}

		const offset = this.#matched?.[source] ?? 0;
		// Delay punctuation only at a channel's start: a dot may introduce `.env`,
		// and whitespace or punctuation in an established trace is significant.
		if (!offset && isReasoningPlaceholder(text)) {
			(this.#pending ??= {})[source] = (this.#pending[source] ?? "") + text;
			return;
		}
		const pending = this.#pending?.[source];
		if (pending) {
			text = pending + text;
			delete this.#pending![source];
		}

		const prior = this.#block?.thinking;
		if (prior) {
			// A tag or fence may supply indentation that the native field lacks.
			const start = offset || prior.length - prior.trimStart().length;
			const fragment = offset ? text : text.trimStart();
			if (prior.startsWith(fragment, start)) {
				(this.#matched ??= {})[source] = start + fragment.length;
				return;
			}
			// A shared opening is not proof of duplication. Restore it on
			// divergence, but emit only the extension of a fully mirrored block.
			const remaining = prior.slice(start);
			const extended = fragment.startsWith(remaining);
			if (extended) text = fragment.slice(remaining.length);
			else if (offset) text = prior.slice(0, offset) + text;
			if (isReasoningPlaceholder(text)) {
				// Keep the matched offset and placeholder overrun when a mirror runs
				// slightly ahead of the leading channel across chunk boundaries (#23600).
				if (extended) {
					(this.#matched ??= {})[source] = prior.length;
					(this.#pending ??= {})[source] = text;
				}
				return;
			}
		}
		this.#matched = undefined;
		this.#pending = undefined;
		this.#source = source;
		this.#block = this.emit(text, undefined, source);
	}
}
