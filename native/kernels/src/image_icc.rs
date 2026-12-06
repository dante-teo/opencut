use image::{ImageDecoder, ImageFormat, ImageReader};
use moxcms::{ColorProfile, ProfileText};
use napi::{Env, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;
use std::{fs::File, io::BufReader};

#[napi(object)]
pub struct ImageIcc {
    pub status: String,
    pub description: Option<String>,
    pub bytes: Option<u32>,
}

fn profile_description(profile: &[u8]) -> Option<String> {
    let text = match ColorProfile::new_from_slice(profile).ok()?.description? {
        ProfileText::PlainString(text) => text,
        ProfileText::Description(text) => text.ascii_string,
        ProfileText::Localizable(mut entries) => {
            let i = entries
                .iter()
                .position(|entry| entry.language == "en")
                .unwrap_or(0);
            if entries.is_empty() {
                return None;
            }
            entries.swap_remove(i).value
        }
    };
    let text = text.trim_matches(|c: char| c.is_control() || c.is_whitespace());
    (!text.is_empty()).then(|| text.to_owned())
}

fn read_image_icc(path: &str) -> image::ImageResult<ImageIcc> {
    let reader = ImageReader::new(BufReader::new(File::open(path)?)).with_guessed_format()?;
    let status = |status: &str| ImageIcc {
        status: status.into(),
        description: None,
        bytes: None,
    };
    if !matches!(
        reader.format(),
        Some(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::Tiff | ImageFormat::WebP)
    ) {
        return Ok(status("unsupported-format"));
    }
    Ok(match reader.into_decoder()?.icc_profile()? {
        Some(profile) => ImageIcc {
            status: "embedded".into(),
            description: profile_description(&profile),
            bytes: u32::try_from(profile.len()).ok(),
        },
        None => status("absent"),
    })
}

pub struct ReadImageIcc(String);

impl Task for ReadImageIcc {
    type Output = ImageIcc;
    type JsValue = ImageIcc;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(read_image_icc(&self.0).unwrap_or_else(|_| ImageIcc {
            status: "unreadable".into(),
            description: None,
            bytes: None,
        }))
    }

    fn resolve(&mut self, _: Env, result: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(result)
    }
}

#[napi]
pub fn inspect_image_icc(path: String) -> AsyncTask<ReadImageIcc> {
    AsyncTask::new(ReadImageIcc(path))
}
