use napi::{Env, JsFunction, JsObject, JsUnknown, Result};
use napi_derive::napi;

#[napi(object)]
pub struct Edges {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

#[napi(object)]
pub struct MediaPaint {
    pub x: f64,
    pub y: f64,
    pub angle: f64,
    pub center_x: f64,
    pub center_y: f64,
    pub scaled_width: f64,
    pub scaled_height: f64,
    pub layer_width: f64,
    pub layer_height: f64,
    pub crop_x: f64,
    pub crop_y: f64,
    pub opacity: f64,
    pub visible: bool,
    pub crop: Option<Edges>,
}

#[napi(object)]
pub struct TextPaint {
    pub x: f64,
    pub y: f64,
    pub offset_x: f64,
    pub offset_y: f64,
    pub angle: f64,
    pub scale: f64,
    pub opacity: f64,
}

#[napi(object)]
pub struct TransitionPaint {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub alpha: f64,
    pub clip: Edges,
    pub blur: Option<String>,
    pub color: Option<String>,
    pub color_opacity: f64,
    pub skip_mask: bool,
}

#[napi(object)]
pub struct LayerPaint {
    pub width: f64,
    pub height: f64,
    pub media: Option<MediaPaint>,
    pub text: Option<TextPaint>,
    pub transition: Option<TransitionPaint>,
}

#[napi(object)]
pub struct LayerReadback {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[napi(object)]
pub struct LayerMotion {
    pub min_x: f64,
    pub max_x: f64,
    pub min_y: f64,
    pub max_y: f64,
    pub changing_rotation: bool,
}

#[napi]
pub fn layer_readback_bounds(
    width: u32,
    height: u32,
    layer: MediaPaint,
    motion: Option<LayerMotion>,
) -> Option<LayerReadback> {
    let motion = motion.unwrap_or(LayerMotion {
        min_x: 0.,
        max_x: 0.,
        min_y: 0.,
        max_y: 0.,
        changing_rotation: false,
    });
    if !layer.visible
        || motion.min_x > motion.max_x
        || motion.min_y > motion.max_y
        || ![
            layer.angle,
            layer.center_x,
            layer.center_y,
            layer.layer_width,
            layer.layer_height,
            motion.min_x,
            motion.max_x,
            motion.min_y,
            motion.max_y,
        ]
        .into_iter()
        .all(f64::is_finite)
    {
        return None;
    }
    let (radius_x, radius_y) = if motion.changing_rotation {
        let radius = layer.layer_width.hypot(layer.layer_height) / 2.;
        (radius, radius)
    } else {
        let (sin, cos) = layer.angle.sin_cos();
        (
            (layer.layer_width * cos.abs() + layer.layer_height * sin.abs()) / 2.,
            (layer.layer_width * sin.abs() + layer.layer_height * cos.abs()) / 2.,
        )
    };
    // Enclose the entire rotated clip, including antialiased edges. Round
    // outward to even pixels and intersect with the original canvas.
    let edges = |center: f64, min: f64, max: f64, radius: f64, extent: u32| {
        let start = ((center + min - radius - 2.) / 2.).floor() * 2.;
        let end = ((center + max + radius + 2.) / 2.).ceil() * 2.;
        (
            start.clamp(0., f64::from(extent)) as u32,
            end.clamp(0., f64::from(extent)) as u32,
        )
    };
    let (x, right) = edges(layer.center_x, motion.min_x, motion.max_x, radius_x, width);
    let (y, bottom) = edges(layer.center_y, motion.min_y, motion.max_y, radius_y, height);
    (x < right && y < bottom && (x != 0 || y != 0 || right != width || bottom != height)).then(
        || LayerReadback {
            x,
            y,
            width: right - x,
            height: bottom - y,
        },
    )
}

// Keep drawing on the same Skia canvas as the compatibility backend so
// edge coverage, alpha quantization and sampling use the same operators.
struct Canvas {
    env: Env,
    context: JsObject,
}

impl Canvas {
    fn call(&self, name: &str, args: &[JsUnknown]) -> Result<()> {
        let f: JsFunction = self.context.get_named_property(name)?;
        f.call(Some(&self.context), args)?;
        Ok(())
    }

    fn numbers(&self, name: &str, values: &[f64]) -> Result<()> {
        let mut args = Vec::with_capacity(values.len());
        for &value in values {
            args.push(self.env.create_double(value)?.into_unknown());
        }
        self.call(name, &args)
    }

    fn image(&self, image: JsObject, values: &[f64]) -> Result<()> {
        let mut args = vec![image.into_unknown()];
        for &value in values {
            args.push(self.env.create_double(value)?.into_unknown());
        }
        self.call("drawImage", &args)
    }

    fn alpha(&mut self, value: f64) -> Result<()> {
        self.context
            .set_named_property("globalAlpha", self.env.create_double(value)?)
    }

    fn property(&mut self, name: &str, value: &str) -> Result<()> {
        self.context
            .set_named_property(name, self.env.create_string(value)?)
    }

    fn transform_transition(
        &mut self,
        ramp: &TransitionPaint,
        width: f64,
        height: f64,
    ) -> Result<()> {
        if ramp.x != 0. || ramp.y != 0. {
            self.numbers("translate", &[ramp.x, ramp.y])?;
        }
        if ramp.scale != 1. {
            self.numbers("translate", &[width / 2., height / 2.])?;
            self.numbers("scale", &[ramp.scale, ramp.scale])?;
            self.numbers("translate", &[-width / 2., -height / 2.])?;
        }
        if let Some(filter) = &ramp.blur {
            self.property("filter", filter)?;
        }
        Ok(())
    }

    fn finish_transition(&mut self, ramp: TransitionPaint, width: f64, height: f64) -> Result<()> {
        if ramp.skip_mask {
            return Ok(());
        }
        let full = [0., 0., width, height];
        let Edges {
            left,
            top,
            right,
            bottom,
        } = ramp.clip;
        self.call("save", &[])?;
        if ramp.alpha == 0. {
            self.numbers("clearRect", &full)?;
        } else {
            if left != 0. {
                self.numbers("clearRect", &[0., 0., left, height])?;
            }
            if top != 0. {
                self.numbers("clearRect", &[0., 0., width, top])?;
            }
            self.numbers("clearRect", &[right, 0., width, height])?;
            self.numbers("clearRect", &[0., bottom, width, height])?;
            if ramp.alpha != 1. {
                self.property("globalCompositeOperation", "destination-in")?;
                self.property("fillStyle", "#fff")?;
                self.alpha(ramp.alpha)?;
                self.numbers("fillRect", &full)?;
            }
        }
        if let Some(color) = ramp.color {
            self.property("globalCompositeOperation", "lighter")?;
            self.alpha(ramp.color_opacity)?;
            self.property("fillStyle", &color)?;
            self.numbers("fillRect", &full)?;
        }
        self.call("restore", &[])
    }

    fn media_layer(&mut self, image: JsObject, layer: MediaPaint) -> Result<()> {
        if !layer.visible {
            return Ok(());
        }
        self.call("save", &[])?;
        if layer.angle != 0. {
            self.numbers("translate", &[layer.center_x, layer.center_y])?;
            self.numbers("rotate", &[layer.angle])?;
            self.numbers("translate", &[-layer.center_x, -layer.center_y])?;
        }
        self.alpha(layer.opacity)?;
        self.call("beginPath", &[])?;
        let Edges {
            left,
            top,
            right,
            bottom,
        } = layer.crop.unwrap_or(Edges {
            left: 0.,
            top: 0.,
            right: 0.,
            bottom: 0.,
        });
        let (x, y, w, h) = (layer.x, layer.y, layer.layer_width, layer.layer_height);
        self.numbers(
            "rect",
            &[
                x + left * w,
                y + top * h,
                (1. - left - right) * w,
                (1. - top - bottom) * h,
            ],
        )?;
        self.call("clip", &[])?;
        self.image(
            image,
            &[
                x - layer.crop_x,
                y - layer.crop_y,
                layer.scaled_width,
                layer.scaled_height,
            ],
        )?;
        self.call("restore", &[])
    }

    fn text_layer(
        &mut self,
        image: JsObject,
        layer: TextPaint,
        width: f64,
        height: f64,
    ) -> Result<()> {
        self.call("save", &[])?;
        self.alpha(layer.opacity)?;
        self.numbers(
            "translate",
            &[width / 2. + layer.offset_x, height / 2. + layer.offset_y],
        )?;
        self.numbers("rotate", &[layer.angle])?;
        self.numbers("scale", &[layer.scale, layer.scale])?;
        self.numbers("translate", &[-width / 2., -height / 2.])?;
        self.image(image, &[layer.x, layer.y])?;
        self.call("restore", &[])
    }
}

#[napi]
pub fn paint_picture_layer(
    env: Env,
    context: JsObject,
    image: Option<JsObject>,
    plan: LayerPaint,
) -> Result<()> {
    let LayerPaint {
        width,
        height,
        media,
        text,
        transition,
    } = plan;
    let mut canvas = Canvas { env, context };
    canvas.numbers("clearRect", &[0., 0., width, height])?;
    canvas.call("save", &[])?;
    if let Some(ramp) = &transition {
        canvas.transform_transition(ramp, width, height)?;
    }
    if let Some(image) = image {
        if let Some(text) = text {
            canvas.text_layer(image, text, width, height)?;
        } else if let Some(media) = media {
            canvas.media_layer(image, media)?;
        }
    }
    canvas.call("restore", &[])?;
    if let Some(ramp) = transition {
        canvas.finish_transition(ramp, width, height)?;
    }
    Ok(())
}
