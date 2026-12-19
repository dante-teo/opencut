import {
  defineVideo,
  type AnimatedNumber,
  type GraphicSceneNode,
} from '@opencut/sdk';
function device(
  id: string,
  title: string,
  detail: string,
  x: AnimatedNumber,
  y: number,
  rotateY: number,
  accent: string,
  width: number,
): GraphicSceneNode {
  const font = { font: 'reference', overflow: 'fit' as const, minSize: 26 };
  return {
    id,
    type: 'group',
    children: [
      {
        id: id + '-shell',
        type: 'rect',
        x: 0,
        y: 0,
        width,
        height: 340,
        fill: {
          angle: 160,
          stops: [
            { color: accent + '70', offset: 0 },
            { color: '#18254a', offset: 0.5 },
            { color: '#09152b', offset: 1 },
          ],
        },
        radius: 28,
      },
      {
        id: id + '-edge',
        type: 'rect',
        x: 0,
        y: 0,
        width,
        height: 3,
        fill: accent,
        radius: 3,
      },
      {
        id: id + '-label',
        type: 'text',
        content: detail,
        width: width - 88,
        height: 38,
        x: 44,
        y: 38,
        size: 26,
        color: accent,
        ...font,
      },
      {
        id: id + '-name',
        type: 'text',
        content: title,
        width: width - 88,
        height: 108,
        x: 44,
        y: 108,
        size: 83,
        color: '#eaf5f1',
        ...font,
        weight: 900,
      },
      {
        id: id + '-trace',
        type: 'path',
        d: 'M44 281 C138 302 156 218 245 255 S394 287 534 219',
        stroke: accent,
        strokeWidth: 5,
      },
    ],
    x,
    y,
    perspective: 950,
    rotateY,
    rotateX: 6,
    origin: [width / 2, 170],
    effects: { shadow: { x: 0, y: 58, blur: 45, color: '#03061bba' } },
  };
}
function productLayers(): GraphicSceneNode[] {
  const backdrop: GraphicSceneNode[] = [
    {
      id: 'backing',
      type: 'rect',
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      fill: {
        angle: 130,
        stops: [
          { color: '#35436d', offset: 0 },
          { color: '#1b2347', offset: 0.5 },
          { color: '#121128', offset: 1 },
        ],
      },
    },
    {
      id: 'gradient-lens',
      type: 'rect',
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      fill: {
        angle: 120,
        stops: [
          { color: '#44cabc44', offset: 0 },
          { color: '#b752df65', offset: 1 },
        ],
      },
      mask: {
        type: 'ellipse',
        x: 1075,
        y: 691,
        radiusX: {
          keys: [
            {
              at: 0,
              value: 0,
              easing: {
                type: 'cubic-bezier',
                x1: 0.32,
                y1: 0,
                x2: 0.18,
                y2: 1,
              },
            },
            { at: 54, value: 864 },
          ],
        },
        radiusY: 616,
      },
    },
    {
      id: 'product-label',
      type: 'text',
      content: 'PRISM SYSTEMS / PRODUCT STUDY',
      width: 1920,
      height: 38,
      x: 0,
      y: 101,
      size: 26,
      color: '#54e1cc',
      font: 'reference',
      overflow: 'fit',
      minSize: 26,
      align: 'center',
    },
    {
      id: 'product-title',
      type: 'text',
      content: 'See the current.',
      width: 1920,
      height: 155,
      x: 0,
      y: 142,
      size: 109,
      color: '#eaf5f1',
      font: 'reference',
      overflow: 'fit',
      minSize: 26,
      align: 'center',
      weight: 900,
      kinetic: { unit: 'grapheme', stagger: 2, duration: 18, offsetY: 45 },
    },
  ];
  return [
    ...backdrop,
    device('side', 'Flow', '02 / MONITOR', 990, 410, -22, '#a39ffc', 580),
    device(
      'lead',
      'Prism',
      '01 / CONTROL',
      {
        keys: [
          {
            at: 0,
            value: 320,
            easing: {
              type: 'spring',
              mass: 1,
              stiffness: 175,
              damping: 13,
              duration: 3,
            },
          },
          { at: 90, value: 610 },
        ],
      },
      460,
      18,
      '#72ffe5',
      700,
    ),
  ];
}
export default defineVideo({
  version: 3,
  name: 'Prism',
  canvas: {
    width: 1920,
    height: 1080,
    frameRate: 30,
    durationFrames: 600,
    backgroundColor: '#101d2b',
  },
  assets: {
    prismMotion: {
      kind: 'graphic',
      renderer: 'scene',
      durationFrames: 90,
      scene: { version: 1, units: 'px', children: productLayers() },
      resources: {
        reference:
          '../../tests/fixtures/generated/reference-motion/assets/font.ttf',
      },
      motionBlur: { samples: 8, shutterAngle: 180 },
    },
    prism: {
      kind: 'graphic',
      renderer: 'scene',
      durationFrames: 345,
      scene: { version: 1, units: 'px', children: productLayers() },
      resources: {
        reference:
          '../../tests/fixtures/generated/reference-motion/assets/font.ttf',
      },
    },
    scenery: {
      kind: 'video',
      path: '../../tests/fixtures/generated/reference-motion/assets/water.mp4',
    },
    outro: {
      kind: 'graphic',
      renderer: 'scene',
      durationFrames: 276,
      scene: {
        version: 1,
        units: 'px',
        children: [
          {
            id: 'grade',
            type: 'rect',
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            fill: '#13122c52',
          },
          {
            id: 'outro-title',
            type: 'group',
            children: [
              {
                id: 'outro-tag',
                type: 'text',
                content: 'PRISM / 2026',
                width: 1600,
                height: 38,
                x: 132,
                y: 819,
                size: 26,
                color: '#54e1cc',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
              },
              {
                id: 'outro-copy',
                type: 'text',
                content: 'Find the flow.',
                width: 910,
                height: 115,
                x: 132,
                y: 861,
                size: 76,
                color: '#eaf5f1',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
                weight: 850,
              },
            ],
            opacity: {
              keys: [
                {
                  at: 0,
                  value: 0,
                  easing: {
                    type: 'cubic-bezier',
                    x1: 0.32,
                    y1: 0,
                    x2: 0.18,
                    y2: 1,
                  },
                },
                { at: 41, value: 1 },
              ],
            },
            effects: { shadow: { x: 0, y: 4, blur: 12, color: '#020b1a' } },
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
      id: 'product-cut',
      type: 'video',
      clips: [
        {
          id: 'product-motion',
          asset: 'prismMotion',
          at: 0,
          sourceIn: 0,
          sourceOut: 90,
        },
        { id: 'product', asset: 'prism', at: 90, sourceIn: 90, sourceOut: 330 },
        {
          id: 'water',
          asset: 'scenery',
          at: 330,
          sourceIn: 15,
          sourceOut: 285,
        },
      ],
    },
    {
      id: 'end-card',
      type: 'video',
      clips: [
        {
          id: 'outro-placement',
          asset: 'outro',
          at: 324,
          sourceIn: 0,
          sourceOut: 276,
        },
      ],
    },
  ],
  transitions: [
    {
      id: 'product-to-water',
      kind: 'cross-dissolve',
      from: 'product',
      to: 'water',
      frames: 30,
      style: {
        kind: 'wipe',
        direction: 'left',
        easing: { type: 'cubic-bezier', x1: 0.32, y1: 0, x2: 0.18, y2: 1 },
      },
    },
  ],
});
