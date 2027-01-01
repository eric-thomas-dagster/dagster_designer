import { colorIn, shownText, type Deck, type DeckItem, type Look } from '@/lib/branding';

const NUMBERS = [34, 46, 41, 62, 78], LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May'];

function Chart({ i, look }: { i: DeckItem; look: Look }) {
  const top = 90, gap = i.w / NUMBERS.length, words = { fontSize: 0.17, fill: look.gray, fontFamily: look.font };
  if (i.type === 'ring') {
    const r = Math.min(i.w, i.h) * 0.36, parts = [0.42, 0.28, 0.18, 0.12], colors = [look.main, look.second, look.third, look.fourth], round = 2 * Math.PI * r;
    return <g transform={`translate(${i.x + i.w / 2} ${i.y + i.h / 2}) rotate(-90)`}>{parts.map((p, n) => <circle key={n} r={r} fill="none" stroke={colors[n]} strokeWidth={r * 0.45} strokeDasharray={`${p * round - 0.03} ${round}`} strokeDashoffset={-parts.slice(0, n).reduce((a, b) => a + b, 0) * round} />)}</g>;
  }
  if (i.type === 'ranking') return <g>{[...NUMBERS].reverse().map((v, n) => { const h = i.h / NUMBERS.length; return <g key={n}><text x={i.x} y={i.y + h * (n + 0.6)} {...words}>{LABELS[4 - n]}</text><rect x={i.x + 0.7} y={i.y + h * (n + 0.2)} width={(i.w - 0.8) * v / top} height={h * 0.6} fill={look.main} /></g>; })}</g>;
  const y = (v: number) => i.y + (i.h - 0.35) * (1 - v / top), base = i.y + i.h - 0.35;
  return (
    <g>
      <line x1={i.x} x2={i.x + i.w} y1={base} y2={base} stroke="#d9d9de" strokeWidth={0.012} />
      {i.type === 'line' ? [[NUMBERS, look.main], [[50, 48, 52, 49, 53], look.second]].map(([values, color], n) => <polyline key={n} fill="none" stroke={color as string} strokeWidth={0.05} points={(values as number[]).map((v, k) => `${i.x + gap * (k + 0.5)},${y(v)}`).join(' ')} />)
        : NUMBERS.map((v, n) => <rect key={n} x={i.x + gap * (n + 0.18)} y={y(v)} width={gap * 0.64} height={base - y(v)} fill={look.main} />)}
      {LABELS.map((l, n) => <text key={l} x={i.x + gap * (n + 0.5)} y={i.y + i.h - 0.08} textAnchor="middle" {...words}>{l}</text>)}
    </g>
  );
}

function Table({ i, look }: { i: DeckItem; look: Look }) {
  const rows = [['Item', 'Sold', 'Left'], ['First', '412', '96'], ['Second', '366', '41'], ['Third', '241', '130']], h = Math.min(0.5, i.h / rows.length);
  return <g>{rows.map((r, n) => <g key={n}><rect x={i.x} y={i.y + h * n} width={i.w} height={h} fill={n ? 'none' : look.dark} /><line x1={i.x} x2={i.x + i.w} y1={i.y + h * (n + 1)} y2={i.y + h * (n + 1)} stroke="#d9d9de" strokeWidth={0.01} />
    {r.map((c, k) => <text key={k} x={k ? i.x + (i.w * (k + 1)) / 3 - 0.12 : i.x + 0.12} y={i.y + h * (n + 0.65)} textAnchor={k ? 'end' : 'start'} fontSize={0.19} fontFamily={look.font} fontWeight={!n || !k ? 700 : 400} fill={n ? look.black : look.white}>{c}</text>)}</g>)}</g>;
}

/** One slide as it will look, with example words and numbers. */
export function SlidePreview({ slide, look, logo, pictures = {}, title }: { slide: Deck['slides'][number]; look: Look; logo?: string; pictures?: Record<string, string>; title?: string }) {
  const behind = slide.background.startsWith('picture:') ? pictures[slide.background.slice(8)] : undefined;
  return (
    <svg viewBox="0 0 13.333 7.5" role="img" aria-label={title ?? slide.name} className="block w-full">
      <rect width="13.333" height="7.5" fill={behind ? look.dark : colorIn(look, slide.background)} />
      {behind && <image href={behind} width="13.333" height="7.5" preserveAspectRatio="xMidYMid slice" />}
      {slide.items.map((i, n) => {
        const box = { x: i.x, y: i.y, width: i.w, height: i.h };
        if (i.kind === 'box') return <rect key={n} {...box} rx={i.round ? 0.15 : 0} fill={colorIn(look, i.color)} opacity={(i.see ?? 100) / 100} />;
        if (i.kind === 'circle') return <ellipse key={n} cx={i.x + i.w / 2} cy={i.y + i.h / 2} rx={i.w / 2} ry={i.h / 2} fill={colorIn(look, i.color)} opacity={(i.see ?? 100) / 100} />;
        if (i.kind === 'chart') return <Chart key={n} i={i} look={look} />;
        if (i.kind === 'table') return <Table key={n} i={i} look={look} />;
        if (i.kind === 'logo') return logo ? <image key={n} href={logo} {...box} preserveAspectRatio="xMinYMid meet" /> : null;
        if (i.kind === 'picture') return <image key={n} href={pictures[i.name ?? '']} {...box} preserveAspectRatio="xMidYMid slice" />;
        return (
          // Ten times as large and made smaller again: browsers don't draw letters of less than a pixel.
          <foreignObject key={n} x={0} y={0} width={i.w * 100} height={i.h * 100} transform={`translate(${i.x} ${i.y}) scale(0.01)`} style={{ overflow: 'visible' }}>
            <div style={{ width: i.w * 100, height: i.h * 100, display: 'flex', flexDirection: 'column', justifyContent: i.middle ? 'center' : 'flex-start', textAlign: i.align ?? 'left', whiteSpace: 'pre-line',
              fontFamily: i.heading ? look.headings : look.font, fontSize: ((i.size ?? 18) / 72) * 100, lineHeight: 1.15, fontWeight: i.bold ? 700 : 400, color: colorIn(look, i.color) }}>{shownText(i)}</div>
          </foreignObject>
        );
      })}
    </svg>
  );
}

/** What the built-in slides, an email and a chart look like in these colors. */
export const EXAMPLE: Deck['slides'] = [
  { name: 'Opening', about: '', background: 'dark', items: [
    { kind: 'circle', x: 8.55, y: -1.75, w: 7.6, h: 7.6, color: 'main' }, { kind: 'circle', x: 10.35, y: 3.55, w: 5.4, h: 5.4, color: 'glow', see: 88 },
    { kind: 'text', x: 0.85, y: 2.1, w: 7.3, h: 2.2, text: '{{title}}', example: 'How December went', size: 54, bold: true, color: 'white', heading: true }, { kind: 'text', x: 0.85, y: 5, w: 6.6, h: 0.8, text: '{{subtitle}}', example: 'What sold, and what comes next', size: 20, color: 'white' }] },
  { name: 'Chart', about: '', background: 'white', items: [
    { kind: 'text', x: 0.75, y: 0.7, w: 11.8, h: 1, text: '{{title}}', example: 'Orders doubled in half a year', size: 32, bold: true, color: 'black', heading: true }, { kind: 'chart', x: 0.75, y: 2.1, w: 7.6, h: 4.4, type: 'bars' },
    { kind: 'box', x: 8.95, y: 2.1, w: 3.63, h: 4.4, color: 'dark' }, { kind: 'text', x: 9.3, y: 2.5, w: 3, h: 1, text: '{{number}}', example: '2.1x', size: 46, bold: true, color: 'white' },
    { kind: 'text', x: 9.3, y: 3.6, w: 3, h: 2.5, text: '{{takeaway}}', example: 'Gift sets brought in almost half of the new orders.', size: 18, color: 'white' }, { kind: 'logo', x: 11.1, y: 6.85, w: 1.5, h: 0.35 }] },
];
