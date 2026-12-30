use super::{worker, Shared};
use crate::imaging::{CanonOptions, Request};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{ipc::Response, State};

#[derive(Default)]
pub struct Current(Mutex<Option<(u32, Arc<AtomicBool>)>>);
impl Current {
    fn start(&self, ticket: u32) -> Arc<AtomicBool> {
        let next = Arc::new(AtomicBool::new(false));
        if let Some((_, prev)) = self.0.lock().unwrap().replace((ticket, next.clone())) {
            prev.store(true, Ordering::Release);
        }
        next
    }
    fn cancel(&self, ticket: u32) {
        let mut guard = self.0.lock().unwrap();
        if let Some((active, stop)) = guard.as_ref() {
            if *active == ticket {
                stop.store(true, Ordering::Release);
                *guard = None;
            }
        }
    }
}

#[tauri::command]
pub fn cancel_canon(ticket: u32, current: State<'_, Current>) {
    current.cancel(ticket);
}

#[tauri::command]
pub async fn canon_preview(
    album: u64,
    id: usize,
    req: Request,
    options: CanonOptions,
    ticket: u32,
    current: State<'_, Current>,
    store: Shared<'_>,
) -> Result<Response, String> {
    let stop = current.start(ticket);
    let store = store.inner().clone();
    worker(move || {
        let a = store.album(album)?;
        let bytes = store.canon_preview(&a, id, req, options, &stop);
        store.album(album)?;
        if stop.load(Ordering::Acquire) {
            return Ok(Response::new(Vec::<u8>::new()));
        }
        Ok(Response::new(bytes.unwrap_or_default()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stale_cancellation_cannot_stop_new_selection() {
        let current = Current::default();
        let first = current.start(17);
        let second = current.start(18);
        assert!(first.load(Ordering::Acquire));
        current.cancel(17);
        assert!(!second.load(Ordering::Acquire));
        current.cancel(18);
        assert!(second.load(Ordering::Acquire));
    }
}
