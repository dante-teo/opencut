import {
  useGraphicFrame,
  useGraphicRandom,
  useGraphicSvgId,
} from '@opencut/graphics/react';
import { burst, cueProgress, pulse, spring } from '@opencut/graphics/recipes';

const plum = '#312253';
const colors = [
  ['#fff9d2', '#ffdc40', '#e57b1b'],
  ['#ffc9e2', '#ff689e', '#b02c75'],
  ['#abffe7', '#25d39b', '#087c75'],
  ['#ffffff', '#e4dbff', '#aa91df'],
  ['#ebe3ff', '#9570ff', '#5e36c7'],
];
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

export default function Garden() {
  const t = useGraphicFrame();
  const random = useGraphicRandom();
  const id = useGraphicSvgId();
  const paint = (i: number) => `url(#${id}-${i})`;
  const press = pulse(t, 3, 10, 17);
  const progress = cueProgress(t, {
    start: 10,
    end: 78,
    easing: 'ease-in-out',
  });
  const grow = spring(t, 13, 47);
  const open = spring(t, 52, 84);
  const blink = 1 - 0.92 * (pulse(t, 26, 28, 31) + pulse(t, 89, 91, 94));
  const lean = 10 * Math.sin(t / 9) + 20 * pulse(t, 9, 14, 29);
  const top = 350 - 150 * grow + 4 * Math.sin(t / 6) + 12 * press;
  const yaw = 0.36 * Math.sin(t / 11) * (1 - progress * 0.6);
  // Project a rotating ring of petals around the face. Keep light fixed in screen space.
  const petals = range(9)
    .map((i) => {
      const a =
        (i * 2 * Math.PI) / 9 + 0.8 * (1 - open) + 0.1 * Math.sin(t / 12);
      const z = Math.cos(a) * Math.sin(yaw) * 94;
      const k = 560 / (560 - z);
      return {
        i,
        z,
        x: Math.cos(a) * 94 * Math.cos(yaw) * k,
        y: Math.sin(a) * 94 * k,
        r: 45 * k * spring(t, 46 + i * 2, 71 + i * 2),
      };
    })
    .sort((a, b) => a.z - b.z);
  return (
    <svg
      width="100%"
      height="100%"
      viewBox="0 0 960 540"
      fontFamily="Arial,sans-serif"
      fill={plum}
    >
      <defs>
        {colors.map(([a, b, c], i) => (
          <radialGradient key={i} id={id + '-' + i} cx=".32" cy=".22" r=".8">
            <stop stopColor={a} />
            <stop offset=".54" stopColor={b} />
            <stop offset="1" stopColor={c} />
          </radialGradient>
        ))}
      </defs>
      <rect width="960" height="540" fill="#ebe6ff" />
      {range(18).map((i) => (
        <circle
          key={i}
          cx={500 + random('x' + i) * 445}
          cy={30 + random('y' + i) * 455}
          r={3 + 2 * Math.sin(i + t / 10)}
          fill="#cdc1fa"
        />
      ))}
      <rect x="63" y="86" width="402" height="390" rx="56" fill="#c5b4f7" />
      <rect x="63" y="70" width="402" height="390" rx="56" fill="#fffdf5" />
      <text x="111" y="142" fontWeight="800" fontSize="30" letterSpacing="4">
        BLOOM
      </text>
      <circle cx="393" cy="131" r="13" fill={paint(t < 10 ? 3 : 2)} />
      <text x="104" y="260" fontSize="116" fontWeight="900" letterSpacing="0">
        {Math.floor(100 * progress)}
        <tspan fontSize="62">%</tspan>
      </text>
      {range(10).map((i) => (
        <g key={i} transform={`translate(${125 + i * 31} 305)`}>
          <rect x="-13" y="-17" width="26" height="34" rx="9" fill="#e9e4f8" />
          <rect
            x="-13"
            y="-17"
            width={26 * Math.max(0, Math.min(1, progress * 10 - i))}
            height="34"
            rx="9"
            fill={paint(2)}
          />
        </g>
      ))}
      <rect x="111" y="360" width="306" height="66" rx="33" fill="#532bb8" />
      <g transform={`translate(0 ${press * 11})`}>
        <rect x="111" y="347" width="306" height="66" rx="33" fill="#8251ee" />
        <rect x="137" y="352" width="250" height="4" rx="2" fill="#b197ff" />
        <path
          transform={`translate(264 380) scale(${t < 78 ? 1 - cueProgress(t, { start: 73, end: 78 }) : spring(t, 78, 94)}) translate(-264 -380)`}
          d={t < 78 ? 'M247 380H281M264 363V397' : 'M244 380L258 393L284 367'}
          fill="none"
          stroke="white"
          strokeWidth="9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <circle
        cx="264"
        cy="391"
        r={18 + 60 * cueProgress(t, { start: 10, end: 22 })}
        stroke="#ffc5ff"
        fill="none"
        strokeWidth="5"
        opacity={pulse(t, 6, 10, 22)}
      />
      <ellipse cx="710" cy="463" rx={151 - 23 * grow} ry="21" fill="#c8bafa" />
      <path
        d={`M710 446 Q${710 - lean} 330 ${710 + lean} ${top}`}
        fill="none"
        stroke="#18aa83"
        strokeWidth="25"
        strokeLinecap="round"
      />
      {[-1, 1].map((side) => (
        <g
          key={side}
          transform={`translate(710 ${410 - 20 * side}) scale(${side} 1) rotate(${-32 + 6 * Math.sin(t / 8 + side)}) scale(${spring(t, 19 + side * 4, 53 + side * 4)})`}
        >
          <ellipse cx="62" rx="70" ry="34" fill={paint(2)} />
        </g>
      ))}
      <g transform={`translate(${710 + lean} ${top})`}>
        {burst(t, 17, {
          id: 'pollen',
          start: 59,
          end: 108,
          radius: 216,
          random,
          gravity: 26,
        }).map(({ i, transform, opacity }) => (
          <path
            key={i}
            transform={transform}
            opacity={opacity}
            fill={i % 2 ? '#9764f3' : '#ff964c'}
            d="M-16 0Q0 0 0 -10Q0 0 16 0Q0 0 0 10Q0 0 -16 0"
          />
        ))}
        {petals.map(({ i, x, y, r }) => (
          <circle key={i} cx={x} cy={y} r={r} fill={paint(1)} />
        ))}
        <g
          transform={`scale(${0.64 + 0.36 * grow + 0.06 * press} ${0.64 + 0.36 * grow - 0.14 * press})`}
        >
          <circle r="72" fill={paint(0)} />
          <g transform={`translate(${-yaw * 48} 0)`}>
            {[-1, 1].map((side) => (
              <g key={side}>
                <ellipse cx={side * 27} cy="-5" rx="7" ry={13 * blink} />
                <ellipse cx={side * 43} cy="13" rx="11" ry="7" fill="#ff9279" />
              </g>
            ))}
            <path
              d={`M-14 16Q0 ${22 + 19 * open} 14 16`}
              stroke={plum}
              strokeWidth="6"
              strokeLinecap="round"
              fill="none"
            />
          </g>
        </g>
      </g>
    </svg>
  );
}
