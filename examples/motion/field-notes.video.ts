import { defineVideo, type GraphicSceneNode } from '@opencut/sdk';

type Caption = { zh: string; words: [number, number, string][] };
const captions: Caption[] = [
  { zh: '大家好。', words: [[10.9, 11.2, 'everybody.']] },
  {
    zh: '今年夏初，米歇尔、玛利亚、萨莎',
    words: [
      [11.92, 12.48, 'Earlier'],
      [12.48, 12.66, 'this'],
      [12.66, 12.94, 'summer,'],
      [13.02, 13.32, 'Michelle,'],
      [13.52, 13.86, 'Malia,'],
      [14, 14.36, 'Sasha'],
    ],
  },
  {
    zh: '和我向西出发，前往国家公园，',
    words: [
      [14.36, 14.56, 'and'],
      [14.56, 14.68, 'I'],
      [14.68, 14.9, 'headed'],
      [14.9, 15.24, 'west,'],
      [15.42, 15.92, 'to'],
      [15.92, 16.02, 'the'],
      [16.02, 16.32, 'national'],
      [16.32, 16.82, 'parks'],
    ],
  },
  {
    zh: '去了卡尔斯巴德洞窟和优胜美地。',
    words: [
      [17.16, 17.44, 'at'],
      [17.44, 17.9, 'Carlsbad'],
      [17.9, 18.52, 'Caverns'],
      [18.52, 18.84, 'and'],
      [18.84, 19.34, 'Yosemite.'],
    ],
  },
  {
    zh: '不得不说，那真让人神清气爽。',
    words: [
      [19.56, 20.12, 'And'],
      [20.12, 20.28, "I've"],
      [20.28, 20.38, 'got'],
      [20.38, 20.52, 'to'],
      [20.52, 20.74, 'say,'],
      [20.82, 21, 'it'],
      [21, 21.24, 'was'],
      [21.24, 21.4, 'a'],
      [21.4, 21.64, 'breath'],
      [21.64, 21.84, 'of'],
      [21.84, 22.06, 'fresh'],
      [22.06, 22.3, 'air.'],
    ],
  },
  {
    zh: '我们深入地下数百英尺，',
    words: [
      [22.880000000000003, 23.44, 'We'],
      [23.44, 23.82, 'explored'],
      [23.82, 24.18, 'hundreds'],
      [24.18, 24.46, 'of'],
      [24.46, 24.68, 'feet'],
      [24.68, 24.86, 'of'],
      [24.86, 25.36, 'underground,'],
    ],
  },
  {
    zh: '站在新墨西哥州滴水的钟乳石下。',
    words: [
      [26.04, 26.6, 'standing'],
      [26.6, 26.9, 'beneath'],
      [26.9, 27.44, 'dripping'],
      [27.44, 28.46, 'stalactites'],
      [28.46, 28.62, 'in'],
      [28.62, 28.76, 'New'],
      [28.76, 29.2, 'Mexico,'],
    ],
  },
  {
    zh: '我们还沿着加州瀑布旁的雾中小路徒步。',
    words: [
      [29.860000000000003, 30.26, 'We'],
      [30.26, 30.52, 'hiked'],
      [30.52, 30.64, 'up'],
      [30.64, 30.76, 'a'],
      [30.76, 31.12, 'misty'],
      [31.12, 31.36, 'trail'],
      [31.36, 31.62, 'next'],
      [31.62, 31.8, 'to'],
      [31.8, 31.86, 'a'],
      [31.86, 32.28, 'waterfall'],
      [32.28, 32.48, 'in'],
      [32.48, 33.02, 'California.'],
    ],
  },
  {
    zh: '我甚至拍了几张照片，自我感觉还不错。',
    words: [
      [33.72, 34.12, 'And'],
      [34.12, 34.26, 'I'],
      [34.26, 34.42, 'even'],
      [34.42, 34.62, 'took'],
      [34.62, 34.76, 'a'],
      [34.76, 34.86, 'few'],
      [34.86, 35.16, 'pictures'],
      [35.16, 35.34, 'of'],
      [35.34, 35.44, 'my'],
      [35.44, 35.58, 'own,'],
      [35.76, 36.16, 'which'],
      [36.16, 36.26, 'I'],
      [36.26, 36.4, 'thought'],
      [36.4, 36.54, 'were'],
      [36.54, 36.72, 'pretty'],
      [36.72, 36.92, 'good.'],
    ],
  },
  {
    zh: '但事实上，再好的相机也……',
    words: [
      [37.56, 37.96, 'But'],
      [37.96, 38.06, 'the'],
      [38.06, 38.26, 'truth'],
      [38.26, 38.54, 'is,'],
      [38.66, 38.76, 'no'],
      [38.76, 39.14, 'camera,'],
      [39.5, 39.96, 'especially...'],
    ],
  },
];
function timedCaption({ words, zh }: Caption, index: number): GraphicSceneNode {
  let english = '';
  const highlight = words.map(([start, end, word]) => {
    if (english) english += ' ';
    const from = english.length;
    english += word;
    return {
      from,
      to: english.length,
      start: (start - 10) * 30,
      end: (end - 10) * 30,
      background: '#54e1cc',
      color: '#101d2b',
    };
  });
  const first = highlight[0]!.start;
  const last = Math.min(900, highlight.at(-1)!.end + 4.8);
  return {
    id: 'caption-' + index,
    type: 'group',
    children: [
      {
        id: 'english-' + index,
        type: 'text',
        content: english,
        width: 908,
        height: 156,
        x: 86,
        y: 1380,
        size: 55,
        color: '#eaf5f1',
        font: 'reference',
        overflow: 'fit',
        minSize: 26,
        align: 'center',
        lineHeight: 1.12,
        weight: 800,
        highlight,
        effects: { shadow: { x: 0, y: 3, blur: 6, color: '#00101c' } },
      },
      {
        id: 'chinese-' + index,
        type: 'text',
        content: zh,
        width: 908,
        height: 68,
        x: 86,
        y: 1547,
        size: 43,
        color: '#d7eae4',
        font: 'reference',
        overflow: 'fit',
        minSize: 26,
        align: 'center',
        weight: 500,
      },
    ],
    timing: { at: first, in: first, duration: last - first },
  };
}

export default defineVideo({
  version: 3,
  name: 'Field Notes',
  canvas: {
    width: 1080,
    height: 1920,
    frameRate: 30,
    durationFrames: 900,
    backgroundColor: '#101d2b',
  },
  assets: {
    speaker: {
      kind: 'video',
      path: '../../tests/fixtures/generated/reference-motion/assets/speaker.mp4',
    },
    scenery: {
      kind: 'video',
      path: '../../tests/fixtures/generated/reference-motion/assets/water.mp4',
    },
    speech: {
      kind: 'audio',
      path: '../../tests/fixtures/generated/reference-motion/assets/speech-padded.wav',
    },
    score: {
      kind: 'audio',
      path: '../../tests/fixtures/generated/reference-motion/assets/score.wav',
    },
    captions: {
      kind: 'graphic',
      renderer: 'scene',
      durationFrames: 900,
      scene: {
        version: 1,
        units: 'px',
        children: [
          {
            id: 'shadow-gradient',
            type: 'rect',
            x: 0,
            y: 943,
            width: 1080,
            height: 977,
            fill: {
              angle: 180,
              stops: [
                { color: '#08162800', offset: 0 },
                { color: '#081628e6', offset: 1 },
              ],
            },
          },
          {
            id: 'masthead',
            type: 'text',
            content: 'FIELD NOTES / 国家公园',
            width: 908,
            height: 38,
            x: 86,
            y: 104,
            size: 26,
            color: '#eaf5f1',
            font: 'reference',
            overflow: 'fit',
            minSize: 26,
          },
          {
            id: 'masthead-rule',
            type: 'rect',
            x: 86,
            y: 149,
            width: {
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
                { at: 42, value: 270 },
              ],
            },
            height: 6,
            fill: '#54e1cc',
          },
          {
            id: 'lower-third',
            type: 'group',
            children: [
              {
                id: 'lower-card',
                type: 'rect',
                x: 86,
                y: 1120,
                width: 661,
                height: 159,
                fill: '#112233e8',
              },
              {
                id: 'lower-rule',
                type: 'rect',
                x: 86,
                y: 1120,
                width: 8,
                height: 159,
                fill: '#54e1cc',
              },
              {
                id: 'speaker-name',
                type: 'text',
                content: 'Barack Obama',
                width: 575,
                height: 72,
                x: 120,
                y: 1137,
                size: 54,
                color: '#eaf5f1',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
                weight: 800,
              },
              {
                id: 'speaker-detail',
                type: 'text',
                content: 'White House archive · 白宫档案',
                width: 575,
                height: 46,
                x: 120,
                y: 1210,
                size: 31,
                color: '#54e1cc',
                font: 'reference',
                overflow: 'fit',
                minSize: 26,
              },
            ],
            timing: { at: 45, duration: 120 },
            x: {
              keys: [
                {
                  at: 0,
                  value: -34,
                  easing: {
                    type: 'cubic-bezier',
                    x1: 0.32,
                    y1: 0,
                    x2: 0.18,
                    y2: 1,
                  },
                },
                { at: 16, value: 0 },
              ],
            },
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
                { at: 11, value: 1 },
                {
                  at: 106,
                  value: 1,
                  easing: {
                    type: 'cubic-bezier',
                    x1: 0.32,
                    y1: 0,
                    x2: 0.18,
                    y2: 1,
                  },
                },
                { at: 119, value: 0 },
              ],
            },
          },
          ...captions.map(timedCaption),
          {
            id: 'progress-rail',
            type: 'rect',
            x: 86,
            y: 1797,
            width: 908,
            height: 4,
            fill: '#ffffff40',
          },
          {
            id: 'progress',
            type: 'rect',
            x: 86,
            y: 1797,
            width: {
              keys: [
                { at: 0, value: 1, easing: 'linear' },
                { at: 899, value: 908 },
              ],
            },
            height: 4,
            fill: '#54e1cc',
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
      id: 'speaker-track',
      type: 'video',
      clips: [
        {
          id: 'talking-head',
          asset: 'speaker',
          at: 0,
          sourceIn: 300,
          sourceOut: 1200,
          visual: { fit: 'cover' },
        },
      ],
    },
    {
      id: 'b-roll',
      type: 'video',
      clips: [
        {
          id: 'first-b-roll',
          asset: 'scenery',
          at: 240,
          sourceIn: 30,
          sourceOut: 150,
          visual: { fit: 'cover' },
        },
        {
          id: 'second-b-roll',
          asset: 'scenery',
          at: 540,
          sourceIn: 240,
          sourceOut: 390,
          visual: { fit: 'cover' },
        },
      ],
    },
    {
      id: 'graphics',
      type: 'video',
      clips: [
        {
          id: 'field-graphics',
          asset: 'captions',
          at: 0,
          sourceIn: 0,
          sourceOut: 900,
        },
      ],
    },
    {
      id: 'speech-track',
      type: 'audio',
      clips: [
        {
          id: 'dialogue',
          asset: 'speech',
          at: 0,
          sourceIn: 300,
          sourceOut: 1200,
        },
      ],
      audioRole: 'dialogue',
    },
    {
      id: 'score-track',
      type: 'audio',
      clips: [
        {
          id: 'music',
          asset: 'score',
          at: 0,
          sourceIn: 0,
          sourceOut: 900,
          volume: 0.48,
          fadeIn: 25,
          fadeOut: 50,
        },
      ],
      audioRole: 'music',
    },
  ],
});
