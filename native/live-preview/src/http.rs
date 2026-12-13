use crate::{
    clip_decode::ClipDecodes,
    clip_preview_cache::ClipPreviewCache,
    model::Kind,
    session::{
        ClipPreviewKind, Control, EditStreams, LeaseRequest, PreviewRequest, Rejection, Resources,
    },
};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post},
};
use futures_util::{StreamExt, stream};
use std::{collections::HashMap, convert::Infallible, io::SeekFrom, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    sync::{Semaphore, mpsc, oneshot, watch},
};
use tokio_util::io::ReaderStream;

#[derive(Clone)]
pub struct Web {
    pub host: String,
    pub origin: String,
    pub files: Arc<HashMap<&'static str, (&'static str, Bytes)>>,
    pub updates: watch::Receiver<Arc<crate::model::PublishedSnapshot>>,
    pub edits: EditStreams,
    pub controls: mpsc::Sender<Control>,
    pub resources: Resources,
    pub streams: Arc<Semaphore>,
    pub clip_previews: Arc<ClipPreviewCache>,
    pub clip_decodes: ClipDecodes,
}

pub fn router(web: Web, token: &str) -> Router {
    // Explicit routes keep project and session directories outside the web root.
    let prefix = format!("/{token}");
    Router::new()
        .route(&format!("{prefix}/"), get(index))
        .route(&format!("{prefix}/static/{{name}}"), get(asset))
        .route(&format!("{prefix}/events"), get(events))
        .route(&format!("{prefix}/snapshot"), get(snapshot))
        .route(&format!("{prefix}/status"), get(status))
        .route(&format!("{prefix}/preview"), post(preview))
        .route(&format!("{prefix}/lease"), post(lease))
        .route(&format!("{prefix}/retry"), post(retry))
        .route(&format!("{prefix}/media/{{id}}"), get(read_media))
        .route(
            &format!("{prefix}/thumbnail/{{generation}}/{{id}}/{{slot}}"),
            get(thumbnail),
        )
        .route(
            &format!("{prefix}/waveform/{{generation}}/{{id}}"),
            get(waveform),
        )
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(web.clone(), same_origin))
        .with_state(web)
}

async fn same_origin(State(web): State<Web>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    if headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        != Some(web.host.as_str())
        || headers
            .get(header::ORIGIN)
            .is_some_and(|value| value.to_str().ok() != Some(web.origin.as_str()))
        || (request.method() == axum::http::Method::POST && !headers.contains_key(header::ORIGIN))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
            .parse().unwrap());
    response
}

async fn asset(State(web): State<Web>, Path(name): Path<String>) -> Response {
    static_file(web, &name)
}

async fn index(State(web): State<Web>) -> Response {
    static_file(web, "index.html")
}

fn static_file(web: Web, name: &str) -> Response {
    let Some((mime, body)) = web.files.get(name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    file_response(mime, body)
}

fn file_response(mime: &'static str, body: &Bytes) -> Response {
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.clone(),
    )
        .into_response()
}

async fn events(State(web): State<Web>) -> Response {
    let snapshots = stream::unfold((web.updates, true), |(mut updates, initial)| async move {
        if !initial && updates.changed().await.is_err() {
            return None;
        }
        let value = updates.borrow_and_update().clone();
        let event = Event::default().data(std::str::from_utf8(value.json().ok()?).ok()?);
        Some((Ok::<_, Infallible>(event), (updates, false)))
    });
    // Snapshot state can coalesce. Edit events are independent of picture presentation.
    let edits = stream::unfold(web.edits.subscribe(), |mut edits| async move {
        let edit = edits.recv().await?;
        let event = Event::default()
            .event("edit")
            .json_data(edit.as_ref())
            .ok()?;
        Some((Ok::<_, Infallible>(event), edits))
    });
    Sse::new(stream::select(snapshots, edits))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(10)))
        .into_response()
}

async fn snapshot(State(web): State<Web>) -> Response {
    let current = web.updates.borrow().clone();
    match current.json() {
        Ok(body) => file_response("application/json", body),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()).into_response(),
    }
}

impl Web {
    fn submit<T>(
        &self,
        command: impl FnOnce(oneshot::Sender<T>) -> Control,
    ) -> Option<oneshot::Receiver<T>> {
        let (answer, receiver) = oneshot::channel();
        self.controls.try_send(command(answer)).ok()?;
        Some(receiver)
    }
}

async fn status(State(web): State<Web>) -> Response {
    let Some(receiver) = web.submit(Control::Status) else {
        return busy();
    };
    match receiver.await {
        Ok(result) => ([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response(),
        Err(_) => busy(),
    }
}

async fn thumbnail(
    State(web): State<Web>,
    Path((generation, id, slot)): Path<(u64, String, u8)>,
) -> Response {
    clip_preview(web, generation, id, ClipPreviewKind::Thumbnail(slot)).await
}

async fn waveform(State(web): State<Web>, Path((generation, id)): Path<(u64, String)>) -> Response {
    clip_preview(web, generation, id, ClipPreviewKind::Waveform).await
}

async fn clip_preview(web: Web, generation: u64, id: String, kind: ClipPreviewKind) -> Response {
    let Some(received) = web.submit(|answer| Control::ClipPreview {
        generation,
        id,
        kind,
        answer,
    }) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let lease = match received.await {
        Ok(Some(lease)) => lease,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    let Some(slot) = web.clip_previews.get(&lease.source) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let mime = match kind {
        ClipPreviewKind::Thumbnail(_) => "image/jpeg",
        ClipPreviewKind::Waveform => "application/octet-stream",
    };
    let result = slot
        .load(move |cancelled| async move {
            web.clip_decodes
                .decode(lease, cancelled)
                .await
                .map(|bytes| bytes.map(Bytes::from))
        })
        .await;
    let bytes = match result {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "private, max-age=120, immutable"),
        ],
        bytes,
    )
        .into_response()
}

async fn preview(State(web): State<Web>, Json(request): Json<PreviewRequest>) -> Response {
    let Some(receiver) = web.submit(|answer| Control::Preview(request, answer)) else {
        return busy();
    };
    match receiver.await {
        Ok(Ok(result)) => ([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response(),
        Ok(Err(error)) => rejection(error),
        Err(_) => rejection((409, "Preview request was superseded.".into())),
    }
}

async fn lease(State(web): State<Web>, Json(request): Json<LeaseRequest>) -> Response {
    let Some(receiver) = web.submit(|answer| Control::Lease(request, answer)) else {
        return busy();
    };
    match receiver.await {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(error)) => rejection(error),
        Err(_) => busy(),
    }
}

async fn retry(State(web): State<Web>) -> Response {
    match web.controls.try_send(Control::Retry) {
        Ok(()) => StatusCode::ACCEPTED.into_response(),
        Err(_) => busy(),
    }
}

fn busy() -> Response {
    rejection((503, "Live Preview is busy.".into()))
}

fn rejection((status, message): Rejection) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        Json(serde_json::json!({ "message": message })),
    )
        .into_response()
}

async fn read_media(
    State(web): State<Web>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let resource = web.resources.lock().unwrap().get(&id).cloned();
    let Some(resource) = resource else {
        return StatusCode::GONE.into_response();
    };
    let Ok(permit) = web.streams.try_acquire_owned() else {
        return busy();
    };
    if !resource.intact() {
        return StatusCode::GONE.into_response();
    }
    resource.touch();
    let size = resource.length;
    let tag = format!("\"{id}\"");
    if headers
        .get(header::IF_NONE_MATCH)
        .is_some_and(|value| value == tag.as_str())
    {
        return (
            StatusCode::NOT_MODIFIED,
            [
                (header::ETAG, tag),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=300, immutable".into(),
                ),
            ],
        )
            .into_response();
    }
    let partial = headers.get(header::RANGE).filter(|_| {
        headers
            .get(header::IF_RANGE)
            .is_none_or(|value| value == tag.as_str())
    });
    let (start, end, status) = match partial {
        Some(range) => match range
            .to_str()
            .ok()
            .and_then(|value| byte_range(value, size))
        {
            Some((start, end)) => (start, end, StatusCode::PARTIAL_CONTENT),
            None => {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{size}"))],
                )
                    .into_response();
            }
        },
        None => (0, size, StatusCode::OK),
    };
    let Ok(mut file) = tokio::fs::File::open(&resource.path).await else {
        return StatusCode::GONE.into_response();
    };
    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let mime = match resource.kind {
        Kind::Frame => "image/png",
        _ => "video/mp4",
    };
    // Keep both the resource and the stream slot alive until the HTTP body drops.
    let stream = ReaderStream::with_capacity(file.take(end - start), 64 * 1024).map(move |chunk| {
        let _pinned = (&resource, &permit);
        chunk
    });
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, end - start)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, tag)
        .header(header::CACHE_CONTROL, "private, max-age=300, immutable");
    if status == StatusCode::PARTIAL_CONTENT {
        response = response.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{size}", end - 1),
        );
    }
    response.body(Body::from_stream(stream)).unwrap()
}

fn byte_range(value: &str, length: u64) -> Option<(u64, u64)> {
    if length == 0 {
        return None;
    }
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    if start.is_empty() {
        let trailing: u64 = end.parse().ok()?;
        return (trailing > 0).then(|| (length.saturating_sub(trailing), length));
    }
    let start: u64 = start.parse().ok()?;
    let end = if end.is_empty() {
        length
    } else {
        end.parse::<u64>().ok()?.saturating_add(1).min(length)
    };
    (start < end).then_some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seeks_read_only_the_requested_bytes() {
        assert_eq!(byte_range("bytes=0-1", 200), Some((0, 2)));
        assert_eq!(byte_range("bytes=170-", 200), Some((170, 200)));
        assert_eq!(byte_range("bytes=-6", 200), Some((194, 200)));
        assert_eq!(byte_range("bytes=170-400", 200), Some((170, 200)));
        assert_eq!(byte_range("bytes=5-6,11-12", 200), None);
        assert_eq!(byte_range("bytes=200-", 200), None);
        assert_eq!(byte_range("bytes=9-7", 200), None);
        assert_eq!(byte_range("bytes=-0", 200), None);
    }
}
