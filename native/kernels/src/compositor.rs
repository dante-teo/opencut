use napi_derive::napi;

use crate::picture::FrameRange;

#[derive(Clone, Copy)]
#[napi(object)]
pub struct PictureClock {
    pub start: i64,
    pub end: i64,
    pub numerator: i64,
    pub denominator: i64,
}

#[derive(Clone, Copy)]
#[napi(object)]
pub struct PixelRect {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

#[napi(object)]
pub struct GroupStyle {
    pub matte: Option<String>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub scale: Option<f64>,
    pub rotation: Option<f64>,
    pub opacity: Option<f64>,
    pub blend: Option<String>,
    pub clip: Option<PixelRect>,
    pub blur: Option<f64>,
    pub backdrop_blur: Option<f64>,
}

struct Group {
    id: u32,
    style: GroupStyle,
    backdrop: String,
    content: String,
    matte: Option<String>,
}

#[napi(object)]
pub struct PicturePlacement {
    pub x: f64,
    pub y: f64,
    pub hold: bool,
}

#[napi]
pub struct PictureCompositor {
    width: i64,
    height: i64,
    clock: PictureClock,
    canvas: String,
    canvas_id: u32,
    group: Option<Group>,
    pending: Vec<String>,
}

fn round(value: f64) -> f64 {
    let lower = value.floor();
    if value - lower < 0.5 {
        lower
    } else {
        lower + 1.
    }
}

#[napi]
pub fn scale_preview_group(
    mut style: GroupStyle,
    project_width: u32,
    project_height: u32,
    width: u32,
    height: u32,
) -> GroupStyle {
    let scale_x = f64::from(width) / f64::from(project_width);
    let scale_y = f64::from(height) / f64::from(project_height);
    let sigma = scale_x.min(scale_y);
    style.x = style.x.map(|x| round(x * scale_x));
    style.y = style.y.map(|y| round(y * scale_y));
    style.blur = style.blur.map(|blur| blur * sigma);
    style.backdrop_blur = style.backdrop_blur.map(|blur| blur * sigma);
    if let Some(clip) = &mut style.clip {
        let edge = |value, scale| round(value as f64 * scale) as i64;
        let right = edge(clip.x + clip.width, scale_x);
        let bottom = edge(clip.y + clip.height, scale_y);
        // A nonempty project rectangle can round to zero preview pixels.
        clip.x = edge(clip.x, scale_x).min(i64::from(width) - 1);
        clip.y = edge(clip.y, scale_y).min(i64::from(height) - 1);
        clip.width = (right - clip.x).max(1);
        clip.height = (bottom - clip.y).max(1);
    }
    style
}

impl PictureCompositor {
    fn color_surface(&self, label: &str, color: &str) -> String {
        let (width, height) = (self.width, self.height);
        let PictureClock {
            start,
            end,
            numerator,
            denominator,
        } = self.clock;
        let count = end - start;
        format!(
            "color=c={color}:s={width}x{height}:r={numerator}/{denominator},format=rgba,trim=end_frame={count},settb=1/{numerator},setpts=(N+{start})*{denominator}[{label}]"
        )
    }

    fn next_canvas(&mut self) -> String {
        self.canvas_id += 1;
        format!("canvas{}", self.canvas_id)
    }

    fn enabled(&self, from: i64, to: i64) -> String {
        format!(
            "gte(n,{})*lt(n,{})",
            from - self.clock.start,
            to - self.clock.start
        )
    }

    fn isolate_group(&mut self, group: Group) {
        let Group {
            id,
            style,
            backdrop,
            content,
            matte,
        } = group;
        let name = |kind| format!("group{id}{kind}");
        let mut foreground = content.clone();
        let mut background = backdrop;
        let alpha = name("alpha");
        let overlay = |under: &str, over: &str, output: &str, x: f64, y: f64| {
            format!(
                "[{under}][{over}]overlay=x={x}:y={y}:format=rgb:alpha=straight:eof_action=pass:repeatlast=0[{output}]"
            )
        };
        if let Some(matte) = matte {
            let (rgb, rgba, mask, masked, matted) = (
                name("rgb"),
                name("rgba"),
                name("mask"),
                name("masked"),
                name("matted"),
            );
            self.pending.extend([
                format!("[{content}]split[{rgb}][{rgba}]"),
                format!("[{rgba}]alphaextract[{alpha}]"),
                format!("[{matte}]alphaextract[{mask}]"),
                format!("[{alpha}][{mask}]blend=all_mode=multiply:shortest=1[{masked}]"),
                format!("[{rgb}][{masked}]alphamerge[{matted}]"),
            ]);
            foreground = matted;
        }
        let (width, height) = (self.width, self.height);
        let mut transforms = vec!["format=rgba".to_owned()];
        if let Some(PixelRect {
            x,
            y,
            width: w,
            height: h,
        }) = style.clip
        {
            transforms.push(format!("crop={w}:{h}:{x}:{y}:exact=1"));
            transforms.push(format!("pad={width}:{height}:{x}:{y}:color=black@0"));
        }
        let scale = style.scale.unwrap_or(1.);
        let (w, h) = (
            round(width as f64 * scale).max(1.),
            round(height as f64 * scale).max(1.),
        );
        if let Some(blur) = style.blur.filter(|&v| v != 0.) {
            transforms.extend([
                "format=gbrap".into(),
                "premultiply=inplace=1".into(),
                format!("gblur=sigma={blur}:steps=2"),
                "unpremultiply=inplace=1".into(),
                "format=rgba".into(),
            ]);
        }
        if scale != 1. {
            transforms.extend([format!("scale={w}:{h}:flags=bicubic"), "setsar=1".into()]);
        }
        if let Some(rotation) = style.rotation.filter(|&v| v != 0.) {
            transforms.push(format!("rotate={rotation}*PI/180:fillcolor=black@0"));
        }
        if let Some(opacity) = style.opacity.filter(|&v| v != 1.) {
            transforms.push(format!("lut=a=val*{opacity}"));
        }
        let styled = name("styled");
        let output = name("output");
        self.pending
            .push(format!("[{foreground}]{}[{styled}]", transforms.join(",")));
        let x = style.x.unwrap_or(0.) + round((width as f64 - w) / 2.);
        let y = style.y.unwrap_or(0.) + round((height as f64 - h) / 2.);
        let blend = style.blend.as_deref().filter(|blend| *blend != "normal");
        let backdrop_blur = style.backdrop_blur.filter(|&v| v != 0.);
        if backdrop_blur.is_none() && blend.is_none() {
            self.pending
                .push(overlay(&background, &styled, &output, x, y));
            self.canvas = output;
            return;
        }
        let pad = name("pad");
        let aligned = name("aligned");
        self.pending.push(self.color_surface(&pad, "black@0"));
        self.pending.push(overlay(&pad, &styled, &aligned, x, y));
        foreground = aligned;
        if let Some(blur) = backdrop_blur {
            let (input, blur_rgba, blur_mask, original, blurred_input, blurred, masked, combined) = (
                name("foreground"),
                name("blurMaskRgba"),
                name("blurMask"),
                name("backdrop"),
                name("blurInput"),
                name("blurred"),
                name("maskedBlur"),
                name("blurComposite"),
            );
            self.pending.extend([
                format!("[{foreground}]split[{input}][{blur_rgba}]"),
                format!("[{blur_rgba}]alphaextract[{blur_mask}]"),
                format!("[{background}]split[{original}][{blurred_input}]"),
                format!("[{blurred_input}]format=gbrp,gblur=sigma={blur}:steps=2[{blurred}]"),
                format!("[{blurred}][{blur_mask}]alphamerge[{masked}]"),
                overlay(&original, &masked, &combined, 0., 0.),
            ]);
            background = combined;
            foreground = input;
        }
        if let Some(blend) = blend {
            let operation = if blend == "overlay" {
                "all_expr='if(lte(A,127),2*A*B/255,255-2*(255-A)*(255-B)/255)'".to_owned()
            } else {
                format!("all_mode={blend}")
            };
            let (rgba, rgb, alpha, under, under_rgb, under_color, over_color, mixed, over) = (
                name("blendRgba"),
                name("blendRGB"),
                name("blendAlpha"),
                name("under"),
                name("underRGB"),
                name("underColor"),
                name("overColor"),
                name("mixed"),
                name("over"),
            );
            self.pending.extend([
                format!("[{foreground}]split[{rgba}][{rgb}]"),
                format!("[{rgba}]alphaextract[{alpha}]"),
                format!("[{background}]split[{under}][{under_rgb}]"),
                format!("[{under_rgb}]format=gbrp[{under_color}]"),
                format!("[{rgb}]format=gbrp[{over_color}]"),
                format!("[{under_color}][{over_color}]blend={operation}:shortest=1[{mixed}]"),
                format!("[{mixed}][{alpha}]alphamerge[{over}]"),
            ]);
            background = under;
            foreground = over;
        }
        self.pending
            .push(overlay(&background, &foreground, &output, 0., 0.));
        self.canvas = output;
    }
}

#[napi]
impl PictureCompositor {
    #[napi(constructor)]
    pub fn new(width: i64, height: i64, clock: PictureClock) -> Self {
        Self {
            width,
            height,
            clock,
            canvas: "canvas0".into(),
            canvas_id: 0,
            group: None,
            pending: Vec::new(),
        }
    }

    #[napi]
    pub fn background(&self, color: String) -> String {
        self.color_surface(&self.canvas, &color)
    }

    #[napi(getter)]
    pub fn canvas(&self) -> String {
        self.canvas.clone()
    }

    #[napi]
    pub fn finish_group(&mut self) {
        if let Some(group) = self.group.take() {
            self.isolate_group(group);
        }
    }

    #[napi]
    pub fn begin_group(
        &mut self,
        id: u32,
        #[napi(ts_arg_type = "import('@opencut/shared').VisualGroup")] style: GroupStyle,
        track: Option<String>,
    ) {
        if self.group.is_none() {
            let content = format!("group{id}content");
            let matte = style.matte.as_ref().map(|_| format!("group{id}matte"));
            self.pending.push(self.color_surface(&content, "black@0"));
            if let Some(matte) = &matte {
                self.pending.push(self.color_surface(matte, "black@0"));
            }
            self.group = Some(Group {
                id,
                style,
                backdrop: self.canvas.clone(),
                content,
                matte,
            });
        }
        let group = self.group.as_ref().expect("group initialized");
        self.canvas = if group.style.matte.is_some() && track == group.style.matte {
            group.matte.as_ref().expect("matte initialized").clone()
        } else {
            group.content.clone()
        };
    }

    #[napi]
    pub fn end_layer(&mut self, track: Option<String>) {
        if let Some(group) = &mut self.group {
            if group.style.matte.is_some() && track == group.style.matte {
                group.matte = Some(self.canvas.clone());
            } else {
                group.content.clone_from(&self.canvas);
            }
        }
    }

    #[napi]
    pub fn resume_backdrop(&mut self, input: u32) {
        let next = self.next_canvas();
        let PictureClock {
            start,
            numerator,
            denominator,
            ..
        } = self.clock;
        self.pending.push(format!(
            "[{input}:v]format=rgba,settb=1/{numerator},setpts=(N+{start})*{denominator}[{next}]"
        ));
        self.canvas = next;
    }

    #[napi]
    pub fn overlay(
        &mut self,
        label: String,
        placement: PicturePlacement,
        from: i64,
        to: i64,
        excluded: Vec<FrameRange>,
    ) {
        let PicturePlacement { x, y, hold } = placement;
        let mut gate = self.enabled(from, to);
        for range in excluded {
            gate.push_str(&format!(
                "*(1-{})",
                self.enabled(range.start_frame, range.end_frame)
            ));
        }
        let sync = if hold {
            "repeatlast=1"
        } else {
            "eof_action=pass:repeatlast=0"
        };
        let next = self.next_canvas();
        let canvas = &self.canvas;
        self.pending.push(format!("[{canvas}][{label}]overlay=x={x}:y={y}:{sync}:format=rgb:alpha=straight:enable='{gate}'[{next}]"));
        self.canvas = next;
    }

    #[napi]
    pub fn blend_transition(&mut self, label: String, from: i64, to: i64) {
        self.pending.extend([
            format!("[{label}out]format=gbrap,premultiply=inplace=1[{label}a]"),
            format!("[{label}in]format=gbrap,premultiply=inplace=1[{label}b]"),
            format!("[{label}a][{label}b]blend=all_mode=addition:shortest=1,unpremultiply=inplace=1,format=rgba[{label}]"),
        ]);
        self.overlay(
            label,
            PicturePlacement {
                x: 0.,
                y: 0.,
                hold: false,
            },
            from,
            to,
            vec![],
        );
    }

    #[napi]
    pub fn take_filters(&mut self) -> Vec<String> {
        std::mem::take(&mut self.pending)
    }
}
