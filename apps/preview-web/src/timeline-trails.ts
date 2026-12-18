import type { Snapshot } from './timeline-effects.js';

export function samplePath(sample: (t: number) => Keyframe, steps = 36) {
  return Array.from({ length: steps + 1 }, (_, i) => sample(i / steps));
}

export const moveDuration = 640;
export function moveOffset(dx: number, dy: number, t: number) {
  return { x: dx * (1 - t), y: dy * (1 - t) - 94 * Math.sin(Math.PI * t) };
}

type Point = { x: number; y: number };
type Flight = {
  point: (t: number) => Point;
  progress: (step: number) => number;
  tint: string;
  index: number;
};

// One transparent surface for the entire formation. The chip's animation is
// the clock, including when the browser throttles a background tab.
function flightTrails(
  stage: HTMLElement,
  bounds: DOMRect,
  flights: Flight[],
  clock: Animation,
) {
  const canvas = document.createElement('canvas');
  canvas.className = 'flight-trails';
  canvas.width = Math.ceil(bounds.width);
  canvas.height = Math.ceil(bounds.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  stage.prepend(canvas);
  ctx.lineCap = 'round';
  const draw = (step: number) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = 'lighter';
    for (const flight of flights) drawTrail(ctx, flight, step);
  };
  const tick = () => {
    if (!stage.isConnected || clock.playState === 'idle') return;
    draw(clock.effect?.getComputedTiming().progress ?? 0);
    if (clock.playState !== 'finished') requestAnimationFrame(tick);
  };
  draw(0);
  requestAnimationFrame(tick);
}

function drawTrail(
  ctx: CanvasRenderingContext2D,
  { point, progress, tint, index }: Flight,
  step: number,
) {
  const t = progress(step);
  if (t <= 0 || t >= 1) return;
  const head = point(t);
  const tail = point(Math.max(0, t - 0.36));
  const gradient = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y);
  gradient.addColorStop(0, tint + '00');
  gradient.addColorStop(0.65, tint + 'aa');
  gradient.addColorStop(1, tint);
  ctx.strokeStyle = gradient;
  ctx.beginPath();
  for (let j = 0; j <= 18; j++) {
    const p = point(Math.max(0, t - 0.36 + j * 0.02));
    ctx.lineTo(p.x, p.y);
  }
  const power = Math.min(1, t * 7, (1 - t) * 9) * (index % 3 === 0 ? 1 : 0.74);
  for (const [width, alpha] of [
    [32, 0.08],
    [17, 0.14],
    [7, 0.39],
    [2.5, 1],
  ] as const) {
    ctx.lineWidth = width;
    ctx.globalAlpha = power * alpha;
    ctx.stroke();
  }
  // Two thin twisting filaments and fragments shed from the wake.
  ctx.lineWidth = 1.4;
  ctx.globalAlpha = power * 0.88;
  for (const side of [-1, 1]) {
    ctx.beginPath();
    for (let j = 0; j <= 16; j++) {
      const age = j / 16;
      const p = point(Math.max(0, t - age * 0.32));
      const drift = side * Math.sin(age * 5 + t * 9 + index) * 22 * age;
      ctx.lineTo(p.x + drift * 0.55, p.y + drift);
    }
    ctx.stroke();
  }
  ctx.fillStyle = tint;
  for (let k = 0; k < 18; k++) {
    const age = (k * 0.618 + t * 0.8) % 1;
    if (age * 0.33 >= t) continue;
    const p = point(t - age * 0.33);
    const spread = 36 * age;
    ctx.globalAlpha = power * (1 - age);
    ctx.fillRect(
      p.x + spread * Math.sin(k * 9),
      p.y + spread * Math.cos(k * 7),
      2 + (k % 5),
      1.8,
    );
  }
}

// Residual light belongs to the landing, so the next clip can fly immediately.
function landing(
  layer: HTMLElement,
  { x, y }: Point,
  tint: string,
  index: number,
  width: number,
) {
  const burst = document.createElement('div');
  burst.className = 'flight-impact';
  burst.style.setProperty('--tint', tint);
  Object.assign(burst.style, { left: x + 'px', top: y + 'px' });
  layer.append(burst);
  const strong = index % 6 === 0;
  const part = (name: string, from: string, to: string, duration: number) => {
    const node = document.createElement('div');
    node.className = name;
    burst.append(node);
    node.animate(
      [
        { transform: from, opacity: 1 },
        { transform: to, opacity: 0 },
      ],
      { duration, fill: 'both', easing: 'cubic-bezier(.12,.62,.32,1)' },
    );
    return node;
  };
  const centered = 'translate(-50%,-50%) ';
  part(
    'flight-sweep',
    centered + 'scale(.18,1.5)',
    centered + 'scale(1.3,.3)',
    420,
  ).style.width = Math.max(100, width * 1.6) + 'px';
  if (strong) {
    part(
      'flight-shock',
      centered + 'scale(.12)',
      centered + 'scale(1.5,.85)',
      620,
    );
    part(
      'flight-star',
      centered + 'scale(.35,.8)',
      centered + 'scale(1.5,1.2)',
      490,
    );
  }
  const count = strong ? 24 : 7;
  for (let i = 0; i < count; i++) {
    const angle = (360 * i) / count + index * 37;
    const distance = (strong ? 105 : 46) * (1 + 0.4 * Math.sin(i * 31));
    const rotate = 'rotate(' + angle + 'deg) ';
    part(
      'flight-ember',
      rotate + 'translateX(6px) scaleX(.4)',
      rotate + 'translateX(' + distance + 'px) scaleX(1.3)',
      300 + (i % 4) * 76,
    );
  }
  void Promise.allSettled(
    burst.getAnimations({ subtree: true }).map((a) => a.finished),
  ).then(() => burst.remove());
}

// Trace the edit in timeline coordinates. Split and join share a seam;
// trim follows the edge that actually changed, even on long music beds.
export function editTrails(
  stage: HTMLElement,
  bounds: DOMRect,
  action: string,
  before: Snapshot[],
  after: Snapshot[],
  card: HTMLElement,
) {
  const { anchor, old, trimDelta } = editAnchors(action, bounds, before, after);

  const tint = getComputedStyle(stage)
    .getPropertyValue('--motion-color')
    .trim();
  const paths: Flight[] = [];
  const duration = 1000;
  function trace(
    point: Flight['point'],
    symbol: string,
    span: number,
    delay = 0,
  ) {
    const progress = (step: number) =>
      Math.max(0, Math.min(1, (step * duration - delay) / span));
    const index = paths.length;
    paths.push({ point, progress, tint, index });
    const badge = document.createElement('div');
    badge.className = 'edit-glyph';
    stage.append(badge);
    badge.textContent = symbol;
    const frames = samplePath((t) => {
      const p = point(t);
      return {
        transform: `translate(${p.x}px,${p.y}px) translate(-50%,-50%) scale(${0.65 + Math.sin(t * Math.PI) * 0.65})`,
        opacity: Math.min(1, t * 8, (1 - t) * 6),
      };
    });
    badge.animate(frames, { duration: span, delay, fill: 'both' });
  }
  traceEdit(action, anchor, old, trimDelta, bounds.width, trace);
  const clock = animateCaption(card, bounds, action, anchor, old, duration);
  flightTrails(stage, bounds, paths, clock);
}

function editAnchors(
  action: string,
  bounds: DOMRect,
  before: Snapshot[],
  after: Snapshot[],
) {
  const center = ({ rect }: Snapshot) => ({
    x: rect.left - bounds.left + rect.width / 2,
    y: rect.top - bounds.top + rect.height / 2,
  });
  const target = after[0] ?? before[0];
  const anchor = target ? center(target) : { x: bounds.width / 2, y: 200 };
  const old = before[0] ? center(before[0]) : anchor;
  const seam =
    action === 'split' ? after[1] : action === 'joined' ? before[1] : undefined;
  if (seam) anchor.x = seam.rect.left - bounds.left;
  if (action === 'trimmed' && before[0] && after[0]) {
    // Both screen positions can clamp to the same viewport edge.
    const left = after[0].start - before[0].start;
    const right = after[0].end - before[0].end;
    const edge = Math.abs(left) > Math.abs(right) ? 'left' : 'right';
    old.x = before[0].rect[edge] - bounds.left;
    anchor.x = after[0].rect[edge] - bounds.left;
    return { anchor, old, trimDelta: edge === 'left' ? left : right };
  }
  return { anchor, old, trimDelta: 0 };
}

function moveArrow(from: Point, to: Point) {
  if (from.x !== to.x) return from.x < to.x ? '→' : '←';
  if (from.y !== to.y) return from.y < to.y ? '↓' : '↑';
  return '◆';
}

function traceEdit(
  action: string,
  { x, y }: Point,
  old: Point,
  trimDelta: number,
  width: number,
  trace: (
    point: Flight['point'],
    symbol: string,
    span: number,
    delay?: number,
  ) => void,
) {
  const arc = (t: number) => Math.sin(t * Math.PI);
  const spread = Math.min(225, width * 0.24);
  const direction = x > width / 2 ? -1 : 1;
  switch (action) {
    case 'split':
      trace((t) => ({ x: x + 42 - 84 * t, y: y - 175 + 270 * t }), '╱', 360);
      for (const side of [-1, 1])
        trace(
          (t) => ({ x: x + side * spread * t, y: y - 86 * arc(t) - 25 * t }),
          side < 0 ? '◀' : '▶',
          585,
          204,
        );
      break;
    case 'joined':
      for (const side of [-1, 1])
        trace(
          (t) => ({
            x: x + side * spread * (1 - t * t),
            y: y - 80 * arc(t) - 46 * (1 - t),
          }),
          side < 0 ? '▶' : '◀',
          555,
        );
      break;
    case 'moved':
    case 'ripple':
      trace(
        (t) => {
          const offset = moveOffset(old.x - x, old.y - y, t);
          return { x: x + offset.x, y: y + offset.y };
        },
        moveArrow(old, { x, y }),
        moveDuration,
      );
      break;
    case 'trimmed':
      trace(
        (t) => ({ x: old.x + (x - old.x) * (1 - (1 - t) ** 3), y }),
        trimDelta > 0 ? '❯' : '❮',
        535,
      );
      for (const side of [-1, 1])
        trace((t) => ({ x, y: y + side * t * 130 }), '│', 390, 320);
      break;
    case 'removed':
      for (let i = 0; i < 5; i++)
        trace(
          (t) => {
            const angle = (i * 2 * Math.PI) / 5 + 4 * t;
            return {
              x: x + spread * (1 - t) * Math.cos(angle),
              y: y + 110 * (1 - t) * Math.sin(angle) - 40 * arc(t),
            };
          },
          '×',
          550,
        );
      trace(
        (t) => ({ x: x + direction * spread * t * t, y: y - 235 * t }),
        '×',
        410,
        485,
      );
      break;
    case 'replaced':
    case 'slipped':
      for (const side of [-1, 1])
        trace(
          (t) => ({
            x: x + side * spread * Math.sin(2 * Math.PI * t),
            y: y - 145 * arc(t) + side * 36 * Math.sin(Math.PI * t * 2),
          }),
          side < 0 ? '↶' : '↷',
          800,
        );
      break;
    default:
      trace(
        (t) => ({
          x: x + direction * spread * (1 - t),
          y: y - 200 * (1 - t * t),
        }),
        action === 'added' ? '+' : '◆',
        600,
      );
  }
}
function animateCaption(
  card: HTMLElement,
  bounds: DOMRect,
  action: string,
  { x, y }: Point,
  old: Point,
  duration: number,
) {
  const direction = x > bounds.width / 2 ? -1 : 1;
  const w = card.offsetWidth;
  const left = Math.max(
    10,
    Math.min(bounds.width - w - 10, x - w / 2 + direction * 90),
  );
  // Keep the callout on the timeline when a short edit sits in the first
  // rows. Leave the space directly around the cut clear for its trajectory.
  const top =
    y < 330 && y + 84 + card.offsetHeight < bounds.height
      ? y + 84
      : Math.max(12, y - 172);
  Object.assign(card.style, { left: left + 'px', top: top + 'px' });
  const from =
    action === 'removed'
      ? 'scale(1.6) rotate(-10deg)'
      : action === 'replaced'
        ? 'rotateX(85deg)'
        : action === 'trimmed'
          ? 'scaleX(.06)'
          : action === 'moved'
            ? `translateX(${old.x - x}px) rotate(-12deg)`
            : 'translateY(100px) scale(.2)';
  const exit =
    action === 'removed'
      ? 'translateY(-135px) rotate(25deg) scale(.05)'
      : action === 'split'
        ? 'skewX(-32deg) scale(1.55,.25)'
        : 'translateY(-30px) scale(.7)';
  return card.animate(
    [
      { transform: from, opacity: 0 },
      { transform: 'scale(1.12) rotate(-3deg)', opacity: 1, offset: 0.22 },
      { transform: 'none', opacity: 1, offset: 0.35 },
      { transform: 'none', opacity: 1, offset: 0.78 },
      { transform: exit, opacity: 0 },
    ],
    { duration, fill: 'both' },
  );
}

export const flightDepth = 6;
type Arrival = {
  id: string;
  label: string;
  kind: string;
  row: number;
  x: number;
  y: number;
  width: number;
};

// The first beat launches the formation. Each later beat advances one
// position, starting exactly where the previous stage left the other clips.
export function flyIn(
  stage: HTMLElement,
  bounds: DOMRect,
  clipHeight: number,
  first: number,
  items: Arrival[],
) {
  const beats = first === 0 ? flightDepth : 1;
  const paths = items.map((item, i) => {
    const index = first + i;
    const chip = document.createElement('div');
    chip.className = 'motion-chip';
    chip.textContent = item.label;
    chip.dataset.flight = item.id;
    const lane = item.row % 3;
    const tint =
      item.kind === 'audio'
        ? ['#59efc9', '#62caff', '#a7ef77'][lane]!
        : ['#c5a0ff', '#ff94bd', '#ffcc72'][lane]!;
    chip.style.setProperty('--tint', tint);
    const width = Math.min(132, bounds.width * 0.32);
    const startX = bounds.width - width / 2 - 18;
    const startY = 26 + lane * 22;
    const dx = item.x + item.width / 2 - startX;
    const dy = item.y + clipHeight / 2 - startY;
    Object.assign(chip.style, {
      left: startX - width / 2 + 'px',
      top: startY - 13 + 'px',
      width: width + 'px',
      zIndex: String(flightDepth - i),
    });
    stage.append(chip);
    const steps = beats * 6;
    const progress = (step: number) =>
      Math.max(0, 1 - (i + beats - beats * step) / flightDepth);
    const point = (t: number) => {
      const arc = Math.sin(Math.PI * t);
      return {
        x: startX + dx * t - arc * Math.min(120, bounds.width * 0.11),
        y: startY + dy * t * t + arc * (index % 2 ? 24 : -12),
      };
    };
    const flight = {
      point,
      progress,
      index,
      tint,
    };

    const frames = samplePath((step) => {
      const t = progress(step);
      const arc = Math.sin(Math.PI * t);
      const { x, y } = point(t);
      const land = Math.max(0, (t - 0.9) * 10);
      const size = 0.62 + 0.38 * t + 0.22 * arc;
      const sx = size + land * (item.width / width - 1);
      const sy = size + land * (clipHeight / 26 - 1);
      return {
        transform: `translate(${x - startX}px,${y - startY}px) rotate(${-8 * arc}deg) scale(${sx},${sy})`,
        opacity: Math.min(1, t * 10),
      };
    }, steps);
    const animation = chip.animate(frames, {
      duration: beats * 148,
      fill: 'both',
    });

    return { flight, animation };
  });
  const lead = paths[0]!;
  flightTrails(
    stage,
    bounds,
    paths.map((p) => p.flight),
    lead.animation,
  );
  return (layer: HTMLElement) =>
    landing(
      layer,
      lead.flight.point(1),
      lead.flight.tint,
      first,
      items[0]!.width,
    );
}
