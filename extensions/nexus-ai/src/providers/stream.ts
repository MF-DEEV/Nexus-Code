/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Reading a streamed answer off a response body.
//
// Both remote wires stream, and both stream in the same shape - server-sent events, which is lines
// of `field: value` in groups separated by a blank line. The one thing that matters here is that a
// chunk boundary is not a line boundary: a token can and does arrive split across two reads, and a
// parser that treats each chunk as a line loses half of them. So the tail of a chunk is held until
// the newline that ends it turns up.

/** Every line of the body, in order, without the newline that ended it. */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffered = '';
	for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
		buffered += decoder.decode(chunk, { stream: true });
		let at = buffered.indexOf('\n');
		while (at >= 0) {
			yield buffered.slice(0, at).replace(/\r$/, '');
			buffered = buffered.slice(at + 1);
			at = buffered.indexOf('\n');
		}
	}
	buffered += decoder.decode(); // whatever was left half-decoded across the last boundary
	if (buffered.length > 0) {
		yield buffered.replace(/\r$/, '');
	}
}

/**
 * The payload of each server-sent event, already parsed.
 *
 * `data: [DONE]` ends the stream by convention on the OpenAI wire and is swallowed here rather than
 * handed on as an object nobody can parse. Anything else that will not parse is skipped: a comment
 * line, a keep-alive, or a field this code does not read is not a reason to abandon an answer that
 * is otherwise arriving fine.
 */
export async function* readEvents<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
	for await (const line of readLines(body)) {
		if (!line.startsWith('data:')) {
			continue;
		}
		const payload = line.slice(5).trim();
		if (payload === '' || payload === '[DONE]') {
			continue;
		}
		let parsed: T;
		try {
			parsed = JSON.parse(payload) as T;
		} catch {
			continue;
		}
		yield parsed;
	}
}

/**
 * What a failed request said, as far as it can be got at.
 *
 * The status alone is almost never enough: every one of these backends explains a refused key, an
 * unknown model and an exhausted quota in the body, and all three arrive as the same 400 or 401.
 */
export async function describeFailure(what: string, response: Response): Promise<string> {
	let detail = '';
	try {
		const text = (await response.text()).trim();
		if (text) {
			try {
				const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
				const inner = typeof parsed.error === 'object' && parsed.error ? parsed.error.message : parsed.error;
				const said = inner ?? parsed.message;
				detail = typeof said === 'string' ? said : text;
			} catch {
				detail = text;
			}
		}
	} catch {
		// body already consumed or unreadable - the status alone will have to do
	}
	return `${what} failed: HTTP ${response.status}${detail ? ` — ${detail.slice(0, 300)}` : ''}`;
}
