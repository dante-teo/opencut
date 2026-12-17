import { shield } from './shield.ts';
export const design = { width: 720, height: 1280 };
export function actor(time: number, contact: number, accent: string) {
  if (!/^#[a-f0-9]{6}$/i.test(accent)) throw new Error('Expected hex accent');
  const delta = time - contact;
  const y = 650 - Math.min(180, Math.abs(delta) * 420);
  return `<g transform="translate(${360 + delta * 150} ${y}) rotate(${delta * 360})">
 <circle r="82" fill="${accent}" stroke="#14263a" stroke-width="8"/>
 <path d="M-32 -25v20 M32 -25v20 M-16 12Q0 28 16 12" stroke="#14263a" stroke-width="10" fill="none"/>
 ${shield}<g fill="${accent}" stroke="#14263a" stroke-width="4"><circle cx="-39" cy="72" r="15"/><circle cx="39" cy="72" r="15"/></g></g>
 ${delta >= 0 && delta < 0.1 ? '<circle cx="360" cy="780" r="26" fill="#fff"/>' : ''}`;
}
