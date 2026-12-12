export type Snapshot = { node: HTMLElement; rect: DOMRectReadOnly };
type Timing = KeyframeAnimationOptions;

/** Both rectangles are in viewport coordinates. The image rests at `to`. */
export function animateBounds(
  image: HTMLElement,
  action: string,
  from: DOMRectReadOnly,
  to: DOMRectReadOnly,
  phase: 'enter' | 'leave' | 'move',
) {
  image.style.transformOrigin = '0 0';
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const start = `translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`;
  const opacity = Number(getComputedStyle(image).opacity);
  return animate(image, action, [
    { transform: start, opacity: phase === 'enter' ? 0 : opacity, filter: 'none' },
    { filter: 'brightness(1.35)', offset: 0.38 },
    { transform: 'none', opacity: phase === 'leave' ? 0 : opacity, filter: 'none' },
  ], { duration: 520, easing: 'cubic-bezier(.24,.82,.22,1)', fill: 'both' });
}

export function mountedImage(
  stage: HTMLElement,
  image: HTMLElement,
  rect: DOMRectReadOnly,
  clip: DOMRectReadOnly,
) {
  const bounds = stage.getBoundingClientRect();
  const mask = document.createElement('div');
  mask.setAttribute('aria-hidden', 'true');
  mask.inert = true;
  Object.assign(mask.style, {
    position: 'absolute', overflow: 'hidden', pointerEvents: 'none',
    left: `${clip.left - bounds.left}px`, top: `${clip.top - bounds.top}px`,
    width: `${clip.width}px`, height: `${clip.height}px`,
  });
  Object.assign(image.style, {
    position: 'absolute', margin: '0', transform: 'none',
    boxSizing: 'border-box', pointerEvents: 'none', transition: 'none',
    inset: 'auto', left: `${rect.left - clip.left}px`, top: `${rect.top - clip.top}px`,
    width: `${rect.width}px`, height: `${rect.height}px`,
    minWidth: '0', maxWidth: 'none', minHeight: '0', maxHeight: 'none',
  });
  mask.append(image);
  stage.append(mask);
  return mask;
}

export function accentAt(stage: HTMLElement, x: number, rect: DOMRectReadOnly, clip: DOMRectReadOnly, action: string) {
  if (x < clip.left || x > clip.right || rect.bottom <= clip.top || rect.top >= clip.bottom) return;
  const edge = document.createElement('div');
  edge.style.background = 'var(--edit-accent, #ffcf69)';
  const mask = mountedImage(stage, edge, new DOMRectReadOnly(x - 1, rect.top, 2, rect.height), clip);
  mask.style.zIndex = '2';
  animate(edge, action, [{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 0 }],
    { duration: 520, fill: 'both' });
}

function animate(
  node: HTMLElement,
  kind: string,
  frames: Keyframe[],
  options: Timing,
) {
  node.dataset.editMotion = kind;
  const effect = node.animate(frames, options);
  const clear = () => {
    if (node.dataset.editMotion === kind) delete node.dataset.editMotion;
  };
  effect.onfinish = clear;
  effect.oncancel = clear;
  return effect;
}

const glow = '0 0 18px 2px var(--edit-accent)';
const dimGlow = '0 0 5px 0 var(--edit-accent)';
const noGlow = '0 0 0 0 transparent';
const launch = 'cubic-bezier(.24,.82,.22,1)';

export function enter(node: HTMLElement, width: number) {
  node.style.transformOrigin = 'left center';
  const seed = Math.min(.35, 18 / width);
  const extra = Math.min(0.14, 20 / width);
  animate(
    node,
    'added',
    [
      {
        transform: `scale(${seed}, .25)`,
        opacity: 0.65,
        boxShadow: noGlow,
        offset: 0,
        easing: launch,
      },
      {
        transform: `translate(0, 0) scale(${seed}, 1.28)`,
        opacity: 1,
        boxShadow: glow,
        offset: 0.29,
        easing: launch,
      },
      { transform: `scale(${1 + extra}, 1.09)`, boxShadow: glow, offset: 0.59 },
      {
        transform: `scale(${1 - extra * 0.4}, .96)`,
        boxShadow: dimGlow,
        offset: 0.76,
      },
      { transform: `scale(${1 + extra * 0.18}, 1.02)`, offset: 0.89 },
      { transform: 'none', opacity: 1, boxShadow: noGlow, offset: 1 },
    ],
    { duration: 690 },
  );
}

export function shift(
  node: HTMLElement,
  before: DOMRect,
  after: DOMRect,
  kind: 'moved' | 'ripple',
  delay = 0,
) {
  const x = before.left - after.left;
  const y = before.top - after.top;
  node.style.transformOrigin = '0 0';
  const scale = before.width / after.width;
  const vertical = before.height / after.height;
  if (!x && !y && scale === 1 && vertical === 1) {
    highlight(node);
    return;
  }
  const rebound = Math.min(0.11, 13 / Math.max(1, after.width));
  if (node.dataset.motionRole === 'item') {
    const edge = decoration(node, 'motion-shift-edge', 0, 0);
    const horizontal = Math.abs(x) >= Math.abs(y);
    const forward = (horizontal ? x : y) < 0;
    const distance = Math.max(0, (horizontal ? after.width : after.height) - 4);
    const travel = (fraction: number) =>
      `translate${horizontal ? 'X' : 'Y'}(${distance * (forward ? fraction : 1 - fraction)}px)`;
    if (!horizontal) Object.assign(edge.style, { width: '100%', height: '2px' });
    transient(edge, [
      { transform: travel(0), opacity: 0 },
      { transform: travel(.18), opacity: .9, offset: .19 },
      { transform: travel(1), opacity: 1, offset: .58 },
      { transform: travel(1), opacity: 0 },
    ], { duration: 720, delay, fill: 'backwards' });
  }
  animate(
    node,
    kind,
    [
      {
        transform: `translate(${x}px, ${y}px) scale(${scale}, ${vertical})`,
        boxShadow: dimGlow,
        easing: 'cubic-bezier(.38,.02,.24,1)',
      },
      {
        transform: `translate(${Math.sign(x) * -7}px, ${Math.sign(y) * -4}px) scaleX(${1 + Math.sign(1 - scale) * rebound})`,
        boxShadow: glow,
        offset: 0.58,
      },
      {
        transform: `translate(${Math.sign(x) * 2}px, ${Math.sign(y) * 2}px) scaleX(${1 - Math.sign(1 - scale) * rebound * 0.3})`,
        boxShadow: dimGlow,
        offset: 0.8,
      },
      { transform: 'none', boxShadow: noGlow },
    ],
    { duration: 720, delay, fill: 'backwards' },
  );
}

export function trim(node: HTMLElement, before: DOMRect, after: DOMRect) {
  const left = before.left - after.left;
  const right = before.right - after.right;
  node.style.transformOrigin = '0 0';
  const width = after.width;
  const pose = (a: number, b: number, initial = false) =>
    `translate(${a}px, ${initial ? before.top - after.top : 0}px) scale(${Math.max(1, width + b - a) / width}, ${initial ? before.height / after.height : 1})`;
  const recoil = (edge: number) =>
    -Math.sign(edge) * Math.min(10, Math.abs(edge) * 0.23);
  animate(
    node,
    'trimmed',
    [
      { transform: pose(left, right, true), easing: 'cubic-bezier(.32,.02,.21,1)' },
      { transform: pose(recoil(left), recoil(right)), offset: 0.58 },
      {
        transform: pose(-recoil(left) * 0.26, -recoil(right) * 0.26),
        offset: 0.81,
      },
      { transform: 'none' },
    ],
    { duration: 570 },
  );
  for (const [side, distance] of [
    ['left', left],
    ['right', right],
  ] as const) {
    if (Math.abs(distance) < 0.5) continue;
    const edge = decoration(
      node,
      'motion-trim-edge',
      0,
      0,
    );
    if (side === 'right') {
      edge.style.left = 'auto';
      edge.style.right = '0';
    }
    transient(
      edge,
      [
        { opacity: 0.95, transform: 'scaleY(.5)' },
        { opacity: 1, transform: 'scaleY(1)', offset: 0.62 },
        { opacity: 0, transform: 'scaleY(.65)' },
      ],
      { duration: 590 },
    );
  }
}

export function highlight(node: HTMLElement) {
  animate(
    node,
    'changed',
    [
      { filter: 'brightness(1.65)', boxShadow: glow },
      { filter: 'brightness(1.2)', boxShadow: dimGlow, offset: 0.35 },
      { filter: 'none', boxShadow: noGlow },
    ],
    { duration: 530, easing: 'ease-out' },
  );
}

function decoration(
  sheet: HTMLElement,
  className: string,
  x: number,
  y: number,
) {
  const node = document.createElement('div');
  node.className = className;
  node.setAttribute('aria-hidden', 'true');
  node.style.left = x + 'px';
  node.style.top = y + 'px';
  sheet.append(node);
  return node;
}

function transient(node: HTMLElement, frames: Keyframe[], options: Timing) {
  const effect = node.animate(frames, options);
  effect.onfinish = () => node.remove();
  effect.oncancel = () => node.remove();
}

function filmstrip(node: HTMLElement, images: HTMLImageElement[]) {
  const strip = decoration(node, 'motion-filmstrip', 0, 0);
  strip.style.zIndex = '1';
  for (let cell = 0; cell < 3; cell++) {
    const frame = document.createElement('span');
    const image = images[cell];
    if (image) frame.append(image);
    else {
      const tiles = node.querySelectorAll<HTMLElement>('.clip-thumbnail');
      const tile = tiles[Math.round((tiles.length - 1) * cell / 2)];
      if (tile?.style.backgroundImage) {
        frame.style.backgroundImage = tile.style.backgroundImage;
        frame.style.backgroundSize = 'cover';
        frame.style.backgroundPosition = 'center';
      }
    }
    strip.append(frame);
  }
  return strip;
}

export function slip(
  node: HTMLElement,
  width: number,
  direction: -1 | 1,
  images: HTMLImageElement[],
) {
  const strip = filmstrip(node, images);
  const distance = Math.min(62, width * 0.48);
  animate(
    node,
    'slipped',
    [
      { boxShadow: dimGlow },
      { boxShadow: glow, offset: 0.28 },
      { boxShadow: noGlow },
    ],
    { duration: 720 },
  );
  transient(
    strip,
    [
      {
        transform: `translateX(${direction * distance}px)`,
        opacity: 0.5,
        easing: launch,
      },
      {
        transform: `translateX(${direction * -5}px)`,
        opacity: 1,
        offset: 0.43,
      },
      { transform: 'none', opacity: 0.9, offset: 0.73 },
      { transform: 'none', opacity: 0 },
    ],
    { duration: 720 },
  );
}

export function replace(
  node: HTMLElement,
  before: Snapshot,
  after: DOMRect,
  images: HTMLImageElement[],
) {
  const strip = filmstrip(node, images);
  const outgoing = decoration(node, 'motion-outgoing', 0, 0);
  outgoing.style.backgroundColor = before.node.style.backgroundColor;
  outgoing.style.color = before.node.style.color;
  const oldContent = before.node.cloneNode(true) as HTMLElement;
  const sources = before.node.querySelectorAll('canvas');
  oldContent.querySelectorAll('canvas').forEach((canvas, i) => {
    const source = sources[i];
    if (source?.width && source.height) canvas.getContext('2d')?.drawImage(source, 0, 0);
  });
  outgoing.append(...Array.from(oldContent.childNodes));
  const sweep = decoration(node, 'motion-wipe', 0, 0);
  node.style.transformOrigin = '0 0';
  const oldBox = `translate(${before.rect.left - after.left}px, ${before.rect.top - after.top}px) scale(${before.rect.width / after.width}, ${before.rect.height / after.height})`;
  animate(
    node,
    'replaced',
    [
      { transform: oldBox, boxShadow: dimGlow },
      { transform: oldBox, boxShadow: glow, offset: 0.48, easing: launch },
      { transform: 'none', boxShadow: glow, offset: 0.81 },
      { transform: 'none', boxShadow: noGlow },
    ],
    { duration: 760 },
  );
  transient(
    strip,
    [{ opacity: 0.88 }, { opacity: 0.88, offset: 0.68 }, { opacity: 0 }],
    { duration: 760 },
  );
  transient(
    outgoing,
    [{ clipPath: 'inset(0 0 0 0)' }, { clipPath: 'inset(0 0 0 100%)' }],
    { duration: 365, easing: 'cubic-bezier(.45,0,.25,1)' },
  );
  transient(
    sweep,
    [
      { transform: 'translateX(-14px)', opacity: 1 },
      { transform: `translateX(${after.width - 14}px)`, opacity: 0.85 },
    ],
    { duration: 365, easing: 'cubic-bezier(.45,0,.25,1)' },
  );
}

const rays = [
  { x: -32, y: -16, angle: 28 },
  { x: -15, y: 17, angle: -48 },
  { x: 7, y: -24, angle: -66 },
  { x: 21, y: 14, angle: 34 },
  { x: 36, y: -7, angle: -12 },
];

function sparks(
  sheet: HTMLElement,
  kind: 'cut' | 'removed',
  x: number,
  y: number,
  delay: number,
) {
  for (const ray of rays) {
    const node = decoration(sheet, 'motion-spark', x, y);
    node.dataset.burst = kind;
    transient(
      node,
      [
        { transform: `rotate(${ray.angle}deg) scaleX(.25)`, opacity: 0 },
        { transform: `rotate(${ray.angle}deg) scaleX(.5)`, opacity: 1, offset: 0.06 },
        {
          transform: `translate(${ray.x * 0.65}px, ${ray.y * 0.65}px) rotate(${ray.angle}deg) scaleX(1.15)`,
          opacity: 0.95,
          offset: 0.31,
        },
        {
          transform: `translate(${ray.x}px, ${ray.y}px) rotate(${ray.angle}deg) scaleX(.25)`,
          opacity: 0,
        },
      ],
      { delay, duration: 370, easing: 'ease-out', fill: 'backwards' },
    );
  }
}

export function cut(
  sheet: HTMLElement,
  bounds: DOMRect,
  left: HTMLElement,
  right: Snapshot,
) {
  const seam = right.rect;
  const x = seam.left - bounds.left;
  const y = seam.top - bounds.top + seam.height / 2;
  const blade = decoration(sheet, 'motion-cut', x, y);
  blade.style.height = `${seam.height + 10}px`;
  blade.style.marginTop = `${-(seam.height + 10) / 2}px`;
  transient(
    blade,
    [
      {
        transform: 'translate(-8px, -27px) skewX(-16deg) scaleY(.15)',
        opacity: 0,
      },
      {
        transform: 'translate(-2px, -5px) skewX(-16deg) scaleY(1.2)',
        opacity: 1,
        offset: 0.19,
      },
      {
        transform: 'translate(3px, 5px) skewX(-8deg) scaleY(.8)',
        opacity: 0.72,
        offset: 0.4,
      },
      { transform: 'translate(6px, 19px) scaleY(.2)', opacity: 0 },
    ],
    { duration: 440, easing: 'ease-out' },
  );
  sparks(sheet, 'cut', x, y, 85);
  for (const [piece, side] of [
    [left, -1],
    [right.node, 1],
  ] as const) {
    animate(
      piece,
      'split',
      [
        { transform: 'none', boxShadow: noGlow, offset: 0 },
        { transform: 'none', boxShadow: noGlow, offset: 0.12 },
        {
          transform: `translate(${side * 9}px, ${side * 1.5}px) rotate(${side * 0.65}deg)`,
          boxShadow: glow,
          offset: 0.34,
          easing: launch,
        },
        {
          transform: `translateX(${side * 2}px)`,
          boxShadow: dimGlow,
          offset: 0.68,
        },
        {
          transform: `translateX(${side * -1}px)`,
          boxShadow: noGlow,
          offset: 0.84,
        },
        { transform: 'none', boxShadow: noGlow, offset: 1 },
      ],
      { duration: 610 },
    );
  }
}

function flash(
  sheet: HTMLElement,
  kind: 'join' | 'transition',
  bounds: DOMRect,
  x: number,
  y: number,
  delay = 0,
) {
  const flare = decoration(
    sheet,
    'motion-seam',
    x - bounds.left,
    y - bounds.top,
  );
  flare.dataset.flash = kind;
  transient(
    flare,
    [
      { transform: 'scale(.22) rotate(45deg)', opacity: 0 },
      { transform: 'scale(1.14) rotate(45deg)', opacity: 1, offset: 0.28 },
      { transform: 'scale(2.25) rotate(45deg)', opacity: 0 },
    ],
    { delay, duration: 380, easing: 'ease-out', fill: 'backwards' },
  );
}

export function join(
  sheet: HTMLElement,
  bounds: DOMRect,
  node: HTMLElement,
  left: Snapshot,
  right: Snapshot,
) {
  flash(
    sheet,
    'join',
    bounds,
    right.rect.left,
    right.rect.top + right.rect.height / 2,
    170,
  );
  for (const [piece, side] of [
    [left, -1],
    [right, 1],
  ] as const) {
    const copy = placeClipCopy(sheet, bounds, piece, 'motion-join-piece');
    transient(
      copy,
      [
        { transform: 'none', opacity: 1 },
        {
          transform: `translateX(${side * 13}px)`,
          opacity: 1,
          offset: 0.24,
          easing: 'cubic-bezier(.58,.03,.75,.52)',
        },
        { transform: 'none', opacity: 1, offset: 0.75 },
        { transform: 'none', opacity: 0 },
      ],
      { duration: 305 },
    );
  }
  animate(
    node,
    'joined',
    [
      { opacity: 0, boxShadow: noGlow },
      { opacity: 0, boxShadow: noGlow, offset: 0.37 },
      { opacity: 1, boxShadow: glow, offset: 0.48 },
      { opacity: 1, boxShadow: dimGlow, offset: 0.71 },
      { opacity: 1, boxShadow: noGlow },
    ],
    { duration: 625 },
  );
}

export function revealTransition(
  sheet: HTMLElement,
  bounds: DOMRect,
  node: HTMLElement,
  rect: DOMRect,
) {
  const offset = Number(node.dataset.anchor ?? rect.width / 2);
  node.style.transformOrigin = offset + 'px center';
  flash(
    sheet,
    'transition',
    bounds,
    rect.left + offset,
    rect.top + rect.height / 2,
  );
  animate(
    node,
    'transition-added',
    [
      {
        transform: 'scale(.025, .7)',
        opacity: 0.25,
        boxShadow: glow,
        easing: launch,
      },
      {
        transform: 'scale(1, 1.65)',
        opacity: 1,
        boxShadow: glow,
        offset: 0.55,
      },
      { transform: 'scale(1, .9)', boxShadow: dimGlow, offset: 0.79 },
      { transform: 'none', boxShadow: noGlow },
    ],
    { duration: 630 },
  );
}

function placeClipCopy(
  sheet: HTMLElement,
  bounds: DOMRect,
  { node, rect }: Snapshot,
  className: string,
  left = rect.left,
  width = rect.width,
) {
  const copy = node.cloneNode(true) as HTMLElement;
  const sources = node.querySelectorAll('canvas');
  copy.querySelectorAll('canvas').forEach((canvas, i) => {
    const source = sources[i];
    if (source?.width && source.height) canvas.getContext('2d')?.drawImage(source, 0, 0);
  });
  copy.removeAttribute('data-stable');
  copy.classList.remove('removing');
  copy.classList.add(className);
  copy.removeAttribute('data-item');
  copy.removeAttribute('data-edit-motion');
  copy.setAttribute('aria-hidden', 'true');
  Object.assign(copy.style, {
    position: 'absolute', margin: '0', inset: 'auto', boxSizing: 'border-box',
    pointerEvents: 'none', transition: 'none', minWidth: '0', maxWidth: 'none',
    left: left - bounds.left + 'px',
    top: rect.top - bounds.top + 'px',
    width: width + 'px',
    height: rect.height + 'px',
  });
  sheet.append(copy);
  return copy;
}

export function remove(
  sheet: HTMLElement,
  bounds: DOMRect,
  snapshot: Snapshot,
  visibleLeft: number,
  visibleRight: number,
) {
  const { rect } = snapshot;
  if (rect.right <= visibleLeft || rect.left >= visibleRight) return;
  const left = Math.max(rect.left, visibleLeft);
  const right = Math.min(rect.right, visibleRight);
  const x = (left + right) / 2 - bounds.left;
  const y = rect.top - bounds.top;
  const copy = snapshot.node.parentElement === sheet
    ? snapshot.node
    : placeClipCopy(sheet, bounds, snapshot, 'exit');
  copy.classList.remove('removing');
  copy.classList.add('exit');
  copy.dataset.editMotion = 'removed';
  copy.style.setProperty('--edit-accent', 'var(--edit-remove)');
  copy.style.transformOrigin = `${(left + right) / 2 - rect.left}px center`;
  transient(
    copy,
    [
      {
        transform: 'none',
        opacity: 0.95,
        filter: 'brightness(1.5)',
        boxShadow: glow,
      },
      {
        transform: 'scale(1.025, 1.16)',
        opacity: 1,
        boxShadow: glow,
        offset: 0.21,
        easing: 'cubic-bezier(.67,0,.8,.36)',
      },
      {
        transform: 'scale(.05, .68)',
        opacity: 1,
        boxShadow: glow,
        offset: 0.55,
      },
      {
        transform: 'translateY(-14px) scale(.018, .14)',
        opacity: 0.65,
        offset: 0.7,
      },
      {
        transform: 'translateY(-19px) scale(0)',
        opacity: 0,
        boxShadow: noGlow,
      },
    ],
    { duration: 510 },
  );
  sparks(sheet, 'removed', x, y + Math.min(14, rect.height / 2), 255);
}
