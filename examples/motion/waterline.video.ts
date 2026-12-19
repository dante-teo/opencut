import { defineVideo, videoParams, type VideoDefinition } from '@opencut/sdk';
// This function is embedded in the standalone Waterline example.
function stationChart(values: [number, number, number, number]) {
  const baseline = 790;
  const stations = [
    'North pass',
    'Estuary',
    'International catchment intake',
    'South basin',
  ];
  const points = values.map((value, i) => ({
    x: 362 + i * 330,
    y: baseline - value * 4.8,
    value,
    station: stations[i]!,
  }));
  const motion = (from: number, to: number, start: number, end: number) => ({
    keys: [
      {
        at: start,
        value: from,
        easing: { type: 'cubic-bezier', x1: 0.32, y1: 0, x2: 0.18, y2: 1 },
      },
      { at: end, value: to },
    ],
  });
  const font = { font: 'reference', overflow: 'fit', minSize: 26 };
  const last = points[3]!;
  return [
    ...[0, 25, 50, 75, 100].flatMap((n) => {
      const y = baseline - n * 4.8;
      return [
        {
          id: 'grid-' + n,
          type: 'path',
          d: `M212 ${y} H1700`,
          stroke: '#ffffff26',
          strokeWidth: 2,
        },
        {
          id: 'tick-' + n,
          type: 'text',
          content: String(n),
          width: 62,
          height: 36,
          x: 125,
          y: y - 17,
          size: 26,
          color: '#a2bcc8',
          ...font,
          align: 'right',
        },
      ];
    }),
    ...points.flatMap(({ x, y, value, station }, i) => {
      const start = 38 + i * 21;
      const rise = (from: number, to: number) =>
        motion(from, to, start, start + 122);
      return [
        {
          id: 'bar-' + i,
          type: 'rect',
          x: x - 68,
          y: rise(baseline, y),
          width: 136,
          height: rise(0, baseline - y),
          fill: i === 3 ? '#a4f0d7' : '#258f98',
          radius: 9,
        },
        {
          id: 'counter-' + i,
          type: 'text',
          width: 160,
          height: 48,
          x: x - 80,
          y: rise(735, y - 55),
          size: 37,
          color: '#eaf5f1',
          ...font,
          counter: { value: rise(0, value) },
          align: 'center',
        },
        {
          id: 'station-' + i,
          type: 'text',
          content: station,
          width: 290,
          height: 91,
          x: x - 145,
          y: 829,
          size: 31,
          color: '#b7d2d7',
          ...font,
          align: 'center',
          weight: 500,
        },
      ];
    }),
    {
      id: 'trend',
      type: 'path',
      d: points
        .map(({ x, y }, i) => `${i ? 'L' : 'M'}${x} ${y - 28}`)
        .join(' '),
      stroke: '#ffc984',
      strokeWidth: 7,
      draw: motion(0, 1, 220, 389),
    },
    {
      id: 'callout',
      type: 'group',
      children: [
        {
          id: 'leader',
          type: 'path',
          d: `M${last.x} ${last.y - 28} l85 -80 h150`,
          stroke: '#ffcb87',
          strokeWidth: 3,
        },
        {
          id: 'highest',
          type: 'text',
          content: 'Highest intake',
          width: 220,
          height: 42,
          x: last.x + 92,
          y: last.y - 146,
          size: 24,
          color: '#ffcb87',
          ...font,
          minSize: 24,
        },
      ],
      opacity: motion(0, 1, 356, 395),
    },
  ];
}

export default defineVideo(
  {
    bars: videoParams
      .array(videoParams.json())
      .min(1)
      .default(stationChart([24, 45, 72, 90])),
  },
  ({ bars }) =>
    ({
      version: 3,
      name: 'Waterline',
      canvas: {
        width: 1920,
        height: 1080,
        frameRate: 30,
        durationFrames: 600,
        backgroundColor: '#101d2b',
      },
      assets: {
        chart: {
          kind: 'graphic',
          renderer: 'scene',
          durationFrames: 600,
          scene: {
            version: 1,
            units: 'px',
            children: [
              {
                id: 'reading-background',
                type: 'rect',
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
                fill: '#102234',
              },
              {
                id: 'reading-tag',
                type: 'text',
                content: 'COMMUNITY WATER / FIELD INDEX',
                width: 1600,
                height: 38,
                x: 130,
                y: 86,
                size: 26,
                color: '#54e1cc',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
              },
              {
                id: 'reading-title',
                type: 'text',
                content: 'Waterline',
                width: 1120,
                height: 118,
                x: 130,
                y: 126,
                size: 96,
                color: '#eaf5f1',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
                weight: 850,
              },
              {
                id: 'reading-subtitle',
                type: 'text',
                content: 'Normalized intake readings by station',
                width: 1130,
                height: 55,
                x: 130,
                y: 247,
                size: 39,
                color: '#97b9c2',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
                weight: 500,
              },
              { id: 'stations', type: 'group', children: bars },
              {
                id: 'reading-source',
                type: 'text',
                content: 'SOURCE / SYNTHETIC STATION DATA',
                width: 1600,
                height: 38,
                x: 130,
                y: 968,
                size: 26,
                color: '#54e1cc',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
              },
            ],
          },
          resources: {
            reference:
              '../../tests/fixtures/generated/reference-motion/assets/font.ttf',
          },
        },
      },
      tracks: [
        {
          id: 'graphics',
          type: 'video',
          clips: [
            {
              id: 'readings',
              asset: 'chart',
              at: 0,
              sourceIn: 0,
              sourceOut: 600,
            },
          ],
        },
      ],
    }) as VideoDefinition,
);
