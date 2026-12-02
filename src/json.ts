/**
 * Printer for the bodies of MCB JSON files (`advancement`, `json <folder>`, ...).
 *
 * MCB 4.3 parses these with a relaxed JSON dialect: commas are optional, keys and
 * simple values may be unquoted, strings may use single quotes, `//` and `/* *\/`
 * comments are allowed, whole-line `#` comments are skipped, and `IF`/`ELSE`/`REPEAT`
 * blocks may appear between members. `<% %>` expressions can appear anywhere.
 *
 * Tokens are kept exactly as written (quotes, commas, expressions); only layout
 * changes. A container that opens and closes on one source line stays on one line;
 * any other container gets one member per line.
 */

const CONTROL_REGEX = /^(?:IF|REPEAT)[\s(]/
const ELSE_REGEX = /^ELSE(?:[\s{]|$)/
const PUNCTUATION = new Set(['{', '}', '[', ']', ',', ':'])
const MAX_BLANK_LINES = 1

type Token =
	| { kind: 'open'; text: '{' | '['; line: number; closeLine: number }
	| { kind: 'close'; text: '}' | ']'; line: number }
	| { kind: 'comma' | 'colon'; text: ',' | ':'; line: number }
	| { kind: 'atom'; text: string; line: number }
	| { kind: 'comment'; text: string; line: number; ownLine: boolean }
	| { kind: 'controlOpen' | 'controlElse'; text: string; line: number }
	| { kind: 'controlClose'; line: number }

type Value =
	| { kind: 'atom'; text: string }
	| { kind: 'container'; open: string; close: string; items: Item[] }

type Item =
	| { kind: 'entry'; key: string | null; value: Value; comma: boolean; line: number }
	| { kind: 'comment'; text: string; line: number }
	| { kind: 'trailingComment'; text: string; line: number }
	| { kind: 'control'; branches: Array<{ header: string; items: Item[] }>; line: number }

/** The layout of a JSON value could not be understood; the caller keeps it verbatim. */
class JsonLayoutError extends Error {}

export interface JsonValueSpan {
	/** 0-based source line holding the value's last character. */
	endLine: number
	/**
	 * The value printed at indent 0, starting with its first line (the text that
	 * follows the file header). `null` when the layout could not be understood.
	 */
	lines: string[] | null
}

/**
 * Finds and formats the JSON value that starts at `src[line][col]`.
 *
 * @throws {Error} when the end of the value cannot be found (unbalanced brackets,
 * unterminated strings, comments or `<% %>`) - the file cannot be formatted safely.
 */
export function formatJsonValue(src: string[], line: number, col: number): JsonValueSpan {
	const first = src[line].slice(col).trim()
	// Anything other than a bracketed root is a single-line value, like `<% %>`.
	if (first[0] !== '{' && first[0] !== '[') return { endLine: line, lines: [first] }

	const tokens = new Lexer(src).lex(line, col)
	const endLine = tokens[tokens.length - 1].line
	try {
		return { endLine, lines: new TreeParser(tokens, src).print() }
	} catch (error) {
		if (error instanceof JsonLayoutError) return { endLine, lines: null }
		throw error
	}
}

class Lexer {
	private readonly tokens: Token[] = []
	private readonly brackets: number[] = []
	/** Bracket depth at which each open IF/ELSE/REPEAT block started. */
	private readonly controls: number[] = []
	private blockComment: { text: string; line: number; ownLine: boolean } | null = null
	private inFence = false

	constructor(private readonly src: string[]) {}

	lex(startLine: number, startCol: number): Token[] {
		for (let line = startLine; line < this.src.length; line++) {
			if (line > startLine && !this.blockComment) {
				const consumedThrough = this.lexControlLine(line)
				if (consumedThrough !== null) {
					line = consumedThrough
					continue
				}
			}
			if (this.lexLine(this.src[line], line, line === startLine ? startCol : 0))
				return this.tokens
			if (this.blockComment) this.blockComment.text += '\n'
		}
		throw new Error('Unexpected end of file in JSON value')
	}

	/**
	 * Handles the whole-line constructs the MCB parser recognises before reading a
	 * line as JSON: blank lines, `#` comments, `###` fences and IF/ELSE/REPEAT lines.
	 * Returns the last line it consumed, or `null` when `line` should be read as JSON.
	 */
	private lexControlLine(line: number): number | null {
		const trimmed = this.src[line].trim()
		if (trimmed === '') return line
		if (trimmed === '###') this.inFence = !this.inFence
		if (this.inFence || trimmed.startsWith('#')) {
			this.tokens.push({ kind: 'comment', text: trimmed, line, ownLine: true })
			return line
		}
		if (CONTROL_REGEX.test(trimmed) && trimmed.endsWith('{')) {
			this.tokens.push({ kind: 'controlOpen', text: trimmed.slice(0, -1).trim(), line })
			this.controls.push(this.brackets.length)
			return line
		}
		const control = this.controls[this.controls.length - 1]
		if (control !== this.brackets.length || !trimmed.startsWith('}')) return null

		this.tokens.push({ kind: 'controlClose', line })
		this.controls.pop()
		let elseText = trimmed.slice(1).trim()
		let elseLine = line
		if (elseText === '') {
			// `ELSE` may also start the next non-blank line.
			let next = line + 1
			while (next < this.src.length && this.src[next].trim() === '') next++
			const nextText = this.src[next]?.trim() ?? ''
			if (!ELSE_REGEX.test(nextText)) return line
			elseText = nextText
			elseLine = next
		}
		if (!ELSE_REGEX.test(elseText) || !elseText.endsWith('{')) {
			throw new Error(`Unexpected "${elseText}" after "}"`)
		}
		this.tokens.push({ kind: 'controlElse', text: elseText.slice(0, -1).trim(), line })
		this.controls.push(this.brackets.length)
		return elseLine
	}

	/** Lexes one line from `col`. Returns `true` once the root value has closed. */
	private lexLine(text: string, line: number, col: number): boolean {
		const lineStart = this.tokens.length
		let i = col

		while (i < text.length) {
			if (this.blockComment) {
				const end = text.indexOf('*/', i)
				const stop = end === -1 ? text.length : end + 2
				this.blockComment.text += text.slice(i, stop).trimEnd()
				i = stop
				if (end === -1) break
				this.tokens.push({ kind: 'comment', ...this.blockComment })
				this.blockComment = null
				continue
			}

			const ch = text[i]
			if (/\s/.test(ch)) {
				i++
			} else if (text.startsWith('//', i)) {
				const ownLine = this.tokens.length === lineStart
				this.tokens.push({ kind: 'comment', text: text.slice(i).trimEnd(), line, ownLine })
				break
			} else if (text.startsWith('/*', i)) {
				this.blockComment = { text: '/*', line, ownLine: this.tokens.length === lineStart }
				i += 2
			} else if (ch === '{' || ch === '[') {
				this.brackets.push(this.tokens.length)
				this.tokens.push({ kind: 'open', text: ch, line, closeLine: -1 })
				i++
			} else if (ch === '}' || ch === ']') {
				this.closeBracket(ch, line)
				i++
				if (this.brackets.length === 0) return this.finishRoot(text, line, i)
			} else if (ch === ',' || ch === ':') {
				this.tokens.push({ kind: ch === ',' ? 'comma' : 'colon', text: ch, line })
				i++
			} else {
				const end = atomEnd(text, i)
				this.tokens.push({ kind: 'atom', text: text.slice(i, end), line })
				i = end
			}
		}
		return false
	}

	private closeBracket(ch: '}' | ']', line: number): void {
		const openIndex = this.brackets.pop()
		const open = openIndex === undefined ? undefined : this.tokens[openIndex]
		if (!open || open.kind !== 'open' || (open.text === '{') !== (ch === '}')) {
			throw new Error(`Unbalanced "${ch}" in JSON value`)
		}
		const control = this.controls[this.controls.length - 1]
		if (control !== undefined && this.brackets.length < control) {
			throw new Error('Bracket closes outside its IF/ELSE/REPEAT block')
		}
		open.closeLine = line
		this.tokens.push({ kind: 'close', text: ch, line })
	}

	/** After the root closes, only a comment may follow on the same line. */
	private finishRoot(text: string, line: number, i: number): true {
		const rest = text.slice(i).trim()
		if (rest.startsWith('//')) {
			this.tokens.push({ kind: 'comment', text: rest, line, ownLine: false })
		} else if (rest !== '') {
			throw new Error(`Unexpected "${rest}" after JSON value`)
		}
		return true
	}
}

/**
 * End index of the atom starting at `text[start]`: a run of non-whitespace,
 * non-punctuation characters, with strings and `<% %>` expressions kept whole.
 */
function atomEnd(text: string, start: number): number {
	let i = start
	while (i < text.length) {
		const ch = text[i]
		if (/\s/.test(ch) || PUNCTUATION.has(ch)) break
		if (text.startsWith('//', i) || text.startsWith('/*', i)) break
		if (ch === '"' || ch === "'") {
			i = stringEnd(text, i)
		} else if (text.startsWith('<%', i)) {
			const end = text.indexOf('%>', i + 2)
			if (end === -1) throw new Error('Unterminated "<%" in JSON value')
			i = end + 2
		} else {
			i++
		}
	}
	return i
}

function stringEnd(text: string, start: number): number {
	const quote = text[start]
	for (let i = start + 1; i < text.length; i++) {
		if (text[i] === '\\') i++
		else if (text[i] === quote) return i + 1
	}
	throw new Error('Unterminated string in JSON value')
}

class TreeParser {
	private index = 0

	constructor(private readonly tokens: Token[], private readonly src: string[]) {}

	print(): string[] {
		const root = this.parseValue()
		const lines: string[] = []
		this.printEntry({ kind: 'entry', key: null, value: root, comma: false, line: 0 }, 0, lines)
		const trailing = this.tokens[this.index]
		if (trailing?.kind === 'comment') {
			this.appendTrailingComment(trailing, lines)
			this.index++
		}
		if (this.index !== this.tokens.length) throw new JsonLayoutError()
		return lines
	}

	private next(): Token {
		const token = this.tokens[this.index++]
		if (!token) throw new JsonLayoutError()
		return token
	}

	private parseValue(): Value {
		const token = this.next()
		if (token.kind === 'atom') return { kind: 'atom', text: token.text }
		if (token.kind !== 'open') throw new JsonLayoutError()

		if (token.closeLine === token.line)
			return { kind: 'atom', text: this.inlineContainer(token) }

		const items = this.parseItems()
		const close = this.next()
		if (close.kind !== 'close') throw new JsonLayoutError()
		return { kind: 'container', open: token.text, close: close.text, items }
	}

	/** Renders a container that sits on one source line, normalising its spacing. */
	private inlineContainer(open: Token & { kind: 'open' }): string {
		let out = open.text
		let prev: Token = open
		let depth = 1
		while (depth > 0) {
			const token = this.next()
			if (token.kind === 'open') depth++
			else if (token.kind === 'close') depth--
			out += inlineSeparator(prev, token) + ('text' in token ? token.text : '')
			prev = token
		}
		return out
	}

	/** Reads members until a closing bracket or the end of an IF/ELSE/REPEAT branch. */
	private parseItems(): Item[] {
		const items: Item[] = []
		while (true) {
			const token = this.tokens[this.index]
			if (!token) throw new JsonLayoutError()
			switch (token.kind) {
				case 'close':
				case 'controlClose':
				case 'controlElse':
					return items
				case 'comment':
					this.index++
					items.push({
						kind: token.ownLine ? 'comment' : 'trailingComment',
						text: token.text,
						line: token.line,
					})
					break
				case 'controlOpen':
					items.push(this.parseControl())
					break
				case 'comma':
				case 'colon':
					throw new JsonLayoutError()
				default:
					items.push(this.parseEntry())
			}
		}
	}

	private parseEntry(): Item {
		const line = this.tokens[this.index].line
		let key: string | null = null
		let value = this.parseValue()
		if (this.tokens[this.index]?.kind === 'colon') {
			if (value.kind !== 'atom') throw new JsonLayoutError()
			this.index++
			key = value.text
			value = this.parseValue()
		}
		const comma = this.tokens[this.index]?.kind === 'comma'
		if (comma) this.index++
		return { kind: 'entry', key, value, comma, line }
	}

	private parseControl(): Item {
		const open = this.next()
		if (open.kind !== 'controlOpen') throw new JsonLayoutError()
		const branches = [{ header: open.text, items: this.parseItems() }]
		while (true) {
			if (this.next().kind !== 'controlClose') throw new JsonLayoutError()
			const elseToken = this.tokens[this.index]
			if (elseToken?.kind !== 'controlElse') break
			this.index++
			branches.push({ header: elseToken.text, items: this.parseItems() })
		}
		return { kind: 'control', branches, line: open.line }
	}

	private printItems(items: Item[], depth: number, out: string[]): void {
		items.forEach((item, i) => {
			if (item.kind === 'trailingComment') {
				this.appendTrailingComment(item, out)
				return
			}
			if (i > 0) {
				for (let b = 0; b < this.blankLinesBefore(item.line); b++) out.push('')
			}
			if (item.kind === 'comment') {
				const [firstLine, ...rest] = this.commentLines(item, indent(depth))
				out.push(indent(depth) + firstLine, ...rest)
			} else if (item.kind === 'control') {
				item.branches.forEach((branch, b) => {
					out.push(
						indent(depth) + (b === 0 ? `${branch.header} {` : `} ${branch.header} {`)
					)
					this.printItems(branch.items, depth + 1, out)
				})
				out.push(indent(depth) + '}')
			} else {
				this.printEntry(item, depth, out)
			}
		})
	}

	private appendTrailingComment(comment: { text: string; line: number }, out: string[]): void {
		const last = out.length - 1
		const [firstLine, ...rest] = this.commentLines(comment, leadingWhitespace(out[last]))
		out[last] += ` ${firstLine}`
		out.push(...rest)
	}

	/**
	 * A comment's lines, with the inner lines of a multi-line block comment moved
	 * from the indent of the line the comment started on to `toIndent`.
	 */
	private commentLines(comment: { text: string; line: number }, toIndent: string): string[] {
		const [firstLine, ...rest] = comment.text.split('\n')
		const fromIndent = leadingWhitespace(this.src[comment.line])
		const moved = rest.map(line => {
			if (line.trim() === '') return ''
			const relative = line.startsWith(fromIndent)
				? line.slice(fromIndent.length)
				: line.trimStart()
			return toIndent + relative
		})
		return [firstLine, ...moved]
	}

	private printEntry(item: Item & { kind: 'entry' }, depth: number, out: string[]): void {
		const head = indent(depth) + (item.key === null ? '' : `${item.key}: `)
		const comma = item.comma ? ',' : ''
		const value = item.value
		if (value.kind === 'atom') {
			out.push(head + value.text + comma)
		} else if (value.items.length === 0) {
			out.push(head + value.open + value.close + comma)
		} else {
			out.push(head + value.open)
			this.printItems(value.items, depth + 1, out)
			out.push(indent(depth) + value.close + comma)
		}
	}

	/** Blank source lines directly above 0-based `line`, capped. */
	private blankLinesBefore(line: number): number {
		let count = 0
		for (let l = line - 1; l >= 0 && this.src[l].trim() === ''; l--) count++
		return Math.min(count, MAX_BLANK_LINES)
	}
}

/** Spacing between two tokens of a one-line container: `{ a: 1, b: [1, 2] }`. */
function inlineSeparator(prev: Token, token: Token): string {
	if (token.kind === 'comma' || token.kind === 'colon') return ''
	if (token.kind === 'close') return prev.kind === 'open' || token.text === ']' ? '' : ' '
	if (prev.kind === 'open') return prev.text === '{' ? ' ' : ''
	return ' '
}

function leadingWhitespace(line: string): string {
	return /^[ \t]*/.exec(line)?.[0] ?? ''
}

function indent(depth: number): string {
	return '\t'.repeat(depth)
}
