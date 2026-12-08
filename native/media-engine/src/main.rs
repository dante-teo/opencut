mod audio;
mod audio_packets;
mod dialogue;
mod embedded_frames;
mod frame_selection;
mod owned_codec;
mod packets;
mod picture_render;
mod probe_records;
mod recipe_pipeline;
mod super_resolution;
mod video;

use std::error::Error;
use std::io::{self, BufWriter, Write};
use std::path::PathBuf;
use std::process::{self, ChildStdout, Command, Stdio};
use std::time::Duration;

use serde::Deserialize;

const PROTOCOL: u32 = 10;
type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    protocol: u32,
    release: String,
    max_allocation_bytes: Option<u32>,
    job: Job,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Job {
    GraphicAudio {
        path: PathBuf,
        samples: usize,
        window: usize,
        hop: usize,
        waveform: usize,
        bins: usize,
    },
    CompareAudioPackets {
        approved: PathBuf,
        delivered: PathBuf,
        include_timing: bool,
    },
    DialogueProfile {
        path: PathBuf,
    },
    RenderReviewAudio {
        inputs: Vec<PathBuf>,
        filter: String,
        path: PathBuf,
        delay_samples: u64,
        samples: u64,
    },
    FrameIndex {
        path: PathBuf,
        stream: u32,
    },
    FrameTiles {
        request: frame_selection::Tiles,
    },
    PictureTrim {
        request: frame_selection::Trim,
    },
    PicturePackets {
        path: PathBuf,
        time_base: String,
        details: bool,
        access_codec: Option<String>,
    },
    PictureCodec {
        args: Vec<String>,
        input: bool,
        max_file_bytes: Option<u64>,
    },
    SoftwareRecipe {
        args: Vec<String>,
        max_file_bytes: u64,
        max_resident_bytes: u64,
        timeout_ms: u64,
    },
    RecipePipeline {
        pipeline: recipe_pipeline::Pipeline,
        max_file_bytes: u64,
        max_resident_bytes: u64,
        timeout_ms: u64,
    },
    AuditSuperResolution {
        audit: super_resolution::Audit,
    },
    EmbeddedFrames {
        request: embedded_frames::SampleRequest,
    },
    RenderPicture,
    VerifyPictureRange {
        path: PathBuf,
        start: u32,
        end: u32,
    },
    CountVideo {
        path: PathBuf,
    },
}

fn media_tool(tool: &str, max_allocation_bytes: Option<u32>) -> Command {
    let mut command = Command::new(tool);
    if let Some(limit) = max_allocation_bytes {
        command.args(["-max_alloc", &limit.to_string()]);
    }
    command
        .args(["-v", "error"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    command
}

fn process_output<T>(
    mut command: Command,
    consume: impl FnOnce(&mut ChildStdout) -> Result<T>,
) -> Result<T> {
    let tool = command.get_program().to_string_lossy().into_owned();
    let output = owned_codec::start(&mut command).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            format!("Required executable '{tool}' was not found on PATH. Install FFmpeg/ffprobe manually to use media commands.")
        } else {
            format!("Cannot start {tool}: {err}")
        }
    })?;
    let mut output = output.expect("piped stdout");
    let value = match consume(&mut output) {
        Ok(value) => value,
        Err(error) => {
            // Reap before closing the pipe. Closing it first lets a blocked
            // writer report EPIPE and obscure the reader's actual failure.
            owned_codec::stop();
            owned_codec::wait()?;
            return Err(error);
        }
    };
    drop(output);
    let status = owned_codec::wait()?;
    if !status.success() {
        return Err(format!("{tool} failed ({status}).").into());
    }
    Ok(value)
}

fn application_version() -> Result<String> {
    #[derive(Deserialize)]
    struct Manifest {
        version: String,
    }
    let manifest: Manifest = serde_json::from_str(include_str!("../../../package.json"))?;
    Ok(manifest.version)
}

fn run() -> Result<()> {
    let version = application_version()?;
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--version"), None, None) => {
            println!("{version}");
            return Ok(());
        }
        (Some("--protocol"), None, None) => {
            println!("{version} {PROTOCOL}");
            return Ok(());
        }
        (Some("--job"), Some(request), None) => {
            let request: Request = serde_json::from_str(&request)?;
            if request.protocol != PROTOCOL || request.release != version {
                return Err(format!(
                    "Incompatible OpenCut media engine. Expected release {version} and protocol {PROTOCOL}."
                )
                .into());
            }
            // Read exactly one bounded plan. The same pipe remains open so
            // its EOF can cancel the running job.
            let picture_plan = if matches!(request.job, Job::RenderPicture) {
                Some(picture_render::read_plan(io::stdin().lock())?)
            } else {
                None
            };
            owned_codec::watch_owner(matches!(
                &request.job,
                Job::PictureCodec { .. } | Job::SoftwareRecipe { .. } | Job::RecipePipeline { .. }
            ))?;
            let limit = request.max_allocation_bytes;
            let mut output = BufWriter::with_capacity(64 * 1024, io::stdout().lock());
            match request.job {
                Job::GraphicAudio {
                    path,
                    samples,
                    window,
                    hop,
                    waveform,
                    bins,
                } => {
                    let settings = audio::Settings::new(samples, window, hop, waveform, bins)?;
                    let mut command = media_tool("ffmpeg", limit);
                    command
                        .args([
                            "-nostdin",
                            "-xerror",
                            "-filter_threads",
                            "1",
                            "-threads",
                            "1",
                            "-i",
                        ])
                        .arg(path)
                        .args([
                            "-map", "0:a:0", "-ar", "48000", "-ac", "1", "-f", "f32le", "pipe:1",
                        ]);
                    process_output(command, |pcm| audio::measure(pcm, &mut output, settings))?;
                }
                Job::CompareAudioPackets {
                    approved,
                    delivered,
                    include_timing,
                } => {
                    let scan = |path: &std::path::Path| {
                        let mut command = media_tool("ffprobe", limit);
                        let entries = if include_timing {
                            "packet=stream_index,size,data_hash,pts,dts,duration:packet_side_data=skip_samples,discard_padding:stream=index,codec_name,time_base"
                        } else {
                            "packet=stream_index,size,data_hash:stream=index,codec_name"
                        };
                        // Keep stream tags and unrelated side data out of compact records.
                        command
                            .args([
                                "-select_streams",
                                "a",
                                "-show_data_hash",
                                "sha256",
                                "-show_entries",
                                entries,
                                "-of",
                                "compact=p=1:nk=0",
                            ])
                            .arg(path);
                        let name = path.to_string_lossy();
                        process_output(command, |input| {
                            audio_packets::scan(input, &name, include_timing)
                        })
                    };
                    let expected = scan(&approved)?;
                    let actual = scan(&delivered)?;
                    audio_packets::compare(&expected, &actual, include_timing, &mut output)?;
                }
                Job::DialogueProfile { path } => {
                    let mut command = media_tool("ffmpeg", limit);
                    command.args(["-nostdin", "-xerror", "-filter_threads", "1", "-i"])
                        .arg(path)
                        .args([
                            "-map", "0:a:0", "-af",
                            "biquad=b0=1.53512485958697:b1=-2.69169618940638:b2=1.19839281085285:a1=-1.69065929318241:a2=0.73248077421585:precision=f64,biquad=b0=1:b1=-2:b2=1:a1=-1.99004745483398:a2=0.99007225036621:precision=f64",
                            "-ar", "12000", "-ac", "2", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1",
                        ]);
                    process_output(command, |samples| dialogue::profile(samples, &mut output))?;
                }
                Job::RenderReviewAudio {
                    inputs,
                    filter,
                    path,
                    delay_samples,
                    samples,
                } => {
                    let mut command = media_tool("ffmpeg", limit);
                    command.args(["-nostdin", "-n", "-xerror", "-filter_complex_threads", "1"]);
                    for input in inputs {
                        command.arg("-i").arg(input);
                    }
                    let graph = format!(
                        "{filter};[audio]adelay={delay_samples}S:all=1,apad,atrim=end_sample={samples}[review]"
                    );
                    command
                        .args([
                            "-filter_complex",
                            &graph,
                            "-map",
                            "[review]",
                            "-c:a",
                            "pcm_s16le",
                        ])
                        .arg(path);
                    process_output(command, |mut stdout| {
                        io::copy(&mut stdout, &mut io::sink())
                            .map(|_| ())
                            .map_err(Into::into)
                    })?;
                }
                Job::FrameIndex { path, stream } => {
                    let mut command = media_tool("ffprobe", limit);
                    command
                        .args([
                            "-select_streams",
                            &stream.to_string(),
                            "-show_frames",
                            "-show_entries",
                            "frame=pts,best_effort_timestamp,duration,pkt_duration",
                            "-of",
                            "compact=p=1:nk=0",
                        ])
                        .arg(path);
                    process_output(command, |frames| video::index(frames, &mut output))?;
                }
                Job::FrameTiles { request } => frame_selection::tiles(request, limit)?,
                Job::PictureTrim { request } => frame_selection::trim(request, limit, &mut output)?,
                Job::PicturePackets {
                    path,
                    time_base,
                    details,
                    access_codec,
                } => {
                    let mut command = media_tool("ffprobe", limit);
                    command.args([
                        "-select_streams", "v:0", "-show_packets", "-show_streams",
                        "-show_data_hash", "sha256", "-show_entries",
                        "packet=pts,dts,duration,size,data_hash,pos,flags:stream=extradata_hash",
                        "-of", "compact=p=1:nk=0",
                    ]).arg(&path);
                    if let Err(error) = process_output(command, |input| {
                        packets::inspect(
                            input,
                            &mut output,
                            &path,
                            &time_base,
                            details,
                            access_codec.as_deref(),
                        )
                    }) {
                        packets::report_early_stop(error, &mut output)?;
                    }
                }
                Job::PictureCodec {
                    args,
                    input,
                    max_file_bytes,
                } => {
                    picture_render::codec(args, limit, input, max_file_bytes, None)?;
                }
                Job::SoftwareRecipe {
                    args,
                    max_file_bytes,
                    max_resident_bytes,
                    timeout_ms,
                } => {
                    picture_render::codec(
                        args,
                        limit,
                        false,
                        Some(max_file_bytes),
                        Some(owned_codec::Limits {
                            timeout: Duration::from_millis(timeout_ms),
                            resident_bytes: max_resident_bytes,
                        }),
                    )?;
                }
                Job::RecipePipeline {
                    pipeline,
                    max_file_bytes,
                    max_resident_bytes,
                    timeout_ms,
                } => recipe_pipeline::run(
                    pipeline,
                    limit,
                    max_file_bytes,
                    owned_codec::Limits {
                        timeout: Duration::from_millis(timeout_ms),
                        resident_bytes: max_resident_bytes,
                    },
                )?,
                Job::AuditSuperResolution { audit } => {
                    super_resolution::run(audit, limit, &mut output)?;
                }
                Job::EmbeddedFrames { request } => {
                    embedded_frames::sample(request, limit, &mut output)?;
                }
                Job::RenderPicture => {
                    picture_render::render(
                        picture_plan.expect("the picture plan was read before launch"),
                        limit,
                        &mut output,
                    )?;
                }
                Job::VerifyPictureRange { path, start, end } => {
                    let mut command = media_tool("ffprobe", limit);
                    command
                        .args([
                            "-count_packets",
                            "-select_streams",
                            "v:0",
                            "-show_entries",
                            "stream=nb_read_packets",
                            "-of",
                            "csv=p=0",
                        ])
                        .arg(path);
                    process_output(command, |source| {
                        picture_render::verify_range(source, start, end)
                    })?;
                }
                Job::CountVideo { path } => {
                    let mut command = media_tool("ffprobe", limit);
                    command
                        .args([
                            "-count_frames",
                            "-select_streams",
                            "v:0",
                            "-show_entries",
                            "stream=nb_read_frames",
                            "-of",
                            "json",
                        ])
                        .arg(path);
                    process_output(command, |frames| video::count(frames, &mut output))?;
                }
            }
            output.flush()?;
        }
        _ => return Err("Expected --version, --protocol, or --job with a media request.".into()),
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("{err}");
        process::exit(
            err.downcast_ref::<owned_codec::LimitError>()
                .map_or(1, owned_codec::LimitError::exit_code),
        );
    }
}
