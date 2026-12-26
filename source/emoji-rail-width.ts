const anySkinTone = /(\p{Emoji_Modifier_Base})?\p{Emoji_Modifier}/gu;

// The lookahead is the emoji tmux joins a skin tone to since 3.6a, the list in
// utf8_should_combine (utf8-combined.c).
const skinToneTmuxSplits =
	/(?![\u{1F44B}-\u{1F450}\u{1F466}-\u{1F469}\u{1F46E}\u{1F470}-\u{1F478}\u{1F47C}\u{1F481}-\u{1F483}\u{1F485}-\u{1F487}\u{1F4AA}\u{1F575}\u{1F57A}\u{1F590}\u{1F595}\u{1F596}\u{1F645}-\u{1F647}\u{1F64B}-\u{1F64F}\u{1F6B4}-\u{1F6B6}\u{1F926}\u{1F937}-\u{1F939}\u{1F93D}\u{1F93E}\u{1F9B5}\u{1F9B6}\u{1F9B8}\u{1F9B9}\u{1F9CD}-\u{1F9CF}\u{1F9D1}-\u{1F9DF}])(\p{Emoji_Modifier_Base})\p{Emoji_Modifier}/gu;

function stripTones(text: string, tones: RegExp): string {
	return text.replaceAll(tones, (_toned, emoji: string | undefined) => {
		if (emoji === undefined) return '';
		// ✌ and the like are text without a tone or U+FE0F, which OpenTUI counts
		// as 1 cell and tmux as 2.
		return /\p{Emoji_Presentation}/u.test(emoji) ? emoji : `${emoji}\uFE0F`;
	});
}

/** Removes Fitzpatrick skin-tone modifiers (U+1F3FB to U+1F3FF). */
export function stripSkinTones(text: string): string {
	return stripTones(text, anySkinTone);
}

/** Removes the skin tones tmux 3.6a and later draw apart from their emoji. */
export function stripSplitSkinTones(text: string): string {
	return stripTones(text, skinToneTmuxSplits);
}

/** An empty configured emoji reserves a slot; undefined removes it entirely. */
export function resolveEmojiSlot(
	rawEmoji: string | undefined,
): {text: string; needsSeparator: boolean} | null {
	if (rawEmoji === undefined) return null;
	return {text: rawEmoji === '' ? '  ' : rawEmoji, needsSeparator: true};
}
