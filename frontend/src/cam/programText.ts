const rowHeight = 17;
/** Browsers do not make elements of any height, so a long program scrolls faster than its lines go by. */
const mostHeight = 8_000_000;

/** The lines that something is wrong with, and whether that is harmless. */
export type WrongLines = ReadonlyMap<number, boolean>;

/** The text of a program with the line that is made now. Only the lines in sight are in the page. */
export class ProgramText {
	readonly root = document.createElement('div');
	private readonly space = document.createElement('div');
	private readonly rows = document.createElement('div');
	private lines: readonly string[] = [];
	private marked: WrongLines = new Map();
	private current = 0;
	private drawn = '';

	/** `pick` is called with the number of a line that is clicked. */
	constructor(private readonly pick: (line: number) => void) {
		this.root.className = 'cam-program-text';
		this.root.tabIndex = 0;
		this.root.setAttribute('role', 'group');
		this.root.setAttribute('aria-label', 'Program');
		this.rows.className = 'cam-program-rows';
		this.space.append(this.rows);
		this.root.append(this.space);
		this.root.addEventListener('scroll', () => this.draw());
		// It gets its height when it first shows.
		new ResizeObserver(() => this.draw()).observe(this.root);
		this.rows.addEventListener('click', event => {
			const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-line]') : null;
			if (row) this.pick(Number(row.dataset.line));
		});
	}

	setProgram(lines: readonly string[], marked: WrongLines): void {
		if (lines === this.lines && marked === this.marked) return;
		if (lines !== this.lines) {
			this.root.scrollTop = 0;
			this.current = 0;
		}
		[this.lines, this.marked, this.drawn] = [lines, marked, ''];
		this.space.style.height = `${Math.min(mostHeight, lines.length * rowHeight)}px`;
		this.rows.style.setProperty('--digits', `${String(lines.length).length}ch`);
		this.draw();
	}

	/** Mark a line, from 1, and keep it in sight. */
	show(line: number): void {
		if (line === this.current) return;
		this.current = line;
		const first = this.firstLine(), fit = Math.floor(this.root.clientHeight / rowHeight);
		if (line && (line - 1 < first + 1 || line - 1 > first + fit - 3)) this.root.scrollTop = this.scrollTo(Math.max(0, line - 1 - Math.floor(fit / 2)));
		this.draw();
	}

	/** How many lines there are above those that fit at the end, and how far down that is. */
	private get range(): [lines: number, pixels: number] {
		const { clientHeight } = this.root;
		return [Math.max(0, this.lines.length - clientHeight / rowHeight), Math.max(0, Math.min(mostHeight, this.lines.length * rowHeight) - clientHeight)];
	}

	private firstLine(): number {
		const [lines, pixels] = this.range;
		return pixels ? Math.min(1, Math.max(0, this.root.scrollTop / pixels)) * lines : 0;
	}

	private scrollTo(line: number): number {
		const [lines, pixels] = this.range;
		return lines ? Math.min(1, line / lines) * pixels : 0;
	}

	private draw(): void {
		const { clientHeight } = this.root;
		if (!clientHeight) return;
		const first = this.firstLine(), start = Math.floor(first), end = Math.min(this.lines.length, start + Math.ceil(clientHeight / rowHeight) + 1);
		this.rows.style.transform = `translateY(${-(first - start) * rowHeight}px)`;
		const drawn = `${start} ${end} ${this.current}`;
		if (drawn === this.drawn) return;
		this.drawn = drawn;
		this.rows.replaceChildren(...this.lines.slice(start, end).map((text, index) => {
			const line = start + index + 1, row = document.createElement('div'), number = document.createElement('span'), code = document.createElement('code');
			row.dataset.line = number.textContent = String(line);
			if (line === this.current) row.setAttribute('aria-current', 'step');
			const harmless = this.marked.get(line);
			if (harmless !== undefined) row.dataset.wrong = harmless ? 'harmless' : '';
			code.textContent = text.slice(0, 300);
			row.append(number, code);
			return row;
		}));
	}
}
