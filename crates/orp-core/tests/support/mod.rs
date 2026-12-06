//! A fake provider upstream, plus a helper to stand up the proxy in front of it.
//!
//! We have no real OpenRouter or DeepSeek key and must never call either public
//! API from the test suite, so everything the proxy talks to lives in this
//! file. Both servers bind to port 0 (an ephemeral port the OS picks), which is
//! what lets the tests run in parallel without fighting over 3100.

#![allow(dead_code)] // each test file uses a different subset of these helpers

use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::response::Response;
use axum::Router;
use bytes::Bytes;
use http::{HeaderMap, StatusCode};
use orp_core::proxy::{router, AppState, KeyLease, KeySource, RecordingObserver};
use orp_core::store::Store;
use orp_core::Config;
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// Everything the mock saw on one request, kept verbatim for assertions.
#[derive(Debug, Clone)]
pub struct Recorded {
    pub method: String,
    pub path: String,
    pub query: Option<String>,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Recorded {
    /// `None` if absent; panics only on a non-ASCII value, which no test sends.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(|v| v.to_str().unwrap())
    }

    pub fn has_header(&self, name: &str) -> bool {
        self.headers.contains_key(name)
    }
}

/// What the mock should answer with. Swappable at runtime so one mock instance
/// can play several roles across a test.
#[derive(Debug, Clone)]
pub enum Behavior {
    /// 200 + a JSON description of the request that arrived. Lets a test assert
    /// on headers from the client side as well as via `requests()`.
    Echo,
    /// A canned response with an arbitrary status — covers both the happy
    /// non-streaming completion and the "return error code on demand" case.
    Json { status: u16, body: String },
    /// A delayed JSON response, used to make overlapping probe stages
    /// observable without relying on scheduler timing.
    DelayedJson {
        status: u16,
        body: String,
        delay: Duration,
    },
    /// A real `text/event-stream`: each frame, then `data: [DONE]`.
    /// `gap` is slept *after* each frame, so frame 1 goes out immediately and
    /// the total response takes `frames.len() * gap`. That difference is what
    /// the streaming test measures.
    Sse { frames: Vec<String>, gap: Duration },
    /// A different answer per request, so a retry loop can be driven through a
    /// scripted sequence. The last entry repeats once the script runs out.
    Sequence(Vec<Behavior>),
    /// Drop the connection without sending a response head, which is what the
    /// client sees as a transport failure rather than an HTTP error. Panicking
    /// inside the handler is the only way to get hyper to abort a connection
    /// mid-flight; the panic is contained to that connection's task.
    Abort,
    /// A non-streaming JSON response whose head goes out immediately but whose
    /// body trickles in `chunks` with `gap` between them — a slow buffered
    /// completion, as seen from the proxy's `upstream.bytes().await`.
    SlowJson { chunks: Vec<String>, gap: Duration },
    /// Exact bytes plus exact headers, with nothing computed for us. Needed to
    /// serve a body whose `content-encoding` claims compression.
    Raw {
        status: u16,
        headers: Vec<(String, String)>,
        body: Bytes,
    },
}

#[derive(Clone)]
struct MockState {
    behavior: Arc<Mutex<Behavior>>,
    requests: Arc<Mutex<Vec<Recorded>>>,
    stream_dropped: Arc<AtomicBool>,
}

/// Flips a flag when it is dropped. Parked inside the SSE generator so that
/// dropping the response body — which is what should happen when the client
/// on the far side of the proxy disconnects — is observable from the test.
struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

pub struct MockUpstream {
    /// Pass this to the proxy as `upstream_base`.
    pub base: String,
    state: MockState,
}

impl MockUpstream {
    pub async fn start(behavior: Behavior) -> Self {
        let state = MockState {
            behavior: Arc::new(Mutex::new(behavior)),
            requests: Arc::new(Mutex::new(Vec::new())),
            stream_dropped: Arc::new(AtomicBool::new(false)),
        };
        // `fallback` catches every method and path, so the mock records
        // whatever the proxy sends rather than 404ing on a wrong path — that
        // is how the routing tests can assert on the path that arrived.
        let app = Router::new().fallback(handle).with_state(state.clone());
        let base = spawn(app).await;
        Self { base, state }
    }

    pub fn set_behavior(&self, behavior: Behavior) {
        *self.state.behavior.lock().unwrap() = behavior;
    }

    pub fn requests(&self) -> Vec<Recorded> {
        self.state.requests.lock().unwrap().clone()
    }

    /// True once the mock's SSE generator has been dropped — i.e. the upstream
    /// connection was torn down rather than left running.
    pub fn stream_dropped(&self) -> bool {
        self.state.stream_dropped.load(Ordering::SeqCst)
    }

    /// Poll `stream_dropped` until it flips or `within` elapses. Returns how
    /// long it took, or `None` on timeout.
    pub async fn await_stream_dropped(&self, within: Duration) -> Option<Duration> {
        let started = Instant::now();
        while started.elapsed() < within {
            if self.stream_dropped() {
                return Some(started.elapsed());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        None
    }

    /// The single request this mock received. Panics otherwise, which is the
    /// assertion we want in nearly every test.
    pub fn only_request(&self) -> Recorded {
        let all = self.requests();
        assert_eq!(all.len(), 1, "expected exactly one upstream request");
        all.into_iter().next().unwrap()
    }
}

async fn handle(State(state): State<MockState>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap();

    state.requests.lock().unwrap().push(Recorded {
        method: parts.method.to_string(),
        path: parts.uri.path().to_string(),
        query: parts.uri.query().map(str::to_string),
        headers: parts.headers.clone(),
        body: body.clone(),
    });

    // Clone out of the lock: the guard is not `Send` and must not be held
    // across the `.await`s below.
    let behavior = {
        let mut guard = state.behavior.lock().unwrap();
        match &mut *guard {
            Behavior::Sequence(steps) => {
                // Consume one step per request, holding on the last so a loop
                // that runs longer than the script still gets a sane answer.
                if steps.len() > 1 {
                    steps.remove(0)
                } else {
                    steps.first().cloned().unwrap_or(Behavior::Echo)
                }
            }
            other => other.clone(),
        }
    };

    match behavior {
        Behavior::Echo => {
            let mut headers = serde_json::Map::new();
            for name in parts.headers.keys() {
                let values: Vec<Value> = parts
                    .headers
                    .get_all(name)
                    .iter()
                    .map(|v| json!(v.to_str().unwrap_or("<non-ascii>")))
                    .collect();
                headers.insert(name.as_str().to_string(), Value::Array(values));
            }
            let payload = json!({
                "method": parts.method.as_str(),
                "path": parts.uri.path(),
                "query": parts.uri.query(),
                "headers": headers,
                "bodyLen": body.len(),
            });
            json_response(StatusCode::OK, payload.to_string())
        }

        Behavior::Json { status, body } => json_response(
            StatusCode::from_u16(status).expect("valid status in test"),
            body,
        ),

        Behavior::DelayedJson {
            status,
            body,
            delay,
        } => {
            tokio::time::sleep(delay).await;
            json_response(
                StatusCode::from_u16(status).expect("valid status in test"),
                body,
            )
        }

        Behavior::Sse { frames, gap } => {
            // Owned by the generator below, so it is dropped exactly when the
            // stream is.
            let flag = DropFlag(state.stream_dropped.clone());

            // `async_stream::stream!` writes a generator as straight-line code:
            // each `yield` becomes one item of the stream, and the `.await`s in
            // between suspend it. Without it this would be a hand-written
            // `Stream` impl with a state machine.
            let s = async_stream::stream! {
                let _flag = flag;
                for f in frames {
                    yield Ok::<Bytes, std::io::Error>(Bytes::from(format!("data: {f}\n\n")));
                    tokio::time::sleep(gap).await;
                }
                yield Ok(Bytes::from_static(b"data: [DONE]\n\n"));
            };
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "text/event-stream")
                .header("cache-control", "no-cache")
                .body(Body::from_stream(s))
                .unwrap()
        }

        Behavior::SlowJson { chunks, gap } => {
            let flag = DropFlag(state.stream_dropped.clone());
            let s = async_stream::stream! {
                let _flag = flag;
                for c in chunks {
                    yield Ok::<Bytes, std::io::Error>(Bytes::from(c));
                    tokio::time::sleep(gap).await;
                }
            };
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/json")
                .body(Body::from_stream(s))
                .unwrap()
        }

        Behavior::Sequence(_) => unreachable!("a sequence is unwrapped above"),

        Behavior::Abort => panic!("mock upstream aborting the connection on purpose"),

        Behavior::Raw {
            status,
            headers,
            body,
        } => {
            let mut b = Response::builder().status(StatusCode::from_u16(status).unwrap());
            for (k, v) in headers {
                b = b.header(k, v);
            }
            b.body(Body::from(body)).unwrap()
        }
    }
}

fn json_response(status: StatusCode, body: String) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Body::from(body))
        .unwrap()
}

/// Start the proxy under test in front of `upstream_base`. Returns its base URL.
pub async fn start_proxy(upstream_base: &str, keys: Arc<dyn KeySource>) -> String {
    start_proxy_observed(upstream_base, keys).await.0
}

/// As [`start_proxy`], but also hands back the observer, which is the only way
/// to read the `RequestLog` the proxy produced until the Phase 4 store exists.
/// Needed to assert the CONTRACT §3.1 discriminators.
pub async fn start_proxy_observed(
    upstream_base: &str,
    keys: Arc<dyn KeySource>,
) -> (String, Arc<RecordingObserver>) {
    start_proxy_observed_with_config(upstream_base, keys, Config::default()).await
}

/// As [`start_proxy_observed`], with authentication/retry settings under the
/// test's control.
pub async fn start_proxy_observed_with_config(
    upstream_base: &str,
    keys: Arc<dyn KeySource>,
    config: Config,
) -> (String, Arc<RecordingObserver>) {
    let config = Config {
        // `port` is ignored: we bind the listener ourselves so the OS can pick
        // a free one. Only `upstream_base` matters to the forwarding core.
        port: 0,
        upstream_base: upstream_base.to_string(),
        ..config
    };
    let observer = RecordingObserver::new();
    let state = AppState::build(config, keys, observer.clone()).expect("build AppState");
    (spawn(router(state)).await, observer)
}

/// The full Phase 4 wiring: key pool and request log both in SQLite.
pub async fn start_proxy_with_store(upstream_base: &str, store: Store) -> String {
    start_proxy_with_config(upstream_base, store, Config::default()).await
}

/// As above, but with retry limits and cooldowns under the test's control.
pub async fn start_proxy_with_config(upstream_base: &str, store: Store, config: Config) -> String {
    let config = Config {
        port: 0,
        upstream_base: upstream_base.to_string(),
        ..config
    };
    let state = AppState::with_store(config, store).expect("build AppState");
    spawn(router(state)).await
}

/// A database in a throwaway directory. Returned by path so a test can reopen
/// it and prove state survived a restart.
pub fn temp_db() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("orp-it-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("orp.sqlite")
}

async fn spawn(app: Router) -> String {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("http://{addr}")
}

/// A plain client for talking *to the proxy*. No timeout, so the streaming test
/// can take as long as the mock's sleeps require.
pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

pub const TEST_KEY: &str = "sk-or-v1-testkey0123456789abcdef";

/// A pool of distinct keys that counts how many were handed out.
///
/// Phase 1-3 keys have no mutable status, so "the 403 left the key alone"
/// cannot be checked by inspecting key state — there is none yet. What *can* be
/// checked, and what stays meaningful once Phase 5 adds real state, is how many
/// keys the request consumed. A status code wrongly treated as retryable shows
/// up here immediately as a second lease.
pub struct CountingKeySource {
    secrets: Vec<String>,
    handed_out: AtomicUsize,
}

impl CountingKeySource {
    pub fn with_keys(n: usize) -> Arc<Self> {
        Arc::new(Self {
            secrets: (0..n)
                .map(|i| format!("sk-or-v1-poolkey{i:04}0000"))
                .collect(),
            handed_out: AtomicUsize::new(0),
        })
    }

    /// How many keys this request consumed. 1 means no rotation happened.
    pub fn handed_out(&self) -> usize {
        self.handed_out.load(Ordering::SeqCst)
    }
}

impl KeySource for CountingKeySource {
    fn next(&self, exclude: &[String]) -> Option<KeyLease> {
        let _ = exclude; // the pool is already single-use per index
        let i = self.handed_out.fetch_add(1, Ordering::SeqCst);
        self.secrets.get(i).map(|secret| KeyLease {
            id: Some(format!("key-{i}")),
            secret: secret.clone(),
        })
    }
}
